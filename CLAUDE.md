# Saathi - Project Rules

## PRODUCT
Saathi helps elderly people take medicines on time. Two users: the **elder** and a **caregiver** (family member).

## SAFETY
- The AI only DRAFTS a plan.
- A fixed rules table (plain code, not AI) checks the draft and flags anything as "Ask your doctor or pharmacist" with a short reason.
- Nothing is saved or scheduled until a human taps **Approve**.
- The app never gives medical advice and shows a short disclaimer.
- The AI only ever receives medicine names, never real names or personal data.

## UI RULES
- Clean and simple. White or off-white background, one accent colour (calm teal), dark text with high contrast.
- Body text at least 18px. Buttons at least 56px tall and full width.
- At most 3 actions per screen.
- Plain everyday words. No clutter. No tiny icons without labels.
- Support light and dark theme.
- Elder screens are the simplest in the app.

## CODE RULES
- Keep code simple and readable, with short comments. The owner must be able to explain every part to judges.
- Prefer few files over many.
- No paid services or paid features anywhere: free options only.
- Never commit secrets; use `.env`.

## STACK
- FastAPI + SQLAlchemy (SQLite in development, PostgreSQL later).
- Web screens as plain HTML/CSS/JS served by FastAPI.
- Expo (React Native) for the phone shell, tested with Expo Go on Android.

## Layout
- `backend/` - FastAPI app
- `mobile/` - Expo app (added in a later step)
- `docs/` - notes and docs
