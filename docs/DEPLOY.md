# Deploy Saathi (Render + Neon PostgreSQL)

A step-by-step guide to put the backend on the internet for free, so the phone app and a laptop can use a public address instead of your PC.

> **Honest note:** we have **not** deployed Saathi to Render or tested it on a real PostgreSQL server. These steps follow the Render, Neon and SQLAlchemy documentation, but the first deploy may need small fixes. See "What we could not verify" at the end.

You will end up with:

- the **web service** (FastAPI, plus the web screens at `/app`) on **Render**
- the **database** (PostgreSQL) on **Neon**
- the **phone app** pointing at your Render address

## Before you start

1. Put the project on **GitHub** (Render deploys from a Git repository). The real `.env` file is git-ignored, so your secrets do not go up. Check with `git status` that no `.env` is staged.
2. Have your Gemini API key ready if you want the AI (optional: without it the app uses its keyword reader).

## Step 1 - Create the database on Neon

1. Sign up at neon.com and **create a project** (the free plan is enough).
2. Open **Connect** and copy the **connection string**. It looks like this (this one is only an example):
   ```
   postgresql://USER:PASSWORD@ep-example-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require
   ```
   - Neon's default is the **pooled** connection (the host has `-pooler`). That is the right one for a small web service.
   - **Treat this string like a password.** Never put it in git or in a chat.
3. Saathi accepts the string exactly as Neon gives it (`postgresql://...` or `postgres://...`). The code turns it into the driver form by itself and keeps `?sslmode=require`.
4. If the first connection fails with an error about `channel_binding`, remove `&channel_binding=require` from the string and try again.

## Step 2 - Put the demo data into the database

Tables, the extra column and the indexes are created by the server when it starts. To add the demo family and a fresh demo state, run this **on your laptop**, once, pointing at Neon:

```powershell
cd backend
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:DATABASE_URL = "PASTE-THE-NEON-STRING-HERE"
.\.venv\Scripts\python.exe seed.py --reset-demo
Remove-Item Env:DATABASE_URL
```

Run the same command again before a demo to get a clean state (it never touches other families).

## Step 3 - Create the web service on Render

1. Sign up at render.com and click **New > Web Service**. Connect your GitHub repository.
2. Fill in:

   | Field | Value |
   |---|---|
   | Root Directory (under Advanced) | `backend` |
   | Language | Python 3 |
   | Build Command | `pip install -r requirements.txt` |
   | Start Command | `uvicorn app.main:app --host 0.0.0.0 --port $PORT` |
   | Instance type | Free |
   | Health Check Path (under Advanced) | `/health` |

3. Add these **environment variables**:

   | Name | Value |
   |---|---|
   | `ENV` | `production` |
   | `SECRET_KEY` | a long random text. Make one with `python -c "import secrets; print(secrets.token_urlsafe(48))"` |
   | `DATABASE_URL` | the Neon connection string from Step 1 |
   | `GEMINI_API_KEY` | your Gemini key (optional) |
   | `GEMINI_MODEL` | for example the model you use locally (optional) |
   | `ALLOWED_ORIGINS` | leave **empty**. The app and its web screens come from the same server, so same-origin is all that is needed |
   | `PYTHON_VERSION` | a full version such as `3.12.8` |

   Render only accepts a *full* version (MAJOR.MINOR.PATCH) in `PYTHON_VERSION`. The repository also has `backend/.python-version` containing `3.12`. Render's documentation describes that file at the **root of the repository**, so because our service root is `backend` we set `PYTHON_VERSION` as well, to be safe.
4. Click **Create Web Service**. Wait for the build and deploy to finish (a few minutes).
5. If the service stops at start with "Refusing to start ... SECRET_KEY", the `SECRET_KEY` variable is missing or is not a real key. That is the production safety check working.

## Step 4 - Check it

Open these in a browser (replace `saathi` with your service name):

- `https://saathi.onrender.com/health` should show `{"status":"ok","app":"Saathi"}`
- `https://saathi.onrender.com/` should open the login page
- log in as Riya (PIN in the README) and look at the Dashboard

## Step 5 - Point the phone app at it

1. Open the Saathi app (Expo Go). If you are logged in, go to **Profile** and open **Server address**. On the login screen, tap **Server address** instead.
2. Type your public address, for example `https://saathi.onrender.com`, tap **Test connection** (it should say "Connected"), then **Save address**.
3. Log in again.

## Before a demo: wake the free server

A **free** Render service **spins down after 15 minutes without traffic**, and the next request wakes it, which takes **about a minute**. So:

1. About **5 minutes before** the demo, open `https://YOUR-SERVICE.onrender.com/health` in a browser until it answers.
2. Run the reset command from Step 2 for a clean demo state.
3. Open the app on the phone and log in, so the phone sets up its reminders.
4. Keep using it. If you wait more than 15 minutes, wake it again.

(Free external "uptime ping" services can keep it awake, but we have not set one up.)

## Things to remember

- The free Render disk is temporary. That is why the database is on Neon and not a file on Render. Do not use a `sqlite:///` address in production.
- A free Neon database may also go to sleep when idle, so the first request after a quiet time can be slower.
- Never commit `.env`. Put secrets only in the Render dashboard.

## What we could not verify

We could not test any of this without a real server, so please treat it as untested until you have tried it:

- Starting the app on Render itself, including whether Render uses `backend/.python-version` with a root directory (that is why we also set `PYTHON_VERSION`).
- Connecting to a real Neon database. In particular, that `?sslmode=require` (and `channel_binding=require`) work with our driver, psycopg 3, through SQLAlchemy. The SQLAlchemy documentation does not state this explicitly.
- Creating the tables, the `as_needed` column and the indexes on PostgreSQL, and the reset command against PostgreSQL.
- How long a sleeping free Render service and a sleeping free Neon database take to wake in practice.
