# Saathi - Medicine Companion for Elderly

**Saathi** ("companion" in Hindi) helps an elderly person take the right medicines at the right time, and lets a family member (the caregiver) keep an eye on it from afar. The elder sees one very simple screen: *what to take now*, with big **Taken** and **Skip** buttons. The caregiver can add medicines, see how the week is going, and gets alerts when a dose is missed or tablets run low. A small AI assistant can turn "I take telmisartan and amlodipine for BP, metformin for sugar, and ibuprofen when my knee hurts" into a **draft** plan. The AI only reads and summarises. A fixed rules table (plain code, not AI) flags anything to ask a doctor or pharmacist about, and **nothing is saved until a human taps Approve**. Saathi never gives medical advice.

> Status: hackathon project. It is a working demo, not a medical device.

## Team

- **Team name:** {TEAM_NAME}
- **Members:** {MEMBERS}

## Requirements checklist

An honest list of what we built, and where to find it. Where something is smaller than the name suggests, we say so.

| Requirement | What we built | Where |
|---|---|---|
| **Hybrid app** (native shell + web layer) | An Expo (React Native) app. Login, Profile, the lock screen and the offline screens are native. The other tabs show our web pages inside a WebView. | `mobile/`, `backend/web/` |
| **Native: profile** | A native Profile screen: name and role, theme, server address, fingerprint lock, dose reminders, test reminder, log out. | `mobile/src/screens/ProfileScreen.js` |
| **Native: theme** | Light, Dark or Auto. The native screens and the web screens use the same colours, and the choice is passed into the web pages. | `mobile/src/theme.js`, `backend/web/css/app.css` |
| **Native: biometric** | A **fingerprint lock for the caregiver** (expo-local-authentication). It locks when the app opens and when it returns after 30 seconds away. If the fingerprint fails or is not set up, the caregiver types their PIN, which the server checks. Signing in is still done with name + PIN; the fingerprint is a lock, not a replacement for the login. | `mobile/src/screens/LockScreen.js` |
| **Native: offline cache** | The phone keeps a saved copy of today's doses and the medicines. With no connection, an offline Today screen still shows the schedule and lets you press Taken or Skip. Those actions wait in a queue and are sent in order when the server is reachable again. A heartbeat decides online or offline. | `mobile/src/sync.js`, `mobile/src/connectivity.js`, `mobile/src/screens/OfflineTodayScreen.js` |
| **Native: push notifications** | **Local notifications** scheduled on the phone: a reminder at every dose time, a follow-up 15 minutes later, and caregiver alerts (missed dose, refill) while the app is open. They work with no internet. **Server-sent push is NOT built.** It would need a development build (Expo Go on Android no longer supports remote push) and a push service. | `mobile/src/notifications.js`, `mobile/src/alerts.js` |
| **Web layer** | Plain HTML, CSS and JavaScript (no frameworks, no external files) served by the same FastAPI server at `/app`. The same pages also work in a laptop browser, which is how the caregiver dashboard is shown. | `backend/web/` |
| **Agentic AI with "why" and approval** | The assistant runs visible steps (read the words, match medicines, run the safety rules, suggest times, write a summary) and shows who did each one (AI, rules table, or the app). Each flag has a short reason ("why") and a question for the doctor. The caregiver must tick "I will ask my doctor or pharmacist" and tap **Approve** before anything is saved. If the AI is down, a simple keyword reader takes over. | `backend/app/assistant.py`, `backend/app/safety_rules.py`, `backend/app/llm.py`, [AI design](docs/AI_DESIGN.md) |
| **Demo flows** | Two demo accounts, and a one-line command that resets the demo to a fresh state relative to the current time (with a missed dose, a refill alert and an "often missed" alert ready). A `--demo-live` option adds a medicine due in 3 minutes to show a live reminder. | `backend/seed.py`, [how to run](#how-to-run) |
| **Voice input** | There is no speech recognition of our own. The Ask Saathi box tells the user to use **the microphone on their keyboard** (Android's own dictation). For voice **output**, a **Read aloud** button reads today's doses, and the plan's "ask your doctor" items, out loud. | `backend/web/js/assistant.js`, `mobile/src/speech.js` |
| **Backend and database** | FastAPI + SQLAlchemy. SQLite in development. The code is written so PostgreSQL works too (URL conversion, indexes, portable SQL), but **we have not run it against a real PostgreSQL server yet**. | `backend/app/`, [deploy guide](docs/DEPLOY.md) |
| **Also** | Roles (elder, caregiver) on every route, household isolation, login rate limit, caregiver alerts, "only when needed" medicines, refill button. | [scaling and security](docs/SCALING_SECURITY.md) |

## How to run

You need **Python 3.12 or newer** and **Node 18 or newer**. The commands below are for Windows PowerShell.

### 1. The backend (the server)

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item ..\.env.example ..\.env          # then open .env and set SECRET_KEY (and GEMINI_API_KEY if you have one)
.\.venv\Scripts\python.exe seed.py         # adds the demo family
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Open <http://127.0.0.1:8000>. The API documentation is at <http://127.0.0.1:8000/docs>.
Run the tests with `.\.venv\Scripts\python.exe -m pytest`.

### 2. Reset the demo (do this before every demo)

```powershell
cd backend
.\.venv\Scripts\python.exe seed.py --reset-demo
```

It wipes the demo family's medicines, dose logs and plans (other families are never touched) and rebuilds a fresh state around the current time: three medicines, a week of history, and a dashboard that already shows a "Missed", an "Often missed" and a "Refill soon" alert.

To also add a medicine that is due in 3 minutes, so you can show a live reminder:

```powershell
.\.venv\Scripts\python.exe seed.py --demo-live
```

Then open the app so the phone sets its reminder. (The "Missed" alert needs at least one dose time to have passed today, so run it after 8:00 AM India time.)

### 3. The phone app

```powershell
cd mobile
npm install
npx expo start
```

Install **Expo Go** on an Android phone (same Wi-Fi as the PC) and scan the QR code. On the login screen tap **Server address** and type `http://<your PC's Wi-Fi address>:8000`, then **Test connection**. (Find the address with `ipconfig`.)

## Demo accounts

| Name | PIN | Role | What they see |
|---|---|---|---|
| Dadaji | 1111 | Elder | Today, Medicines, Ask Saathi, Profile |
| Riya | 2222 | Caregiver | Home (dashboard), Today, Medicines, Ask Saathi, Profile |

These are demo logins only. They belong to the "Sharma family", which `seed.py` fills with demo data.

## Sign up (a new family)

A new family can make its own account. On the login screen tap **New family? Create account**, then type a family name, your name and a **4-digit PIN** (twice), and tap **Create account**. You are logged in at once.

- The sign-up makes a **new, empty family** and one **caregiver** (you). It never contains the demo data, and it cannot see the Sharma family's data. Start with **Add a medicine** or **Ask Saathi**.
- Login finds you by **name alone**, so a name can only be used once (capital letters do not matter). If it is taken, the app says "That name is taken. Try another."
- Behind the button is `POST /auth/register` with `{family_name, name, pin}`. It answers like login (a token). It allows 5 tries a minute from one address.
- Not built yet: adding an elder's own login to a family. For now an elder login exists only for the demo family.

## Tech stack

- **Phone app:** Expo (React Native), Expo Go on Android, React Navigation, WebView, expo-secure-store, expo-local-authentication, expo-notifications, expo-speech, NetInfo.
- **Web screens:** plain HTML, CSS and JavaScript, no frameworks, no CDN.
- **Backend:** Python, FastAPI, SQLAlchemy, PyJWT, httpx.
- **Database:** SQLite for development, PostgreSQL for production (Neon).
- **AI:** Google Gemini over plain REST, free tier. Used only to read the user's words and write a short summary.

## More documentation

- [Architecture diagrams](docs/ARCHITECTURE.md) (the system and the database)
- [AI design](docs/AI_DESIGN.md) (why the rules, not the AI, decide what is flagged)
- [Performance, scalability and security](docs/SCALING_SECURITY.md)
- [Deploy on Render with Neon PostgreSQL](docs/DEPLOY.md)

## Honest limits

- The safety rules cover a small list of common medicines. It is **not a medical device**. A real product would license a drug database and have a pharmacist review every rule.
- Reminders are local notifications. If the phone is switched off or the app's notifications are blocked, they do not appear.
- Caregiver alerts on the phone are shown while the app is open (it checks every 30 seconds). Missed doses are noticed when someone asks the server (lazily), not by a background job.
- PostgreSQL support is written but not tested against a real PostgreSQL server.
