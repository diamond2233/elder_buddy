"""P8c: sign up (POST /auth/register) and the empty household."""
import re
from pathlib import Path

import pytest
from sqlalchemy import func, select

from app import assistant, llm
from app.auth import register_limiter, verify_pin
from app.models import Household, Medicine, User
from seed import reset_demo
# Shared helpers and fixtures (database, client, logged-in family) from the first test file
from test_core import add_medicine, client, db, family, login, make_household  # noqa: F401

ROOT = Path(__file__).resolve().parent.parent.parent
HASH_SHAPE = re.compile(r"[0-9a-f]{32}\$[0-9a-f]{64}")  # how a stored PIN hash looks: salt$hash


def signup(client, family_name="Verma family", name="Neha", pin="1234", limited=False):
    """Sign up. The 5-tries-a-minute limit is reset first, unless a test is about the limit itself."""
    if not limited:
        register_limiter.clear()
    return client.post("/auth/register", json={"family_name": family_name, "name": name, "pin": pin})


def auth(response):
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def counts(db):
    return db.scalar(select(func.count(Household.id))), db.scalar(select(func.count(User.id)))


# ---------- Signing up ----------

def test_register_creates_a_household_and_a_caregiver_and_logs_in(client, db):
    before = counts(db)
    r = signup(client, "  The   Vermas ", "  Neha   Verma ", "4821")
    assert r.status_code == 201
    assert set(r.json()) == {"access_token", "token_type"} and r.json()["token_type"] == "bearer"   # same answer as login
    assert counts(db) == (before[0] + 1, before[1] + 1)

    me = client.get("/me", headers=auth(r)).json()
    assert (me["name"], me["role"], me["household"]) == ("Neha Verma", "caregiver", "The Vermas")   # spaces tidied
    user = db.scalar(select(User).where(User.name == "Neha Verma"))
    assert user.role == "caregiver" and user.household.name == "The Vermas"
    assert user.pin_hash != "4821" and "4821" not in user.pin_hash
    assert verify_pin("4821", user.pin_hash) and not verify_pin("4822", user.pin_hash)   # hashed with the same PBKDF2 code

    # the new account also works with the normal login (name is not case-sensitive)
    assert client.post("/auth/token", data={"username": "neha verma", "password": "4821"}).status_code == 200
    assert client.post("/auth/token", data={"username": "Neha Verma", "password": "0000"}).status_code == 401
    # and it can do caregiver things straight away
    assert client.post("/medicines", json={"name": "Metformin", "times": ["08:00"]}, headers=auth(r)).status_code == 201


def test_a_name_can_only_be_used_once_whatever_the_capital_letters(client, family, db):
    first = signup(client, "Verma family", "Neha")
    assert first.status_code == 201
    households = counts(db)
    for name in ("Neha", "neha", "NEHA", "  neha  ", "Elder", "carer"):          # a new one, and ones that exist already
        r = signup(client, "Another family", name, "5555")
        assert r.status_code == 409, name
        assert r.json()["detail"] == "That name is taken. Try another."
    assert counts(db) == households                                                # no half-made family was left behind
    # the existing users can still log in as themselves
    assert login(client, "Elder", "1111") and login(client, "Neha", "1234")


@pytest.mark.parametrize("pin", ["123", "12345", "abcd", "12a4", "12 4", " 1234", "1234 ", "", "０１２３", "١٢٣٤", "12.4"])
def test_the_pin_must_be_exactly_four_digits(client, db, pin):
    before = counts(db)
    r = signup(client, "Verma family", "Neha", pin)
    assert r.status_code == 422 and r.json()["detail"] == "The PIN must be exactly 4 digits."
    assert counts(db) == before


def test_names_must_have_a_sensible_length(client, db):
    before = counts(db)
    for family_name, name, message in [
        ("Verma family", "N", "Your name must be 2 to 30 characters."),
        ("Verma family", "x" * 31, "Your name must be 2 to 30 characters."),
        ("Verma family", "   ", "Your name must be 2 to 30 characters."),
        ("V", "Neha", "The family name must be 2 to 40 characters."),
        ("v" * 41, "Neha", "The family name must be 2 to 40 characters."),
        ("   ", "Neha", "The family name must be 2 to 40 characters."),
    ]:
        r = signup(client, family_name, name)
        assert r.status_code == 422 and r.json()["detail"] == message, (family_name, name)
    assert counts(db) == before
    assert signup(client, "v" * 40, "n" * 30).status_code == 201                   # the longest allowed
    assert signup(client, "Ab", "Cd").status_code == 201                            # the shortest allowed


def test_signing_up_needs_no_login_but_all_three_fields(client):
    assert client.post("/auth/register", json={"family_name": "Verma family", "name": "Neha"}).status_code == 422
    assert client.post("/auth/register", json={}).status_code == 422


def test_sign_up_is_limited_to_five_tries_a_minute(client, db):
    for _ in range(5):                                                              # every try counts, even a bad one
        assert signup(client, "Verma family", "Neha", "12", limited=True).status_code == 422
    blocked = signup(client, "Verma family", "Neha", "1234", limited=True)
    assert blocked.status_code == 429 and blocked.json()["detail"] == "Too many tries. Please wait a minute."
    assert db.scalar(select(func.count(User.id))) == 0                              # nothing was made
    original = register_limiter.clock
    register_limiter.clock = lambda: original() + 61                                # a minute later
    try:
        assert signup(client, "Verma family", "Neha", "1234", limited=True).status_code == 201
    finally:
        register_limiter.clock = original


def test_good_sign_ups_count_too(client):
    register_limiter.clear()
    for n in range(5):
        assert signup(client, "Family", f"Person{n}", "1234", limited=True).status_code == 201
    assert signup(client, "Family", "Person9", "1234", limited=True).status_code == 429


# ---------- A new family starts empty, and cannot see anyone else's data ----------

def test_a_new_household_is_empty_and_cannot_see_the_demo_family(client, db):
    reset_demo(db)                                                                  # the Sharma family, with lots of data
    sharma = db.scalar(select(Household).where(Household.name == "Sharma family"))
    medicine_ids = [m.id for m in db.scalars(select(Medicine).where(Medicine.household_id == sharma.id))]
    assert medicine_ids
    riya = login(client, "Riya", "2222")
    dose = client.get("/today", headers=riya).json()[0]
    plan = client.post("/assistant/plan", json={"goal": "paracetamol 500 mg"}, headers=riya)
    new = auth(signup(client, "Verma family", "Neha"))

    # empty everywhere, and no error
    assert client.get("/medicines", headers=new).json() == []
    assert client.get("/today", headers=new).json() == []
    assert client.get("/alerts", headers=new).json() == []
    assert client.get("/assistant/plans", headers=new).json() == []
    stats = client.get("/stats/adherence?days=7", headers=new).json()
    assert stats["overall"] == {"taken": 0, "missed": 0, "skipped": 0, "percent": None}
    assert len(stats["days"]) == 7 and all(d["percent"] is None for d in stats["days"])
    # the other family's rows answer "not found", whichever way they are asked for
    for mid in medicine_ids:
        assert client.post(f"/medicines/{mid}/took-one", headers=new).status_code == 404
        assert client.post(f"/medicines/{mid}/refill", json={"tablets": 5}, headers=new).status_code == 404
        assert client.patch(f"/medicines/{mid}", json={"stock": 1}, headers=new).status_code == 404
        assert client.delete(f"/medicines/{mid}", headers=new).status_code == 404
    assert client.post(f"/doses/{dose['id']}/taken", headers=new).status_code == 404
    assert client.post(f"/doses/{dose['id']}/skip", headers=new).status_code == 404
    if plan.status_code == 200:
        pid = plan.json()["id"]
        assert client.get(f"/assistant/plans/{pid}", headers=new).status_code == 404
        assert client.post(f"/assistant/plans/{pid}/approve", json={"acknowledged": True}, headers=new).status_code == 404
    # and Sharma still has everything
    assert len(client.get("/medicines", headers=riya).json()) == 3


def test_the_assistant_works_for_an_empty_household(client, monkeypatch):
    assistant.reset_state()
    def ai_down(text):
        raise llm.LLMUnavailable("no AI in tests")
    monkeypatch.setattr(llm, "extract_medicines", ai_down)                          # use the keyword reader
    new = auth(signup(client, "Verma family", "Neha"))
    plan = client.post("/assistant/plan", json={"goal": "I take metformin 500 mg twice a day"}, headers=new)
    assert plan.status_code == 200 and plan.json()["existing_medicines"] == []
    assert plan.json()["steps"][0]["what"] == "Looked at your list. It has no medicines yet."
    nothing = client.post("/assistant/plan", json={"goal": "I want to feel better"}, headers=new)
    assert nothing.status_code == 200 and nothing.json()["items"] == []
    # approving makes the first medicine
    approve = client.post(f"/assistant/plans/{plan.json()['id']}/approve", json={"acknowledged": True}, headers=new)
    assert approve.status_code == 200 and [m["name"] for m in approve.json()["created"]] == ["Metformin"]
    assert len(client.get("/today", headers=new).json()) == 2


def test_pin_hashes_never_appear_in_any_answer(client, db):
    reset_demo(db)
    answers = []
    r = signup(client, "Verma family", "Neha", "4821")
    answers.append(r.text)
    new = auth(r)
    for path in ("/me", "/medicines", "/today", "/alerts", "/assistant/plans", "/stats/adherence?days=7"):
        answers.append(client.get(path, headers=new).text)
    riya = login(client, "Riya", "2222")
    for path in ("/me", "/medicines", "/today", "/alerts", "/assistant/plans"):
        answers.append(client.get(path, headers=riya).text)
    answers.append(client.post("/auth/token", data={"username": "Riya", "password": "2222"}).text)
    answers.append(signup(client, "Verma family", "Neha").text)                     # the "name is taken" answer
    answers.append(signup(client, "Verma family", "Zed", "1").text)                 # the "bad PIN" answer
    hashes = [u.pin_hash for u in db.scalars(select(User))]
    assert hashes and all(HASH_SHAPE.fullmatch(h) for h in hashes)
    for text in answers:
        assert "pin_hash" not in text and not HASH_SHAPE.search(text)
        assert not any(h in text for h in hashes)
    # in the code, only the sign-up route writes a hash
    main = (ROOT / "backend/app/main.py").read_text(encoding="utf-8")
    assert main.count("pin_hash") == 1 and "pin_hash=hash_pin(pin)" in main


# ---------- The phone and the web screens ----------

def test_the_phone_has_a_create_account_form():
    login_screen = (ROOT / "mobile/src/screens/LoginScreen.js").read_text(encoding="utf-8")
    for text in ("New family? Create account", "Create your family account", 'label="Family name"', 'label="Your name"',
                 'label="4-digit PIN"', 'label="Confirm PIN"', 'label="Create account"', "Back to log in",
                 "maxLength={4}", "The PIN must be exactly 4 digits.", "The two PINs do not match.",
                 "await register(familyName, userName, newPin)", "await signIn(token, user)"):
        assert text in login_screen, text
    assert login_screen.count("<BigButton") >= 5                                    # big buttons everywhere
    api = (ROOT / "mobile/src/api.js").read_text(encoding="utf-8")
    assert "export async function register(" in api and '"/auth/register"' in api and "family_name: familyName" in api
    assert not re.search(r"(AsyncStorage|SecureStore)\.\w+\([^)]*\bpin", login_screen, re.I)   # the PIN is never saved


def test_empty_household_messages_on_the_web_screens():
    today = (ROOT / "backend/web/js/today.js").read_text(encoding="utf-8")
    dashboard = (ROOT / "backend/web/js/dashboard.js").read_text(encoding="utf-8")
    medicines = (ROOT / "backend/web/js/medicines.js").read_text(encoding="utf-8")
    assert "No medicines yet" in today and "Add one or ask the Assistant." in today and "medicineCount === 0" in today
    assert "No medicines yet. Add one or ask the Assistant." in dashboard
    assert "No medicines yet" in medicines
    assert "Nothing needs attention." in dashboard and "No plans waiting." in (ROOT / "backend/web/js/assistant.js").read_text(encoding="utf-8")


def test_readme_explains_sign_up_and_the_demo_accounts():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    for text in ("Create account", "/auth/register", "4-digit PIN", "Dadaji", "Riya", "empty"):
        assert text in readme, text


def test_the_web_login_page_has_the_sign_up_form():
    page = (ROOT / "backend/web/login.html").read_text(encoding="utf-8")
    for text in ("New family? Create account", "Create your family account", 'id="reg-family"', 'id="reg-name"',
                 'id="reg-pin"', 'id="reg-pin2"', 'maxlength="4"', "Create account", "Back to log in"):
        assert text in page, text
    for label in ("Family name", "Your name", "4-digit PIN", "Confirm PIN"):                  # every field has a label
        assert f">{label}</label>" in page, label
    script = (ROOT / "backend/web/js/common.js").read_text(encoding="utf-8")
    assert '"/auth/register"' in script and "The PIN must be exactly 4 digits." in script and "The two PINs do not match." in script
    assert "innerHTML" not in script
