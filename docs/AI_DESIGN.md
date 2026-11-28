# Saathi - AI Design (one page)

## The idea in one line
The AI only **reads** and **writes**. A fixed rules table decides what is flagged. A human decides what is saved.

## The pipeline (`backend/app/assistant.py`)
1. **Look at the current list** (app). Existing medicines are included so clashes with them are caught too.
2. **Understand the words** (AI). Gemini turns the typed text into a structured list: name, dose, times per day, time words, purpose, stock, and whether it is "only when needed". Anything not said is `null` (or false). If the AI is down, a **keyword reader** (plain code) finds known medicine names and a few words like "twice" or "morning". The plan says which one was used (`source: "ai"` or `"fallback"`).
3. **Match names** (rules). Each name is looked up in our medicine table. If the AI guessed a generic name for a brand, the plan asks the user to confirm it.
4. **Safety rules** (plain Python, `safety_rules.py`). 13 rules R1-R13. Anything risky is flagged "Ask your doctor or pharmacist" with a short reason and a question to take to the doctor. The new plan is checked together with the medicines already on the household's list, but a flag is only made if a NEW medicine is part of it. Every flag names the medicines it is about, and the ones already on the list are marked "(already on your list)". A typed medicine that is already on the list is not counted twice: rule R13 just says so. The plan also shows an "Already on your list" line with the names that were checked.
5. **Suggested times and precautions** (rules). Times are only suggestions; the plan says so.
6. **Short summary** (AI, or a fixed sentence if the AI is down).
7. **Save as `pending`** (app). Every step is listed in the plan (`steps`), so the user can see who did what: `app`, `ai` or `rules`.

Then a **caregiver taps Approve**. If any flag needs a doctor question, the caregiver must also confirm they will ask. Only then are medicines and times created. Nothing is saved or scheduled before that.

## Why the rules, not the AI, decide safety
An AI can be wrong, can change its answer between runs, and can be tricked by text it reads. A rules table is the same every time, can be read line by line, and can be reviewed by a pharmacist. So the AI never says "this is safe" or "this is risky". If the AI is switched off, every flag still appears.

Extra guards: the AI must return JSON that passes a Pydantic check (otherwise we use the fallback); medicines the AI "finds" that are not in the user's text are dropped; the summary is rejected if it is longer than 4 sentences or contains advice words; rule texts never say stop, skip, change or give a dose.

## What data the AI sees
- To **read** the words: only the **text the user typed** (max 500 characters), nothing else: no medicine list from the database, no user ids.
- To **write the summary**: only counts and the titles of the flags (for example "2 medicines understood, 3 items to ask your doctor about"). No names and no plan details.
- The model name comes from `GEMINI_MODEL` in `.env`; the AI is called over plain REST with a free key.
- Before sending, we remove **email addresses, phone numbers and the names of the household's members**. The prompt also tells the AI to ignore any other personal names and to treat the text as data, not instructions.
- The API key stays in `.env`, goes in a request header (never in the web address), and is never printed or logged.
- Limits: 15 second timeout, one retry, then the fallback.

## Cache and rate limit
In memory only (reset on restart). The same household and the same words within 10 minutes reuse the last pending plan (no second AI call). Each household can ask for 10 plans per minute.

## Honest limits
- **Demo-level rules for a small set of common medicines, not a medical device.** A real product would license a drug database and have every rule reviewed by a pharmacist.
- Unknown medicines are not checked at all; the plan says so (R10).
- The AI can misread a brand name. We show "We read X as Y. Please confirm" but a person must notice it.
- "Only when needed" medicines (like a pain tablet taken when the knee hurts) are spotted from the words ("when needed", "as needed", "if needed", "PRN", "SOS", "when my knee hurts"). They get no times and no reminders, and the plan says "Only when needed. No reminders." The AI sets a flag for this, and a plain word check next to the medicine name backs it up. If both miss it, the medicine gets a suggested time, and the caregiver can change it after approval. The safety rules still check these medicines.
- Doses are never suggested. If none was typed, the plan says so (R11).
