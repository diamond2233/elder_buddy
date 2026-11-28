"""Tests for the assistant. The AI is faked, so no network and no API key are needed."""
import re

import httpx
import pytest

from app import assistant, llm
from app import safety_rules as rules
from app.models import Medicine, ScheduleTime
# Shared helpers and fixtures (database, client, logged-in family) from the first test file
from test_core import add_medicine, client, db, family, login, make_household  # noqa: F401


# The real functions, saved before the fake AI replaces them (used by the llm tests below)
real_extract, real_summary = llm.extract_medicines, llm.write_summary


# ---------- Fake AI ----------

def item(name, dose="10 mg", **extra):
    """One medicine as the AI reader would return it."""
    base = {"name_as_said": name, "generic_guess": None, "dose_text": dose, "pills_per_dose": None,
            "times_per_day": None, "time_words": [], "purpose": None, "stock": None}
    base.update(extra)
    return base


class FakeAI:
    """Stands in for llm.py. Counts how often the AI is called."""
    def __init__(self):
        self.items = []
        self.calls = 0
        self.down = False

    def extract(self, text):
        self.calls += 1
        if self.down:
            raise llm.LLMUnavailable("down")
        return self.items

    def summary(self, facts):
        if self.down:
            raise llm.LLMUnavailable("down")
        return "AI summary."


@pytest.fixture(autouse=True)
def ai(monkeypatch):
    fake = FakeAI()
    monkeypatch.setattr(llm, "extract_medicines", fake.extract)
    monkeypatch.setattr(llm, "write_summary", fake.summary)
    assistant.reset_state()
    return fake


def make_plan(client, headers, goal, items=None, ai=None):
    if ai is not None and items is not None:
        ai.items = items
    r = client.post("/assistant/plan", json={"goal": goal}, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def flag_ids(plan):
    return {f["rule_id"] for f in plan["flags"]}


# ---------- Safety rules ----------

def test_ibuprofen_with_telmisartan_gives_r1(client, family, ai):
    plan = make_plan(client, family["elder"], "ibuprofen and telmisartan",
                     [item("ibuprofen", "400 mg"), item("telmisartan", "40 mg")], ai)
    assert "R1" in flag_ids(plan)
    assert "R2" not in flag_ids(plan)
    r1 = next(f for f in plan["flags"] if f["rule_id"] == "R1")
    assert set(r1["applies_to"]) == {"ibuprofen", "telmisartan"}
    assert plan["needs_acknowledgement"] is True


def test_three_together_gives_r2(client, family, ai):
    plan = make_plan(client, family["elder"], "ibuprofen telmisartan hydrochlorothiazide",
                     [item("ibuprofen"), item("telmisartan"), item("hydrochlorothiazide")], ai)
    assert {"R1", "R2"} <= flag_ids(plan)


def test_vague_name_gives_r10(client, family, ai):
    plan = make_plan(client, family["elder"], "I take a BP tablet", [item("BP tablet")], ai)
    assert "R10" in flag_ids(plan)
    assert plan["items"][0]["recognised"] is False


def test_no_medicine_named_still_gives_a_plan_with_r10(client, family, ai):
    plan = make_plan(client, family["elder"], "I want to be healthy", [], ai)
    assert plan["items"] == [] and "R10" in flag_ids(plan)


def test_missing_dose_gives_r11(client, family, ai):
    plan = make_plan(client, family["elder"], "metformin twice a day", [item("metformin", None)], ai)
    r11 = next(f for f in plan["flags"] if f["rule_id"] == "R11")
    assert r11["applies_to"] == ["metformin"]


def test_metformin_gets_with_food_and_a_precaution(client, family, ai):
    plan = make_plan(client, family["elder"], "metformin", [item("metformin", "500 mg")], ai)
    metformin = plan["items"][0]
    assert metformin["with_food"] is True
    assert "Take with or just after food to reduce stomach upset." in metformin["precautions"]


def test_clash_with_a_medicine_already_in_the_list(client, family, ai):
    add_medicine(client, family["carer"], name="Telmisartan", strength="40 mg")
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg", [item("ibuprofen", "400 mg")], ai)
    assert "R1" in flag_ids(plan)
    # The old medicine is not part of the new plan's items
    assert [i["name_as_said"] for i in plan["items"]] == ["ibuprofen"]


def test_five_medicines_give_info_flag_only(client, family, ai):
    names = ["amlodipine", "metformin", "atorvastatin", "pantoprazole", "paracetamol"]
    plan = make_plan(client, family["elder"], " ".join(names), [item(n, "10 mg") for n in names], ai)
    assert flag_ids(plan) == {"R12"}
    assert plan["flags"][0]["severity"] == "info"
    assert plan["needs_acknowledgement"] is False


def test_every_rule_text_is_safe():
    for rule in rules.RULES:
        assert rule["why"].endswith("doctor or pharmacist."), rule["id"]
        text = (rule["title"] + rule["why"] + rule["question"]).lower()
        for bad in ("stop ", "skip", "discontinue", "increase", "reduce the dose", " mg"):
            assert bad not in text, (rule["id"], bad)


def test_default_times():
    times = lambda generic, per_day=None, words=None, others=(): rules.default_times(
        generic, rules.DRUGS.get(generic), per_day, words, list(others))
    assert times("amlodipine") == ["08:00"]
    assert times("metformin", 2) == ["08:00", "20:00"]
    assert times("metformin", 3) == ["08:00", "14:00", "20:00"]
    assert times("metformin", 4) == ["07:00", "12:00", "17:00", "21:00"]
    assert times("amlodipine", words=["night", "morning"]) == ["08:00", "21:00"]
    assert times("levothyroxine") == ["06:30"]
    assert times("atorvastatin") == ["21:00"]
    assert times("calcium", others=["levothyroxine"]) == ["14:00"]
    assert times("calcium") == ["08:00"]


# ---------- Backup reader ----------

def test_fallback_reader_works_when_ai_is_down(client, family, ai):
    ai.down = True
    goal = "I take metformin 500 mg twice daily and amlodipine in the morning, also ibuprofen"
    plan = make_plan(client, family["elder"], goal)
    assert plan["source"] == "fallback"
    by_name = {i["name_as_said"].lower(): i for i in plan["items"]}
    assert by_name["metformin"]["dose_text"] == "500 mg"
    assert by_name["metformin"]["times"] == ["08:00", "20:00"]
    assert by_name["amlodipine"]["times"] == ["08:00"]
    assert "R1" in flag_ids(plan)  # the safety rules still work without the AI
    assert "Nothing is saved until a caregiver taps Approve" in plan["summary"]
    assert any(s["by"] == "app" and s["tool"] == "understand_goal" for s in plan["steps"])


def test_ai_reply_with_made_up_medicine_is_ignored(client, family, ai):
    plan = make_plan(client, family["elder"], "I take amlodipine",
                     [item("amlodipine"), item("warfarin")], ai)  # warfarin was never said
    assert [i["name_as_said"] for i in plan["items"]] == ["amlodipine"]


def test_brand_name_needs_confirmation(client, family, ai):
    plan = make_plan(client, family["elder"], "I take Telma 40",
                     [item("Telma 40", "40 mg", generic_guess="telmisartan")], ai)
    assert plan["items"][0]["generic_name"] == "telmisartan"
    assert plan["items"][0]["confirm_text"] == "We read 'Telma 40' as telmisartan. Please confirm."


def test_plan_has_all_parts(client, family, ai):
    plan = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    for key in ("summary", "source", "items", "flags", "doctor_questions", "steps", "disclaimer"):
        assert key in plan
    assert plan["source"] == "ai" and plan["summary"] == "AI summary."
    assert plan["status"] == "pending"
    assert [s["tool"] for s in plan["steps"]][0] == "get_current_medicines"
    last = plan["steps"][-1]
    assert (last["tool"], last["by"]) == ("wait_for_approval", "app")
    assert last["what"].startswith("Waiting for caregiver approval") and "until a caregiver taps Approve" in last["what"]
    assert "does not give medical advice" in plan["disclaimer"]


# ---------- Approve flow ----------

def flagged_plan(client, family, ai):
    return make_plan(client, family["elder"], "ibuprofen and telmisartan",
                     [item("ibuprofen", "400 mg"), item("telmisartan", "40 mg")], ai)


def test_elder_cannot_approve_or_reject(client, family, ai):
    plan = flagged_plan(client, family, ai)
    for action in ("approve", "reject"):
        r = client.post(f"/assistant/plans/{plan['id']}/{action}", json={"acknowledged": True},
                        headers=family["elder"])
        assert r.status_code == 403


def test_flagged_plan_needs_acknowledgement(client, family, ai):
    plan = flagged_plan(client, family, ai)
    for body in ({}, {"acknowledged": False}):
        r = client.post(f"/assistant/plans/{plan['id']}/approve", json=body, headers=family["carer"])
        assert r.status_code == 400
        assert r.json()["detail"] == ("Please confirm you will ask your doctor or "
                                      "pharmacist about the flagged items.")
    assert client.get("/medicines", headers=family["carer"]).json() == []  # nothing saved


def test_approve_with_acknowledgement_creates_medicines_and_times(client, family, ai):
    plan = make_plan(client, family["elder"], "metformin 500 mg twice daily, ibuprofen 400 mg",
                     [item("metformin", "500 mg", times_per_day=2, purpose="Diabetes", stock=30),
                      item("ibuprofen", "400 mg")], ai)
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={"acknowledged": True},
                    headers=family["carer"])
    assert r.status_code == 200, r.text
    assert [m["name"] for m in r.json()["created"]] == ["Metformin", "Ibuprofen"]

    meds = {m["name"]: m for m in client.get("/medicines", headers=family["elder"]).json()}
    assert meds["Metformin"]["times"] == ["08:00", "20:00"]
    assert meds["Metformin"]["stock"] == 30 and meds["Metformin"]["purpose"] == "Diabetes"
    assert meds["Metformin"]["with_food"] is True
    assert meds["Ibuprofen"]["stock"] == 0 and meds["Ibuprofen"]["refill_threshold"] == 5
    assert client.get(f"/assistant/plans/{plan['id']}", headers=family["elder"]).json()["status"] == "approved"


def test_unflagged_plan_can_be_approved_without_acknowledgement(client, family, ai):
    plan = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    assert plan["flags"] == []
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={}, headers=family["carer"])
    assert r.status_code == 200 and len(r.json()["created"]) == 1


def test_cannot_approve_twice(client, family, ai):
    plan = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    url = f"/assistant/plans/{plan['id']}/approve"
    assert client.post(url, json={}, headers=family["carer"]).status_code == 200
    assert client.post(url, json={}, headers=family["carer"]).status_code == 409
    assert len(client.get("/medicines", headers=family["carer"]).json()) == 1  # not added twice
    # and a decided plan cannot be rejected either
    assert client.post(f"/assistant/plans/{plan['id']}/reject", headers=family["carer"]).status_code == 409


def test_reject_saves_nothing(client, family, ai):
    plan = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    assert client.post(f"/assistant/plans/{plan['id']}/reject", headers=family["carer"]).status_code == 200
    assert client.get("/medicines", headers=family["carer"]).json() == []
    assert client.get("/assistant/plans?status=pending", headers=family["carer"]).json() == []
    assert len(client.get("/assistant/plans?status=rejected", headers=family["carer"]).json()) == 1


def test_approve_skips_medicine_already_in_the_list(client, family, ai):
    add_medicine(client, family["carer"], name="Amlodipine", strength="5 mg")
    plan = make_plan(client, family["elder"], "amlodipine and metformin",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={"acknowledged": True},
                    headers=family["carer"]).json()
    assert [m["name"] for m in r["created"]] == ["Metformin"]
    assert r["skipped"][0]["name"] == "Amlodipine" and "Skipped 1" in r["message"]
    assert len(client.get("/medicines", headers=family["carer"]).json()) == 2


def test_other_household_cannot_see_or_decide_plans(db, client, family, ai):
    plan = flagged_plan(client, family, ai)
    make_household(db, "Other family", "Other Elder", "Other Carer")
    other = login(client, "Other Carer", "2222")
    assert client.get("/assistant/plans", headers=other).json() == []
    assert client.get(f"/assistant/plans/{plan['id']}", headers=other).status_code == 404
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={"acknowledged": True}, headers=other)
    assert r.status_code == 404
    assert client.post(f"/assistant/plans/{plan['id']}/reject", headers=other).status_code == 404


# ---------- Cache and rate limit ----------

def test_same_goal_reuses_plan_without_calling_ai_again(client, family, ai):
    first = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    second = make_plan(client, family["elder"], "  Amlodipine ")  # same words, different spacing/case
    assert ai.calls == 1
    assert second["id"] == first["id"]
    # Different words make a new plan
    third_goal = make_plan(client, family["elder"], "metformin", [item("metformin", "500 mg")], ai)
    assert ai.calls == 2 and third_goal["id"] != first["id"]


def test_decided_plan_is_not_reused(client, family, ai):
    first = make_plan(client, family["elder"], "amlodipine", [item("amlodipine", "5 mg")], ai)
    client.post(f"/assistant/plans/{first['id']}/reject", headers=family["carer"])
    second = make_plan(client, family["elder"], "amlodipine")
    assert second["id"] != first["id"] and ai.calls == 2


def test_rate_limit_is_ten_per_minute(client, family, ai):
    ai.items = []
    codes = [client.post("/assistant/plan", json={"goal": f"goal {n}"}, headers=family["elder"]).status_code
             for n in range(11)]
    assert codes == [200] * 10 + [429]


# ---------- llm.py (no network: httpx is faked) ----------

class FakeResponse:
    def __init__(self, status, text=""):
        self.status_code = status
        self._text = text

    def json(self):
        return {"candidates": [{"content": {"parts": [{"text": self._text}]}}]}


@pytest.fixture()
def gemini(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "secret-test-key")
    monkeypatch.setenv("GEMINI_MODEL", "test-model")


def test_llm_without_key_or_model_is_unavailable(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    with pytest.raises(llm.LLMUnavailable):
        real_extract("amlodipine")
    monkeypatch.setenv("GEMINI_API_KEY", "x")
    monkeypatch.setenv("GEMINI_MODEL", "")
    with pytest.raises(llm.LLMUnavailable):
        real_extract("amlodipine")


def test_llm_reads_valid_json_and_key_goes_in_header(gemini, monkeypatch):
    seen = {}

    def fake_post(url, headers, json, timeout):
        seen.update(url=url, headers=headers, timeout=timeout)
        return FakeResponse(200, '{"medicines": [{"name_as_said": "Metformin", "dose_text": "500 mg"}]}')

    monkeypatch.setattr(httpx, "post", fake_post)
    result = real_extract("metformin 500 mg")
    assert result[0]["name_as_said"] == "Metformin" and result[0]["times_per_day"] is None
    assert "secret-test-key" not in seen["url"]  # never in the web address
    assert seen["headers"]["x-goog-api-key"] == "secret-test-key" and seen["timeout"] == 15


def test_llm_retries_once_then_gives_up(gemini, monkeypatch):
    calls = []

    def always_times_out(url, headers, json, timeout):
        calls.append(1)
        raise httpx.TimeoutException("slow")

    monkeypatch.setattr(httpx, "post", always_times_out)
    with pytest.raises(llm.LLMUnavailable) as error:
        real_extract("amlodipine")
    assert len(calls) == 2 and "secret-test-key" not in str(error.value)


def test_llm_retry_can_succeed(gemini, monkeypatch):
    replies = [FakeResponse(503), FakeResponse(200, '{"medicines": []}')]
    monkeypatch.setattr(httpx, "post", lambda *a, **k: replies.pop(0))
    assert real_extract("hello") == []


@pytest.mark.parametrize("bad_reply", [
    "not json at all",
    '{"medicines": [{"dose_text": "5 mg"}]}',                      # name missing
    '{"medicines": [{"name_as_said": "x", "times_per_day": 9}]}',  # out of range
    '{"something": "else"}',
])
def test_llm_rejects_invalid_replies(gemini, monkeypatch, bad_reply):
    monkeypatch.setattr(httpx, "post", lambda *a, **k: FakeResponse(200, bad_reply))
    with pytest.raises(llm.LLMUnavailable):
        real_extract("amlodipine")


def test_summary_with_advice_is_rejected(gemini, monkeypatch):
    monkeypatch.setattr(httpx, "post", lambda *a, **k: FakeResponse(200, "You should increase your dose."))
    with pytest.raises(llm.LLMUnavailable):
        real_summary({"medicines_understood": 1})
    monkeypatch.setattr(httpx, "post", lambda *a, **k: FakeResponse(200, "One. Two. Three. Four. Five."))
    with pytest.raises(llm.LLMUnavailable):
        real_summary({})
    monkeypatch.setattr(httpx, "post", lambda *a, **k: FakeResponse(200, "I found 2 medicines. A caregiver must approve."))
    assert real_summary({}).startswith("I found 2")


def test_text_sent_to_ai_has_no_personal_data():
    text = "I am Dadaji, call Riya on +91 98765 43210 or riya@example.com. I take amlodipine. " + "x" * 600
    clean = llm.clean_goal_text(text, hide_names=["Dadaji", "Riya"])
    assert len(clean) <= 500
    for private in ("Dadaji", "Riya", "98765", "example.com"):
        assert private not in clean
    assert "amlodipine" in clean


def test_family_names_are_hidden_from_the_ai(client, family, ai, monkeypatch):
    sent = []
    monkeypatch.setattr(llm, "extract_medicines", lambda text: sent.append(text) or [])
    make_plan(client, family["elder"], "Carer says Elder takes amlodipine")
    assert sent == ["[removed] says [removed] takes amlodipine"]


# ---------- P7: "only when needed" medicines ----------

@pytest.mark.parametrize("phrase", ["when needed", "as needed", "if needed", "SOS", "PRN", "when my knee hurts"])
def test_fallback_reader_finds_only_when_needed_phrases(client, family, ai, phrase):
    ai.down = True
    plan = make_plan(client, family["elder"], f"I take ibuprofen {phrase}")
    assert plan["source"] == "fallback"
    assert plan["items"][0]["as_needed"] is True
    assert plan["items"][0]["times"] == []            # no times, so no reminders


def test_a_regular_medicine_next_to_an_as_needed_one_keeps_its_times(client, family, ai):
    ai.down = True
    plan = make_plan(client, family["elder"], "I take metformin 500 mg twice daily and ibuprofen when my knee hurts")
    by_name = {i["name_as_said"]: i for i in plan["items"]}
    assert by_name["metformin"]["as_needed"] is False and by_name["metformin"]["times"] == ["08:00", "20:00"]
    assert by_name["ibuprofen"]["as_needed"] is True and by_name["ibuprofen"]["times"] == []


def test_ai_flag_and_the_safety_net(client, family, ai):
    # the AI says "only when needed"
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg please", [item("ibuprofen", "400 mg", as_needed=True)], ai)
    assert plan["items"][0]["as_needed"] is True and plan["items"][0]["times"] == []
    # the AI forgets, but the words next to the name say it
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg when my knee hurts", [item("ibuprofen", "400 mg")], ai)
    assert plan["items"][0]["as_needed"] is True
    # a medicine with a fixed time is NOT turned into "only when needed" by words about another medicine
    plan = make_plan(client, family["elder"], "metformin twice daily and ibuprofen when needed",
                     [item("metformin", "500 mg", times_per_day=2), item("ibuprofen", "400 mg")], ai)
    by_name = {i["name_as_said"]: i for i in plan["items"]}
    assert by_name["metformin"]["as_needed"] is False and by_name["ibuprofen"]["as_needed"] is True


def test_as_needed_medicines_still_get_the_safety_rules(client, family, ai):
    add_medicine(client, family["carer"], name="Telmisartan", strength="40 mg")
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg when my knee hurts", [item("ibuprofen", "400 mg")], ai)
    assert plan["items"][0]["as_needed"] is True
    assert "R1" in flag_ids(plan)                     # a pain tablet and a BP medicine
    assert plan["needs_acknowledgement"] is True


def test_approving_an_as_needed_plan_creates_no_times(client, family, ai):
    plan = make_plan(client, family["elder"], "metformin 500 mg twice daily and ibuprofen 400 mg when my knee hurts",
                     [item("metformin", "500 mg", times_per_day=2), item("ibuprofen", "400 mg", as_needed=True)], ai)
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={"acknowledged": True}, headers=family["carer"])
    assert r.status_code == 200
    meds = {m["name"]: m for m in client.get("/medicines", headers=family["elder"]).json()}
    assert meds["Ibuprofen"]["as_needed"] is True and meds["Ibuprofen"]["times"] == []
    assert meds["Metformin"]["as_needed"] is False and meds["Metformin"]["times"] == ["08:00", "20:00"]
    today = client.get("/today", headers=family["elder"]).json()
    assert [d["medicine_name"] for d in today] == ["Metformin", "Metformin"]      # nothing for the as-needed one


def test_llm_reads_the_as_needed_flag(gemini, monkeypatch):
    reply = '{"medicines": [{"name_as_said": "ibuprofen", "as_needed": true}, {"name_as_said": "metformin"}]}'
    monkeypatch.setattr(httpx, "post", lambda *a, **k: FakeResponse(200, reply))
    result = real_extract("ibuprofen when needed, metformin")
    assert [m["as_needed"] for m in result] == [True, False]       # missing = False


# ---------- P8-fix: repeat flag, explanation steps, and which medicines a flag is about ----------

from pathlib import Path  # noqa: E402


def plain(names):
    """'Ibuprofen (already on your list)' -> 'ibuprofen'"""
    return [n.replace(rules.ON_LIST, "").strip().lower() for n in names]


def rule_flags(items, rule_id):
    return [f for f in rules.check_plan(items) if f["rule_id"] == rule_id]


def entry(name, existing=False, dose="5 mg"):
    generic = rules.lookup_generic(name)
    return {"name": name, "generic": generic, "group": rules.DRUGS.get(generic), "dose_text": dose, "existing": existing}


# --- Bug 1: "Possible repeat medicine" must not fire for medicines of different families

def test_amlodipine_and_metformin_are_not_a_repeat():
    flags = rules.check_plan([entry("Amlodipine"), entry("Metformin", dose="500 mg")])
    assert flags == []                                   # BP medicine + diabetes medicine: nothing to flag


def test_a_medicine_already_on_the_list_is_not_called_a_repeat_or_same_family(client, family, ai):
    # The household ALREADY has both (this is what made the old flag fire).
    add_medicine(client, family["carer"], name="Amlodipine", strength="5 mg")
    add_medicine(client, family["carer"], name="Metformin", strength="500 mg")
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    assert "R9" not in flag_ids(plan)                    # no "possible repeat" and no "same family"
    (note,) = [f for f in plan["flags"] if f["rule_id"] == "R13"]
    assert note["severity"] == "info" and note["title"] == "Already on your list"
    assert plain(note["applies_to"]) == ["amlodipine", "metformin"]
    assert all(n.endswith("(already on your list)") for n in note["applies_to"])
    assert plan["needs_acknowledgement"] is False        # only a note: nothing to tick before Approve


def test_the_same_medicine_typed_twice_is_a_repeat():
    (flag,) = rule_flags([entry("Amlodipine"), entry("Amlodipine")], "R9")
    assert plain(flag["applies_to"]) == ["amlodipine"] and flag["severity"] == "ask_doctor"


def test_two_medicines_of_the_same_family_are_flagged():
    (flag,) = rule_flags([entry("Amlodipine"), entry("Nifedipine")], "R9")   # both calcium channel blockers
    assert plain(flag["applies_to"]) == ["amlodipine", "nifedipine"]
    for pair in (("Losartan", "Telmisartan"), ("Enalapril", "Ramipril"), ("Atorvastatin", "Rosuvastatin")):
        assert rule_flags([entry(pair[0]), entry(pair[1])], "R9"), pair


def test_a_new_medicine_of_the_same_family_as_one_already_on_the_list_is_flagged():
    flags = rule_flags([entry("Amlodipine", existing=True), entry("Nifedipine")], "R9")
    assert plain(flags[0]["applies_to"]) == ["amlodipine", "nifedipine"]
    assert flags[0]["applies_to"][0] == "Amlodipine (already on your list)"


def test_unknown_medicines_are_not_treated_as_one_family():
    flags = rules.check_plan([entry("BP tablet"), entry("sugar tablet")])
    assert {f["rule_id"] for f in flags} == {"R10"}      # "I cannot check this one", but never "repeat"


# --- Bug 2: every step shows a sentence

def all_steps_are_sentences(plan):
    assert plan["steps"], "no steps"
    for step in plan["steps"]:
        assert isinstance(step, dict) and step["by"] in ("ai", "rules", "app") and step["tool"]
        assert isinstance(step["what"], str) and len(step["what"].strip()) > 10, step


def test_every_step_is_a_non_empty_sentence_in_every_situation(client, family, ai):
    # 1. the AI works, with flags
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg and telmisartan 40 mg",
                     [item("ibuprofen", "400 mg"), item("telmisartan", "40 mg")], ai)
    all_steps_are_sentences(plan)
    # 2. no flags at all
    plan = make_plan(client, family["elder"], "zinc 20 mg", [item("zinc", "20 mg")], ai)
    all_steps_are_sentences(plan)
    # 3. the AI is down (keyword reader)
    ai.down = True
    all_steps_are_sentences(make_plan(client, family["elder"], "I take metformin 500 mg twice daily"))
    # 4. nothing understood
    ai.down = False
    all_steps_are_sentences(make_plan(client, family["elder"], "I want to feel better", [], ai))
    # 5. the plan read back from the server later has the same steps
    stored = client.get(f"/assistant/plans/{plan['id']}", headers=family["elder"]).json()
    assert stored["steps"] == plan["steps"]
    all_steps_are_sentences(stored)


def test_the_steps_say_what_really_happened(client, family, ai):
    plan = make_plan(client, family["elder"], "ibuprofen 400 mg and telmisartan 40 mg",
                     [item("ibuprofen", "400 mg"), item("telmisartan", "40 mg")], ai)
    text = {s["tool"]: [] for s in plan["steps"]}
    for s in plan["steps"]:
        text[s["tool"]].append(s["what"])
    assert "ibuprofen, telmisartan" in text["understand_goal"][0]               # what the AI read
    assert "did not choose any dose, time or safety check" in text["understand_goal"][0]
    assert "fixed rules table (plain code, not AI)" in text["check_safety_rules"][0]
    (fired,) = text["rule_fired"]                                                # which rule fired, for what
    assert fired.startswith("Rule R1: Pain-relief tablets and blood pressure medicines.")
    assert "ibuprofen" in fired and "telmisartan" in fired
    assert "Doses are only what you typed" in text["suggest_times_and_precautions"][0]
    assert "until a caregiver taps Approve" in text["wait_for_approval"][0]
    assert [s["by"] for s in plan["steps"] if s["tool"] == "rule_fired"] == ["rules"]
    assert [s["by"] for s in plan["steps"] if s["tool"] == "understand_goal"] == ["ai"]
    # a plan with no flag says so, honestly
    plan = make_plan(client, family["elder"], "paracetamol 500 mg", [item("paracetamol", "500 mg")], ai)
    assert any("No rule fired" in s["what"] for s in plan["steps"])


def test_the_page_shows_a_sentence_even_for_odd_steps():
    """Run the page's stepLine function with stand-ins and feed it odd steps."""
    import shutil
    import subprocess
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    script = Path(__file__).resolve().parent / "web_steps_check.mjs"
    result = subprocess.run([node, "--no-warnings", str(script)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "step lines ok" in result.stdout


# --- Bug 3: which medicines a flag is about

def test_flags_name_existing_medicines_and_label_them(client, family, ai):
    for name in ("Ibuprofen", "Zinc", "Atorvastatin"):
        add_medicine(client, family["carer"], name=name, strength="10 mg")
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    r1 = next(f for f in plan["flags"] if f["rule_id"] == "R1")
    assert r1["applies_to"] == ["Ibuprofen (already on your list)", "amlodipine"]   # existing ones are labelled
    assert sorted(plan["existing_medicines"]) == ["Atorvastatin", "Ibuprofen", "Zinc"]   # shown as "Already on your list"


def test_existing_medicines_alone_are_not_flagged_again(client, family, ai):
    # Ibuprofen and a BP medicine are both already on the list. A plan for paracetamol has nothing to do with them.
    add_medicine(client, family["carer"], name="Ibuprofen", strength="400 mg")
    add_medicine(client, family["carer"], name="Telmisartan", strength="40 mg")
    plan = make_plan(client, family["elder"], "paracetamol 500 mg", [item("paracetamol", "500 mg")], ai)
    assert "R1" not in flag_ids(plan)
    assert plan["flags"] == []


def test_five_or_more_counts_each_medicine_once_and_shows_the_names(client, family, ai):
    for name in ("Atorvastatin", "Ibuprofen", "Zinc"):
        add_medicine(client, family["carer"], name=name, strength="10 mg")
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    flag = next(f for f in plan["flags"] if f["rule_id"] == "R12")                 # 3 on the list + 2 typed = 5
    assert plain(flag["applies_to"]) == ["atorvastatin", "ibuprofen", "zinc", "amlodipine", "metformin"]
    assert flag["detail"] == ("I counted 5 medicines: Atorvastatin (already on your list), Ibuprofen (already on your list), "
                              "Zinc (already on your list), amlodipine, metformin.")


def test_a_medicine_that_is_both_typed_and_on_the_list_is_counted_once(client, family, ai):
    for name in ("Amlodipine", "Metformin", "Zinc", "Atorvastatin"):                  # 4 on the list
        add_medicine(client, family["carer"], name=name, strength="10 mg")
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    # 4 different medicines in total (the typed two are the same as two already on the list): NOT "5 or more"
    assert "R12" not in flag_ids(plan)


def test_every_medicine_named_in_a_flag_is_listed_on_the_page(client, family, ai):
    for name in ("Atorvastatin", "Ibuprofen", "Zinc", "Amlodipine", "Metformin"):     # like a household with 5 medicines
        add_medicine(client, family["carer"], name=name, strength="10 mg")
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg twice a day",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    understood = {i["name_as_said"].lower() for i in plan["items"]}
    on_list = {n.lower() for n in plan["existing_medicines"]}
    assert plan["flags"]                                                              # there are flags to check
    for flag in plan["flags"]:
        assert flag["applies_to"], flag["rule_id"]
        for label, base in zip(flag["applies_to"], plain(flag["applies_to"])):
            assert base in understood | on_list, f"{flag['rule_id']} mentions {label}, which is not shown on the page"
            # a label means: on the list and NOT one of the typed medicines
            if label.endswith("(already on your list)"):
                assert base in on_list
            else:
                assert base in understood


def test_approving_does_not_add_a_medicine_that_is_already_on_the_list_under_another_name(client, family, ai):
    add_medicine(client, family["carer"], name="Amlodipine", strength="5 mg")
    plan = make_plan(client, family["elder"], "Amlo 5 mg", [item("Amlo", "5 mg", generic_guess="amlodipine")], ai)
    assert plan["items"][0]["generic_name"] == "amlodipine"
    r = client.post(f"/assistant/plans/{plan['id']}/approve", json={"acknowledged": True}, headers=family["carer"]).json()
    assert r["created"] == [] and r["skipped"][0]["name"] == "Amlo"
    assert [m["name"] for m in client.get("/medicines", headers=family["elder"]).json()] == ["Amlodipine"]


def test_the_page_shows_the_list_and_the_flag_details():
    page = (Path(__file__).resolve().parent.parent / "web/js/assistant.js").read_text(encoding="utf-8")
    assert "Already on your list: " in page and "plan.already_listed" in page
    assert page.count("f.detail ?") == 2                  # ask-doctor cards and "good to know" cards show the detail line
    assert "function stepLine(step)" in page and ".map(stepLine).filter(Boolean)" in page


# ---------- P8d: "what medicine should I take?" is a request for advice, not a plan ----------

FEVER = "I have slight fever and vomit what medicine should I take"


def count_plans(client, headers):
    return len(client.get("/assistant/plans", headers=headers).json())


def test_the_fever_text_gets_the_advice_message_and_no_plan(client, family, ai):
    ai.items = []                                    # the AI finds no medicine in these words
    r = client.post("/assistant/plan", json={"goal": FEVER}, headers=family["carer"])
    assert r.status_code == 200
    answer = r.json()
    assert answer["kind"] == "advice"
    assert answer["message"].startswith("Saathi cannot suggest medicines. For fever and vomiting please talk to a doctor or pharmacist.")
    assert "If you already have a prescription, type the medicine names from the strip." in answer["message"]
    # no plan to approve, no "unknown name" flag, nothing saved
    for key in ("id", "flags", "items", "steps", "status"):
        assert key not in answer
    assert count_plans(client, family["carer"]) == 0
    assert client.get("/medicines", headers=family["carer"]).json() == []


def test_the_advice_message_names_no_medicine(client, family, ai):
    ai.items = []
    message = client.post("/assistant/plan", json={"goal": FEVER}, headers=family["elder"]).json()["message"].lower()
    words = set(re.findall(r"[a-z]+", message))
    assert not (words & set(rules.DRUGS)), words & set(rules.DRUGS)


def test_advice_even_if_the_ai_calls_a_symptom_a_medicine_or_is_down(client, family, ai):
    ai.items = [item("fever", None), item("vomit", None)]    # the AI wrongly lists symptoms as medicines
    assert client.post("/assistant/plan", json={"goal": FEVER}, headers=family["elder"]).json()["kind"] == "advice"
    ai.down = True                                            # keyword reader finds nothing
    assert client.post("/assistant/plan", json={"goal": FEVER + " now"}, headers=family["elder"]).json()["kind"] == "advice"
    assert client.post("/assistant/plan", json={"goal": "my head hurts, I have a headache"}, headers=family["elder"]).json()["kind"] == "advice"
    assert count_plans(client, family["carer"]) == 0


def test_a_normal_plan_still_works_and_shows_no_already_listed(client, family, ai):
    plan = make_plan(client, family["elder"], "amlodipine 5 mg and metformin 500 mg",
                     [item("amlodipine", "5 mg"), item("metformin", "500 mg")], ai)
    assert "kind" not in plan and plan["status"] == "pending"
    assert [i["name_as_said"] for i in plan["items"]] == ["amlodipine", "metformin"]
    assert plan["already_listed"] == []
    all_steps_are_sentences(plan)


def test_a_medicine_with_a_symptom_word_is_still_a_plan(client, family, ai):
    plan = make_plan(client, family["elder"], "metformin 500 mg twice daily for sugar, and I have a cough",
                     [item("metformin", "500 mg")], ai)
    assert "kind" not in plan and plan["items"][0]["generic_name"] == "metformin"


def test_already_on_your_list_only_names_medicines_the_plan_repeats(client, family, ai):
    for name in ("Ibuprofen", "Zinc"):
        add_medicine(client, family["carer"], name=name, strength="10 mg")
    plan = make_plan(client, family["elder"], "zinc 20 mg and metformin 500 mg",
                     [item("zinc", "20 mg"), item("metformin", "500 mg")], ai)
    assert plan["already_listed"] == ["Zinc"]                       # Ibuprofen is not repeated, so it is not listed
    assert sorted(plan["existing_medicines"]) == ["Ibuprofen", "Zinc"]


def test_the_fever_text_has_only_real_steps_when_made_into_a_plan(db, family, ai):
    """build_plan called directly (no server). Even if a plan were built, every step is a non-empty string."""
    from app.models import User
    user = db.query(User).filter_by(name="Elder").one()
    plan = assistant.build_plan(db, user, "I want to feel better")      # a plan with nothing understood
    all_steps_are_sentences(plan)
    assert all(isinstance(s["what"], str) and s["what"].strip() for s in plan["steps"])
    assert assistant._only_real_steps([{"tool": "x", "by": "app", "what": ""}, {"tool": "y"}, "text",
                                       {"tool": "z", "by": "app", "what": "Done."}]) == [{"tool": "z", "by": "app", "what": "Done."}]
    fever = assistant.build_plan(db, user, FEVER)
    assert fever["kind"] == "advice"


def test_the_page_shows_the_advice_without_an_approve_button():
    page = (Path(__file__).resolve().parent.parent / "web/js/assistant.js").read_text(encoding="utf-8")
    start = page.index("function adviceView(answer)")
    advice = page[start:page.index("function showPlan(plan)")]
    assert "answer.message" in advice and "Approve" not in advice
    assert 'plan.kind === "advice"' in page
