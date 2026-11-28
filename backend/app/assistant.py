"""The assistant pipeline: words -> draft plan -> safety rules -> saved as 'pending'.

The AI only READS the words and WRITES a summary. The safety flags come from
safety_rules.py. Nothing becomes a real medicine until a caregiver approves.
"""
import json
import re
import threading
import time

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import llm, services
from . import safety_rules as rules
from .models import AIPlan, Medicine, ScheduleTime, User

DISCLAIMER = ("Saathi does not give medical advice. "
              "This is a draft to discuss with your doctor or pharmacist.")
TIMES_NOTE = "These times are only suggestions. Please check them before you approve."
ACK_MESSAGE = "Please confirm you will ask your doctor or pharmacist about the flagged items."

# ---------- "What medicine should I take?" (a request for medical advice) ----------
# Saathi never suggests medicines. If the words are about symptoms, or ask what to take, and no
# real medicine name was typed, we answer with a kind fixed message. No plan is made or saved.

SYMPTOMS = [  # (words to look for, how we say it back)
    (r"fever|temperature", "fever"), (r"vomit\w*|throwing up|nausea|nauseous|feel sick", "vomiting"),
    (r"cough\w*", "cough"), (r"cold|flu", "cold"), (r"headache|migraine", "headache"),
    (r"diarrh\w*|loose motions?", "loose motions"), (r"dizz\w*", "dizziness"),
    (r"rash|itching|itchy", "a rash"), (r"sore throat", "a sore throat"),
    (r"(?:stomach|belly|body|back|chest|joint|knee|leg|tooth)\s?(?:pain|ache)|cramps?", "pain"),
    (r"pain|ache|aching|unwell|not feeling well|weakness|infection", "this"),
]
SYMPTOM_WORDS = re.compile(r"\b(?:" + "|".join(w for w, _ in SYMPTOMS) + r")\b", re.IGNORECASE)
ASKS_WHAT_TO_TAKE = re.compile(
    r"\b(?:what|which)\b[^.?]*\b(?:medicines?|medications?|tablets?|drugs?|pills?|syrup)\b[^.?]*\b(?:take|use|have|get|good|best|help)\b"
    r"|\b(?:what|which)\b[^.?]*\bshould i (?:take|use|have)\b"
    r"|\b(?:suggest|recommend|advise|prescribe)\b[^.?]*\b(?:medicines?|medications?|tablets?|drugs?|pills?)\b",
    re.IGNORECASE)


def _symptoms_in(text):
    """The symptoms named in the text, in everyday words (no repeats)."""
    found = []
    for words, label in SYMPTOMS:
        if re.search(r"\b(?:" + words + r")\b", text, re.IGNORECASE) and label not in found:
            found.append(label)
    return [f for f in found if f != "this"] or found


def advice_message(text):
    """The fixed, kind answer. It never names a medicine."""
    symptoms = _symptoms_in(text)
    about = " and ".join(symptoms) if symptoms and symptoms != ["this"] else "this"
    return (f"Saathi cannot suggest medicines. For {about} please talk to a doctor or pharmacist. "
            "If it is severe, lasts long, or you feel very unwell, get medical help right away. "
            "If you already have a prescription, type the medicine names from the strip.")

# ---------- Rate limit and cache (kept in memory; they reset when the server restarts) ----------

RATE_LIMIT = 10        # plan requests ...
RATE_WINDOW = 60       # ... per this many seconds, per household
CACHE_SECONDS = 600    # same goal text within 10 minutes reuses the last plan

_lock = threading.Lock()
_requests = {}  # household id -> times of recent requests
_cache = {}     # (household id, goal text) -> (time, plan id)


def reset_state():
    """Clear the rate limit and cache (used by tests)."""
    with _lock:
        _requests.clear()
        _cache.clear()


def _too_many_requests(household_id):
    """Count this request. Returns True if the household did too many in the last minute."""
    now = time.time()
    with _lock:
        recent = [t for t in _requests.get(household_id, []) if now - t < RATE_WINDOW]
        if len(recent) >= RATE_LIMIT:
            _requests[household_id] = recent
            return True
        recent.append(now)
        _requests[household_id] = recent
        return False


# ---------- Backup reader (no AI): looks for known medicine names and a few words ----------

FREQUENCY_WORDS = [("four times", 4), ("thrice", 3), ("three times", 3),
                   ("twice", 2), ("once", 1), ("daily", 1)]
DOSE = r"(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|units?))"


# "Only when needed" phrases: "when needed", "as needed", "if needed", "PRN", "SOS", "when my knee hurts"...
AS_NEEDED = re.compile(
    r"\b(?:when(?:ever)? needed|as needed|if needed|as required|when required|only when needed|prn|sos)\b"
    r"|\bwhen (?:my|the|i)\b[^.,;]*?\b(?:hurts?|aches?|aching|pains?|painful|sore|need)\b"
    r"|\bwhen i (?:have|get|feel)\b")


def _how_often(words_text):
    """Read 'twice', 'morning', 'when needed' and similar words.
    Returns (times per day or None, time words, only when needed?)."""
    as_needed = bool(AS_NEEDED.search(words_text))
    per_day = None if as_needed else next((n for word, n in FREQUENCY_WORDS if word in words_text), None)
    words = [] if as_needed else [w for w in rules.TIME_WORDS if re.search(rf"\b{w}\b", words_text)]
    return per_day, words, as_needed


def _as_needed_near(text, name):
    """Does the text say 'when needed' (or similar) right after this medicine's name?
    (Used as a safety net next to the AI. It only looks up to the next 'and', comma or full stop.)"""
    lower = text.lower()
    at = lower.find(name.lower())
    if at < 0:
        return False
    part = re.split(r"\band\b|[,;.\n]", lower[at + len(name):])[0]
    return bool(AS_NEEDED.search(part))


def keyword_reader(text):
    """Find known medicine names in the text. Same output shape as the AI reader."""
    found = []
    for clause in re.split(r"[,;.\n]+", text):  # work on one part of the sentence at a time
        lower = clause.lower()
        hits = list(re.finditer(r"\b(" + "|".join(rules.DRUGS) + r")\b", lower))
        # Each medicine reads the words after its name, up to the next medicine name
        info = []
        for n, hit in enumerate(hits):
            end = hits[n + 1].start() if n + 1 < len(hits) else len(lower)
            segment = lower[hit.end():end]
            info.append(_how_often(segment))
        nothing = (None, [], False)
        if len(hits) == 1 and info[0] == nothing:  # only one medicine: use the whole part
            info[0] = _how_often(lower)
        # "metformin and amlodipine twice daily": a name followed only by "and" shares the next words
        for n in range(len(hits) - 2, -1, -1):
            gap = re.sub(DOSE, "", lower[hits[n].end():hits[n + 1].start()])
            if info[n] == nothing and re.fullmatch(r"\W*(and|&)?\W*", gap):
                info[n] = info[n + 1]

        for hit, (per_day, words, as_needed) in zip(hits, info):
            name = hit.group(1)
            # A dose right after the name ("metformin 500 mg") or right before it ("500 mg metformin")
            dose = (re.search(rf"\b{name}\b\W{{0,3}}{DOSE}", lower)
                    or re.search(rf"{DOSE}\s*(?:of\s+)?\b{name}\b", lower))
            found.append({
                "name_as_said": clause[hit.start():hit.end()],
                "generic_guess": None,
                "dose_text": dose.group(1).strip() if dose else None,
                "pills_per_dose": None, "times_per_day": per_day, "time_words": words,
                "purpose": None, "stock": None, "as_needed": as_needed,
            })
    return found


# ---------- Small helpers ----------

def _plural(n, word):
    return f"{n} {word}" + ("" if n == 1 else "s")


def template_summary(n_items, n_ask):
    """Fixed sentences used when the AI is not available."""
    if n_items:
        first = f"I found {_plural(n_items, 'medicine')} in what you wrote."
    else:
        first = "I could not find a medicine name. Please type the real medicine names."
    if n_ask:
        second = f"There {'is' if n_ask == 1 else 'are'} {_plural(n_ask, 'thing')} to ask your doctor or pharmacist."
    else:
        second = "My simple checks found nothing to ask about, but they only cover common medicines."
    return f"{first} {second} Nothing is saved until a caregiver taps Approve."


def _existing_entry(med):
    """A medicine already in the household, in the shape the rules expect."""
    generic = rules.lookup_generic(med.name)
    return {"name": med.name, "generic": generic, "group": rules.DRUGS.get(generic),
            "dose_text": med.strength, "existing": True}


def plan_out(row: AIPlan) -> dict:
    """A saved plan as the app sees it."""
    return {"id": row.id, "status": row.status, "created_at": row.created_at.isoformat(),
            "goal": row.goal_text, **json.loads(row.plan_json)}


def get_plan(db: Session, plan_id: int, household_id: int) -> AIPlan:
    """Find a plan, but only in this household."""
    row = db.get(AIPlan, plan_id)
    if row is None or row.household_id != household_id:
        raise HTTPException(404, "Plan not found")
    return row


def _only_real_steps(steps):
    """Every step must say something: drop any step without text, so the page never shows a blank line."""
    return [st for st in steps if isinstance(st, dict) and isinstance(st.get("what"), str) and st["what"].strip()]


# ---------- Build a plan ----------

def build_plan(db: Session, user: User, goal_text: str) -> dict:
    goal = " ".join(goal_text.split())[:llm.MAX_GOAL_CHARS]

    # Same household + same words within 10 minutes: reuse the last plan (no AI call)
    key = (user.household_id, goal.lower())
    with _lock:
        hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_SECONDS:
        old = db.get(AIPlan, hit[1])
        if old and old.status == "pending":
            return plan_out(old)

    if _too_many_requests(user.household_id):
        raise HTTPException(429, "Too many requests. Please wait a minute and try again.")

    steps = []

    # a) What the household already takes (so clashes with old medicines are caught too)
    existing = db.scalars(select(Medicine).where(
        Medicine.household_id == user.household_id, Medicine.active == True)).all()  # noqa: E712
    existing_names = [m.name for m in existing]
    steps.append({"tool": "get_current_medicines", "by": "app",
                  "what": (f"Looked at your list. It already has {_plural(len(existing), 'medicine')}: {', '.join(existing_names)}."
                           if existing else "Looked at your list. It has no medicines yet.")})

    # b) Understand the words: AI first, keyword reader if the AI is not available.
    #    Names of family members are removed before anything is sent to the AI.
    family = db.scalars(select(User.name).where(User.household_id == user.household_id)).all()
    safe_text = llm.clean_goal_text(goal, hide_names=family)
    try:
        raw = llm.extract_medicines(safe_text)
        source = "ai"
        # Keep only medicines that really appear in the text (guards against made-up ones)
        wanted = " ".join(safe_text.lower().split())
        kept = [r for r in raw if " ".join(r["name_as_said"].lower().split()) in wanted]
        dropped = len(raw) - len(kept)
        raw = kept
        found = ", ".join(r["name_as_said"] for r in raw)
        what = (f"The AI read what you typed and found {_plural(len(raw), 'medicine')}" + (f": {found}." if raw else ".")
                + " It only reads the words. It did not choose any dose, time or safety check.")
        if dropped:
            what += f" {_plural(dropped, 'item')} not found in your words {'was' if dropped == 1 else 'were'} ignored."
        steps.append({"tool": "understand_goal", "by": "ai", "what": what})
    except llm.LLMUnavailable:
        raw = keyword_reader(safe_text)
        source = "fallback"
        found = ", ".join(r["name_as_said"] for r in raw)
        steps.append({"tool": "understand_goal", "by": "app",
                      "what": ("The AI was not available, so a simple keyword reader looked for known medicine names in what you typed. "
                               f"It found {_plural(len(raw), 'medicine')}" + (f": {found}." if raw else "."))})

    # b2) A symptom is not a medicine. If there is no real medicine name and the words ask for advice
    #     (or only name symptoms), do not make a plan: answer with the fixed message. Nothing is saved.
    raw = [r for r in raw if not SYMPTOM_WORDS.fullmatch(r["name_as_said"].strip())]
    if not any(rules.lookup_generic(r["name_as_said"]) or rules.lookup_generic(r.get("generic_guess")) for r in raw):
        if ASKS_WHAT_TO_TAKE.search(goal) or (SYMPTOM_WORDS.search(goal) and not raw):
            return {"kind": "advice", "message": advice_message(goal), "disclaimer": DISCLAIMER}

    # c) Match each name to the known-medicine list
    items = []
    for r in raw:
        name = r["name_as_said"].strip()
        generic = rules.lookup_generic(name)
        confirm = None
        if generic is None:  # maybe the AI knows the generic name of a brand
            generic = rules.lookup_generic(r.get("generic_guess"))
            if generic:
                confirm = f"We read '{name}' as {generic}. Please confirm."
        items.append({"name_as_said": name, "generic_name": generic, "recognised": generic is not None,
                      "dose_text": r.get("dose_text"), "pills_per_dose": r.get("pills_per_dose"),
                      "purpose": r.get("purpose"), "stock": r.get("stock"), "confirm_text": confirm,
                      # "only when needed": what the reader said, plus a check of the words next to the name
                      "as_needed": bool(r.get("as_needed")) or _as_needed_near(safe_text, name),
                      "_per_day": r.get("times_per_day"), "_words": r.get("time_words")})
    known = sum(1 for i in items if i["recognised"])
    unknown = [i["name_as_said"] for i in items if not i["recognised"]]
    steps.append({"tool": "match_medicines", "by": "rules",
                  "what": f"Matched {known} of {_plural(len(items), 'name')} to the list of known medicines."
                          + (f" I cannot check these names: {', '.join(unknown)}." if unknown else "")})

    # d) Safety rules (plain code) on new + existing medicines
    check_items = [_existing_entry(m) for m in existing]
    check_items += [{"name": i["name_as_said"], "generic": i["generic_name"],
                     "group": rules.DRUGS.get(i["generic_name"]), "dose_text": i["dose_text"],
                     "existing": False} for i in items]
    flags = rules.check_plan(check_items)
    n_ask = sum(1 for f in flags if f["severity"] == "ask_doctor")
    steps.append({"tool": "check_safety_rules", "by": "rules",
                  "what": ("Checked the plan against a fixed rules table (plain code, not AI), together with "
                           + (f"the {_plural(len(existing), 'medicine')} already on your list." if existing else "your list, which is empty."))})
    for flag in flags:  # one step for each flag: which rule fired, and for which medicines
        about = ", ".join(flag["applies_to"]) if flag["applies_to"] else "what you typed"
        kind = "Rule" if flag["severity"] == "ask_doctor" else "Note"
        steps.append({"tool": "rule_fired", "by": "rules",
                      "what": f"{kind} {flag['rule_id']}: {flag['title']}. It is about: {about}."})
    if not flags:
        steps.append({"tool": "rule_fired", "by": "rules",
                      "what": "No rule fired. The rules only cover common medicines, so please still show this list to your doctor or pharmacist."})

    # e) Suggested times and short precautions
    all_generics = [c["generic"] for c in check_items if c["generic"]]
    for item in items:
        group = rules.DRUGS.get(item["generic_name"])
        per_day, words = item.pop("_per_day"), item.pop("_words")
        # "Only when needed" medicines get NO times (and so no reminders)
        item["times"] = [] if item["as_needed"] else rules.default_times(item["generic_name"], group, per_day, words, all_generics)
        item["precautions"], item["with_food"] = rules.precautions_for(group, item["generic_name"])
    n_needed = sum(1 for i in items if i["as_needed"])
    steps.append({"tool": "suggest_times_and_precautions", "by": "rules",
                  "what": "The rules table suggested times and added short precautions. Times are only suggestions. "
                          "Doses are only what you typed: nothing was suggested."
                          + (f" {_plural(n_needed, 'medicine')} marked 'only when needed' (no times, no reminders)." if n_needed else "")})

    # f) A short summary: AI if it is working, otherwise a fixed sentence
    summary = template_summary(len(items), n_ask)
    by = "app"
    if source == "ai":  # if the AI just failed, do not wait for it a second time
        facts = {"medicines_understood": len(items), "items_to_ask_doctor": n_ask,
                 "flag_titles": [f["title"] for f in flags], "needs_caregiver_approval": True}
        try:
            summary = llm.write_summary(facts)
            by = "ai"
        except llm.LLMUnavailable:
            pass
    steps.append({"tool": "write_summary", "by": by,
                  "what": ("The AI wrote the short summary. It was given only counts and the flag titles, not names or doses."
                           if by == "ai" else "Used a fixed summary sentence.")})

    # g) Save the draft. It stays 'pending' until a caregiver decides.
    steps.append({"tool": "wait_for_approval", "by": "app",
                  "what": "Waiting for caregiver approval. Nothing is saved or scheduled until a caregiver taps Approve."})
    # Medicines on the list that this plan names again (shown as "Already on your list")
    new_entries = [{"name": i["name_as_said"], "generic": i["generic_name"]} for i in items]
    already_listed = [m.name for m in existing
                      if any(rules.same_medicine(_existing_entry(m), n) for n in new_entries)]
    plan = {
        "summary": summary, "source": source, "items": items, "flags": flags,
        "existing_medicines": existing_names,  # all on the list: they were checked together with this plan
        "already_listed": already_listed,      # only those this plan names again
        "doctor_questions": list(dict.fromkeys(f["question_for_doctor"] for f in flags)),
        "needs_acknowledgement": n_ask > 0, "times_note": TIMES_NOTE,
        "steps": _only_real_steps(steps), "disclaimer": DISCLAIMER,
    }
    row = AIPlan(household_id=user.household_id, created_by=user.id, goal_text=goal,
                 status="pending", plan_json=json.dumps(plan), created_at=services.now_ist())
    db.add(row)
    db.commit()
    with _lock:
        _cache[key] = (time.time(), row.id)
    return plan_out(row)


# ---------- Approve / reject ----------

def _pending_plan(db, plan_id, user):
    row = get_plan(db, plan_id, user.household_id)
    if row.status != "pending":
        raise HTTPException(409, f"This plan is already {row.status}")
    return row


def approve_plan(db: Session, user: User, plan_id: int, acknowledged: bool) -> dict:
    """Turn a pending plan into real medicines. Only after a human says yes."""
    row = _pending_plan(db, plan_id, user)
    plan = json.loads(row.plan_json)
    if any(f["severity"] == "ask_doctor" for f in plan["flags"]) and not acknowledged:
        raise HTTPException(400, ACK_MESSAGE)

    # What is already on the list (the same check as rule R13 "Already on your list": same name or same generic)
    on_list = [_existing_entry(m) for m in db.scalars(select(Medicine).where(
        Medicine.household_id == user.household_id, Medicine.active == True))]  # noqa: E712
    created, skipped = [], []
    for item in plan["items"]:
        name = item["name_as_said"].strip()
        name = name[:1].upper() + name[1:]
        entry = {"name": name, "generic": item.get("generic_name")}
        if any(rules.same_medicine(entry, old) for old in on_list):  # do not add the same medicine twice
            skipped.append({"name": name, "reason": "Already in your medicine list"})
            continue
        med = Medicine(
            household_id=user.household_id, name=name, strength=item["dose_text"] or "",
            purpose=item["purpose"] or "", pills_per_dose=item["pills_per_dose"] or 1,
            stock=item["stock"] or 0, refill_threshold=5, with_food=item["with_food"],
            as_needed=bool(item.get("as_needed")),  # (plans saved before this option have no such key)
            times=[ScheduleTime(time_of_day=t) for t in ([] if item.get("as_needed") else item["times"])])
        db.add(med)
        on_list.append(entry)  # so the same medicine typed twice is only added once
        created.append(med)

    row.status = "approved"
    row.decided_by = user.id
    row.decided_at = services.now_ist()
    db.commit()
    message = f"Saved {_plural(len(created), 'medicine')}."
    if skipped:
        message += f" Skipped {len(skipped)} already in your list."
    return {"plan_id": row.id, "status": row.status, "message": message, "skipped": skipped,
            "created": [{"id": m.id, "name": m.name, "strength": m.strength,
                         "times": [t.time_of_day for t in m.times]} for m in created]}


def reject_plan(db: Session, user: User, plan_id: int) -> dict:
    row = _pending_plan(db, plan_id, user)
    row.status = "rejected"
    row.decided_by = user.id
    row.decided_at = services.now_ist()
    db.commit()
    return {"plan_id": row.id, "status": row.status, "message": "Plan rejected. Nothing was saved."}
