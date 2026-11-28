"""Safety rules. Plain Python only: no AI, no network.

The AI never decides what is safe. This fixed table does.
DEMO LEVEL: a small set of common medicines. Not a medical device.
"""
import re

# ---------- Known medicines (generic name -> group) ----------

GROUPS = {
    "ace_inhibitor": ["enalapril", "ramipril", "lisinopril", "perindopril"],
    "arb": ["losartan", "telmisartan", "olmesartan", "valsartan"],
    "calcium_channel_blocker": ["amlodipine", "nifedipine"],
    "beta_blocker": ["atenolol", "metoprolol", "propranolol", "bisoprolol", "carvedilol"],
    "diuretic": ["hydrochlorothiazide", "chlorthalidone", "indapamide", "furosemide"],
    "potassium_sparing": ["spironolactone"],
    "potassium_supplement": ["potassium"],
    "biguanide": ["metformin"],
    "sulfonylurea": ["glimepiride", "gliclazide", "glipizide"],
    "insulin": ["insulin"],
    "dpp4_inhibitor": ["sitagliptin", "vildagliptin", "linagliptin"],
    "sglt2_inhibitor": ["dapagliflozin", "empagliflozin"],
    "statin": ["atorvastatin", "rosuvastatin", "simvastatin"],
    "antiplatelet": ["aspirin", "clopidogrel"],
    "anticoagulant": ["warfarin", "apixaban", "rivaroxaban"],
    "nsaid": ["ibuprofen", "diclofenac", "naproxen", "aceclofenac"],
    "paracetamol": ["paracetamol"],
    "thyroid": ["levothyroxine"],
    "ppi": ["pantoprazole", "omeprazole", "esomeprazole"],
    "mineral": ["calcium", "iron"],
}
DRUGS = {name: group for group, names in GROUPS.items() for name in names}

BP_GROUPS = {"ace_inhibitor", "arb", "calcium_channel_blocker", "beta_blocker",
             "diuretic", "potassium_sparing"}
# Two medicines from one of these groups may be a repeat (rule R9)
DUPLICATE_GROUPS = {"ace_inhibitor", "arb", "calcium_channel_blocker", "beta_blocker", "statin", "nsaid", "ppi", "sulfonylurea"}

ASK = "Please ask your doctor or pharmacist."  # every explanation ends with this


def lookup_generic(text):
    """Find a known medicine name inside some text. Returns the generic name or None."""
    for word in re.findall(r"[a-z]+", (text or "").lower()):
        if word in DRUGS:
            return word
    return None


# ---------- The rules ----------
# Each item given to the rules is a dict: name, generic, group, dose_text, existing.
# "existing" = already on the household's list. The rules check the NEW plan together with that list,
# but a flag is only made if at least one NEW medicine is part of it (the old list is never
# flagged on its own). Existing medicines are always labelled "(already on your list)".

ON_LIST = " (already on your list)"


def _new(items):
    return [i for i in items if not i.get("existing")]


def _items(items, groups):
    """The items that belong to any of these groups."""
    return [i for i in items if i.get("group") in groups]


def _both(items, first, second):
    """If both sets of groups are present, return all the items involved."""
    a, b = _items(items, first), _items(items, second)
    return a + b if a and b else []


def _r2(items):
    nsaid = _items(items, {"nsaid"})
    raas = _items(items, {"ace_inhibitor", "arb"})
    water = _items(items, {"diuretic"})
    return nsaid + raas + water if nsaid and raas and water else []


def _r9(items):
    """A possible repeat: the same medicine typed more than once in the plan,
    or two DIFFERENT medicines of the same family (for example amlodipine and nifedipine)."""
    found = []
    typed = [i for i in _new(items) if i.get("generic")]
    for generic in dict.fromkeys(i["generic"] for i in typed):
        copies = [i for i in typed if i["generic"] == generic]
        if len(copies) > 1:
            found += copies
    for group in sorted(DUPLICATE_GROUPS):
        members = _items(items, {group})
        if len({i["generic"] for i in members}) > 1:
            found += members
    return found


def same_medicine(a, b):
    """Are these two entries the same medicine? (same generic name, or the same name)"""
    if a.get("generic") and a.get("generic") == b.get("generic"):
        return True
    return a["name"].strip().lower() == b["name"].strip().lower()


RULES = [
    {"id": "R1", "severity": "ask_doctor",
     "title": "Pain-relief tablets and blood pressure medicines",
     "why": "Pain-relief tablets of this type can raise blood pressure and make blood pressure "
            "medicines work less well. " + ASK,
     "question": "I take a pain-relief tablet and a blood pressure medicine. Is this combination fine for me?",
     "check": lambda items: _both(items, {"nsaid"}, BP_GROUPS)},
    {"id": "R2", "severity": "ask_doctor",
     "title": "Three medicines that can strain the kidneys",
     "why": "A pain-relief tablet taken together with a blood pressure medicine and a water tablet "
            "can strain the kidneys. " + ASK,
     "question": "I take a pain-relief tablet, a blood pressure medicine and a water tablet together. Is that fine for my kidneys?",
     "check": _r2},
    {"id": "R3", "severity": "ask_doctor",
     "title": "Pain-relief tablets and blood thinners",
     "why": "Taking these together gives a higher chance of bleeding. " + ASK,
     "question": "I take a pain-relief tablet and a blood thinner. Is this combination fine for me?",
     "check": lambda items: _both(items, {"nsaid"}, {"anticoagulant", "antiplatelet"})},
    {"id": "R4", "severity": "ask_doctor",
     "title": "Two blood thinners together",
     "why": "Taking these together gives a higher chance of bleeding. Doctors sometimes prescribe "
            "them together on purpose, so it is good to confirm. " + ASK,
     "question": "I take two blood thinners together. Is this meant for me?",
     "check": lambda items: _both(items, {"antiplatelet"}, {"anticoagulant"})},
    {"id": "R5", "severity": "ask_doctor",
     "title": "Potassium in the blood can get too high",
     "why": "Some blood pressure medicines together with potassium or a potassium-sparing "
            "tablet can make the potassium in your blood too high. " + ASK,
     "question": "Do I need a blood test to check my potassium?",
     "check": lambda items: _both(items, {"ace_inhibitor", "arb"},
                                  {"potassium_sparing", "potassium_supplement"})},
    {"id": "R6", "severity": "ask_doctor",
     "title": "Two similar blood pressure medicines",
     "why": "These two types are usually not taken together, but sometimes a doctor intends it. " + ASK,
     "question": "I take two similar blood pressure medicines. Is this meant for me?",
     "check": lambda items: _both(items, {"ace_inhibitor"}, {"arb"})},
    {"id": "R7", "severity": "ask_doctor",
     "title": "Blood pressure medicine and sugar medicine",
     "why": "Beta blockers can hide the warning signs of low blood sugar, such as shakiness "
            "and fast heartbeat. " + ASK,
     "question": "Will my heart medicine hide the signs of low sugar? What signs should I watch for?",
     "check": lambda items: _both(items, {"beta_blocker"}, {"sulfonylurea", "insulin"})},
    {"id": "R8", "severity": "ask_doctor",
     "title": "Thyroid tablet and calcium or iron",
     "why": "Calcium or iron can reduce how well the thyroid tablet is absorbed. They are "
            "usually taken hours apart. " + ASK,
     "question": "How many hours apart should I take my thyroid tablet and my calcium or iron?",
     "check": lambda items: _both(items, {"thyroid"}, {"mineral"})},
    {"id": "R9", "severity": "ask_doctor",
     "title": "Possible repeat medicine",
     "why": "Two of these medicines are the same, or they are from the same family and do a similar job. "
            "It may be a repeat. " + ASK,
     "question": "I have two medicines from the same family. Is this meant for me?",
     "check": _r9},
    {"id": "R10", "severity": "ask_doctor",
     "title": "I cannot check this one",
     "why": "I do not know this name, so I cannot check it. A name like 'BP tablet' or "
            "'sugar tablet' is not enough: the real medicine name is on the strip or the "
            "prescription. " + ASK,
     "question": "Can you help me find the exact name of this medicine?",
     "check": lambda items: [i for i in _new(items) if not i.get("generic")]},
    {"id": "R11", "severity": "ask_doctor",
     "title": "No dose was given",
     "why": "I never suggest a dose. Please copy the dose from the prescription or the strip. " + ASK,
     "question": "What is the dose written on my prescription for this medicine?",
     "check": lambda items: [i for i in _new(items) if not (i.get("dose_text") or "").strip()]},
    {"id": "R12", "severity": "info",
     "title": "Many medicines",
     "why": "Taking 5 or more medicines is a good reason for a regular medicine review. " + ASK,
     "question": "Can I have a regular review of all my medicines?",
     "check": lambda items: list(items) if len(items) >= 5 else []},
    # R13 is worked out in check_plan (it needs to know which typed medicines are already on the list)
    {"id": "R13", "severity": "info",
     "title": "Already on your list",
     "why": "These medicines are already on your list, so Saathi will not add them a second time. " + ASK,
     "question": "Is my medicine list up to date?",
     "check": None},
]


def _label(item):
    return item["name"] + (ON_LIST if item.get("existing") else "")


def _flag(rule, involved, detail=""):
    """A flag. applies_to names every medicine it is about, and marks the ones already on the list."""
    names = list(dict.fromkeys(_label(i) for i in involved))
    return {"rule_id": rule["id"], "severity": rule["severity"], "title": rule["title"],
            "why": rule["why"], "question_for_doctor": rule["question"], "applies_to": names,
            "detail": detail}


def check_plan(items):
    """Run every rule on the new plan together with the household's list. Returns flags, 'ask_doctor' first."""
    new = _new(items)
    # A typed medicine that is ALREADY on the list is the same medicine, not a second one:
    # its old copy is left out of the checks (so nothing is counted twice) and rule R13 says so.
    already, working = [], []
    for item in items:
        if item.get("existing") and any(same_medicine(item, n) for n in new):
            already.append(item)
        else:
            working.append(item)

    flags = []
    for rule in RULES:
        if rule["check"] is None:
            continue
        involved = list({id(i): i for i in rule["check"](working)}.values())  # no repeats, keep order
        if involved and any(not i.get("existing") for i in involved):  # the plan must be part of it
            detail = ""
            if rule["id"] == "R12":  # show exactly what was counted
                detail = f"I counted {len(involved)} medicines: " + ", ".join(_label(i) for i in involved) + "."
            flags.append(_flag(rule, involved, detail))
    if already:
        flags.append(_flag(next(r for r in RULES if r["id"] == "R13"), already))
    # Nothing new was named at all: ask for the real medicine names (R10)
    if not new and not any(f["rule_id"] == "R10" for f in flags):
        r10 = next(r for r in RULES if r["id"] == "R10")
        flags.append(_flag(r10, []))
    flags.sort(key=lambda f: f["severity"] != "ask_doctor")  # stable: keeps rule order
    return flags


# ---------- Precautions (short, per group) ----------

LOW_SUGAR = ("Do not skip meals. Signs of low sugar are shakiness, sweating and confusion; "
             "tell your doctor if they happen.")
BP_TEXT = "Stand up slowly; some dizziness can happen."


def precautions_for(group, generic):
    """Returns (list of short notes, with_food)."""
    notes, with_food = [], False
    if group == "biguanide":
        notes.append("Take with or just after food to reduce stomach upset.")
        with_food = True
    if group == "sulfonylurea":
        notes.append(LOW_SUGAR)
        with_food = True
    if group == "insulin":
        notes.append(LOW_SUGAR)
    if group == "nsaid":
        notes.append("Take after food to protect the stomach.")
        with_food = True
    if generic == "aspirin":
        notes.append("Take after food.")
        with_food = True
    if group == "thyroid":
        notes.append("Take on an empty stomach in the morning, 30 to 60 minutes before breakfast.")
    if group == "diuretic":
        notes.append("Usually taken in the morning so you are not up at night.")
    if group in BP_GROUPS:
        notes.append(BP_TEXT)
    if group == "anticoagulant":
        notes.append("If you miss a dose, ask your doctor or pharmacist what to do. Do not double up.")
    return notes, with_food


# ---------- Suggested times (always only suggestions) ----------

TIME_WORDS = {"morning": "08:00", "afternoon": "14:00", "evening": "18:00", "night": "21:00"}
PER_DAY = {1: ["08:00"], 2: ["08:00", "20:00"], 3: ["08:00", "14:00", "20:00"],
           4: ["07:00", "12:00", "17:00", "21:00"]}


def default_times(generic, group, times_per_day, time_words, all_generics):
    """Times for one medicine. Use what the user said; otherwise sensible defaults."""
    # 1. Times the user stated in words
    stated = {TIME_WORDS[w] for w in (time_words or []) if w in TIME_WORDS}
    if stated:
        return sorted(stated)
    # 2. Special medicines when no frequency (or just once a day) was given
    if times_per_day in (None, 1):
        if group == "thyroid":
            return ["06:30"]
        if group == "statin":
            return ["21:00"]
        if group == "mineral" and "levothyroxine" in all_generics:
            return ["14:00"]
    # 3. By how many times a day (once a day if unknown)
    return PER_DAY.get(times_per_day, PER_DAY[1])
