# Saathi - Performance, Scalability and Security

This page lists only what is **really in the code today**, with where to look. The last section is honest about what is not done.

## Performance and scalability

| What | How it works | Where |
|---|---|---|
| **A stateless API** | Login tokens (JWT) carry the user, so any copy of the server can answer any request. All data is in the database. This means several copies of the server can run behind a load balancer. One honest exception: the login limit and the AI rate limit and cache are small counters kept in each copy's memory (see "Next steps"). | `backend/app/auth.py`, `backend/app/main.py` |
| **PostgreSQL with indexes** | SQLite is used in development. In production the database is PostgreSQL (Neon). Indexes are created at start (`CREATE INDEX IF NOT EXISTS`, safe to repeat) for the questions we ask most: doses of a medicine by time, medicines of a household, users of a household, times of a medicine, plans of a household by status. The database connection is checked before use (`pool_pre_ping`), because a free database may have gone to sleep. *(Written for PostgreSQL; not yet run against a real PostgreSQL server.)* | `backend/app/database.py` |
| **Reminders run on the phone** | The server does not send reminders. The phone schedules its own local notifications for the next two days, so reminders cost the server nothing and work with no internet. | `mobile/src/notifications.js`, `mobile/src/sync.js` |
| **Offline-first** | The phone keeps a saved copy of today's schedule and the medicines. Taken and Skip pressed offline wait in a queue and are sent in order when the server is reachable (a 404 or 409 is dropped, a network error or 401 keeps the queue). A light heartbeat (one `/health` call every 10 seconds) decides online or offline. | `mobile/src/sync.js`, `mobile/src/connectivity.js` |
| **AI calls are limited and cached** | Each household can ask for 10 plans a minute. The same words from the same household within 10 minutes reuse the last plan instead of calling the AI again. The AI call has a 15 second limit and one retry, and then a simple keyword reader takes over, so the app still works. | `backend/app/assistant.py`, `backend/app/llm.py` |
| **Small web screens** | Plain HTML, CSS and JavaScript, about 70 KB in total, no frameworks and no external files, so pages load fast on a slow phone connection. | `backend/web/` |

## Security

| What | How it works | Where |
|---|---|---|
| **PINs are never stored** | Only a salted hash is stored: PBKDF2-HMAC-SHA256 with 200,000 rounds and a random salt for each PIN. | `backend/app/auth.py` |
| **Tokens expire** | A login token (JWT, HS256) lasts 12 hours. The signing key is `SECRET_KEY` from `.env`. With `ENV=production` the server **refuses to start** if the key is missing or is the development default. | `backend/app/auth.py`, `backend/app/settings.py` |
| **Login rate limit** | After 5 wrong PINs within 60 seconds for the same user name from the same address, login answers 429 "Too many tries. Please wait a minute." A correct login clears the count. | `backend/app/auth.py` |
| **Sign-up limit and checks** | `POST /auth/register` allows 5 tries a minute from one address (every try counts). The name must be unique, ignoring capital letters, and the PIN exactly 4 digits. A new family always starts empty, and the new user is always a caregiver. | `backend/app/main.py`, `backend/app/auth.py` |
| **Role checks on every route** | Every data route needs a valid token. Routes that change medicines, approve plans, show alerts or statistics are caregiver-only. (Open without a token: `/health`, `/auth/token`, `/auth/register`, the static web files, and the API documentation page.) | `backend/app/main.py` |
| **Household isolation** | Every query is limited to the caller's household. Another family's medicine, dose or plan answers "not found". There are tests for this. | `backend/app/main.py`, `backend/app/services.py`, tests |
| **Token on the phone** | The login token is kept in the phone's secure storage (expo-secure-store). The web page inside the app also gets a copy in its own storage while the app is running, so that the web screens can call the API. | `mobile/src/storage.js`, `mobile/src/screens/WebScreen.js` |
| **Caregiver fingerprint lock** | The caregiver's app locks when it opens and after 30 seconds in the background, and nothing is drawn until the fingerprint (or the PIN) is accepted. Elders are never locked. | `mobile/src/screens/LockScreen.js` |
| **No script injection** | Web pages build every element with `textContent`; the code never uses `innerHTML`, and a test checks this. Pages are served with a Content Security Policy (`default-src 'self'`), so they can only load files from our own server. | `backend/web/js/common.js`, `backend/app/main.py` |
| **CORS** | In development everything is allowed so the phone and laptop work. With `ENV=production` only the origins in `ALLOWED_ORIGINS` are allowed; empty means same-origin only. | `backend/app/settings.py` |
| **The AI sees very little** | Only the text the user typed (at most 500 characters). Family member names, phone numbers and email addresses are removed first. The AI never receives the medicine list from the database or any user id. The AI cannot decide what is safe: the rules table does. | `backend/app/llm.py`, `backend/app/assistant.py`, [AI design](AI_DESIGN.md) |
| **Nothing is saved without a human** | The AI only drafts. A caregiver must tap Approve (and tick the doctor question box if anything was flagged) before any medicine is created. | `backend/app/assistant.py` |
| **Secrets** | Keys and the database address live in `.env`, which is git-ignored. `.env.example` shows the names only. | `.gitignore`, `.env.example` |

## Next steps (not built yet)

- **Server push notifications**, so alerts reach the caregiver's phone when the app is closed. This needs a development build and a push service. Today, alerts are shown while the app is open.
- **A background job for missed doses.** Missed doses are noticed lazily, when someone asks the server. A job that runs every minute would be more reliable.
- **A licensed drug database, reviewed by a pharmacist.** Our rules cover a small list of common medicines and are not a medical device.
- **HTTPS everywhere and tighter transport rules.** The hosted server (Render) gives HTTPS. During local testing the phone talks to the PC over plain HTTP on the home network.
- **An audit log** of who approved or changed what.
- **Shared rate limits.** The login and AI limits are kept in each server copy's memory. With several copies they should move to a shared store such as Redis.
- **A stronger login.** A 4-digit PIN is a small space to guess. The rate limit helps, but a longer PIN, token refresh and the ability to revoke a token would be better.
- **Database migrations with a proper tool.** We add new columns with a small startup step; a tool such as Alembic would be safer for a larger team.
- **Testing on real PostgreSQL** and a load test.
