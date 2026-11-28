"""P8a: login limit, production settings, database URL and indexes, the demo reset, and the docs."""
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import create_engine, func, inspect, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.orm import Session
from sqlalchemy.schema import CreateTable

from app import assistant, auth, services
from app.auth import LoginLimiter, login_limiter, verify_pin
from app.database import INDEXES, Base, add_missing_columns, create_indexes, make_engine, normalize_database_url
from app.models import AIPlan, DoseLog, Medicine, ScheduleTime, User
from app.settings import DEV_SECRET_KEY, check_secret_key, cors_origins
from seed import reset_demo
# Shared helpers and fixtures (database, client, logged-in family) from the first test file
from test_core import client, db, family, login, make_household  # noqa: F401

BACKEND = Path(__file__).resolve().parent.parent
ROOT = BACKEND.parent
NOW = datetime(2026, 3, 10, 15, 0)  # a fixed "now" for the demo reset: 3 PM


# ---------- Login rate limit ----------

def attempt(client, name, pin):
    return client.post("/auth/token", data={"username": name, "password": pin})


def test_five_wrong_pins_then_429(client, family):
    for _ in range(5):
        assert attempt(client, "Elder", "0000").status_code == 401
    blocked = attempt(client, "Elder", "0000")
    assert blocked.status_code == 429
    assert blocked.json()["detail"] == "Too many tries. Please wait a minute."
    assert blocked.headers["retry-after"] == "60"
    assert attempt(client, "Elder", "1111").status_code == 429       # even the right PIN is blocked for now
    assert attempt(client, "Carer", "2222").status_code == 200       # another user is not affected
    # after the minute is over, login works again
    original = login_limiter.clock
    login_limiter.clock = lambda: original() + 61
    try:
        assert attempt(client, "Elder", "1111").status_code == 200
    finally:
        login_limiter.clock = original


def test_a_good_login_resets_the_count(client, family):
    for _ in range(4):
        assert attempt(client, "Elder", "0000").status_code == 401
    assert attempt(client, "Elder", "1111").status_code == 200       # success: the count starts again
    for _ in range(4):
        assert attempt(client, "Elder", "0000").status_code == 401   # still not blocked
    assert attempt(client, "Elder", "1111").status_code == 200


def test_user_names_count_without_caring_about_capital_letters(client, family):
    for name in ("ELDER", "elder", "Elder", "eLdEr", "ELDER"):
        assert attempt(client, name, "0000").status_code == 401
    assert attempt(client, "elder", "1111").status_code == 429


def test_limiter_counts_per_address_and_per_name_in_a_sliding_minute():
    now = [100.0]
    limiter = LoginLimiter(clock=lambda: now[0])
    for _ in range(5):
        limiter.record_failure("1.1.1.1", "Riya")
    with pytest.raises(auth.HTTPException) as blocked:
        limiter.check("1.1.1.1", "riya")
    assert blocked.value.status_code == 429
    limiter.check("2.2.2.2", "Riya")      # another address
    limiter.check("1.1.1.1", "Dadaji")    # another user name
    now[0] += 59
    with pytest.raises(auth.HTTPException):
        limiter.check("1.1.1.1", "Riya")  # 59 seconds later: still blocked
    now[0] += 2
    limiter.check("1.1.1.1", "Riya")      # the minute is over
    # failures spread over time: only the ones in the last minute count
    for _ in range(4):
        limiter.record_failure("3.3.3.3", "Riya")
        now[0] += 20
    limiter.record_failure("3.3.3.3", "Riya")
    limiter.check("3.3.3.3", "Riya")      # the first failures are older than a minute now


# ---------- Production mode ----------

def run_python(code, **env):
    return subprocess.run([sys.executable, "-c", code], cwd=BACKEND, env={**os.environ, **env},
                          capture_output=True, text=True, timeout=120)


def test_check_secret_key_rules(capsys):
    for bad in (None, "", DEV_SECRET_KEY):
        with pytest.raises(RuntimeError, match="Refusing to start"):
            check_secret_key("production", bad)
    assert check_secret_key("production", "a-real-long-random-key") == "a-real-long-random-key"
    assert check_secret_key("development", None) == DEV_SECRET_KEY       # development: warns and carries on
    assert "WARNING" in capsys.readouterr().out
    assert check_secret_key("development", "my-key") == "my-key"


def test_production_refuses_a_missing_or_default_secret_key():
    for key in ("", DEV_SECRET_KEY):
        result = run_python("import app.main", ENV="production", SECRET_KEY=key)
        assert result.returncode != 0, key
        assert "Refusing to start" in result.stderr and "SECRET_KEY" in result.stderr
    # ENV is not case-sensitive and spaces are ignored
    assert run_python("import app.main", ENV=" Production ", SECRET_KEY="").returncode != 0
    # a real key: it starts
    assert run_python("import app.main", ENV="production", SECRET_KEY="k" * 48).returncode == 0
    # development: it starts, with a warning
    dev = run_python("import app.main", ENV="development", SECRET_KEY="")
    assert dev.returncode == 0 and "WARNING" in dev.stdout


def test_cors_open_in_development_and_limited_in_production():
    assert cors_origins(False, []) == ["*"]
    assert cors_origins(False, ["https://x.example"]) == ["*"]
    assert cors_origins(True, []) == []                                   # same-origin only
    assert cors_origins(True, ["https://x.example"]) == ["https://x.example"]
    code = "from app.settings import IS_PRODUCTION, ALLOWED_ORIGINS; print(IS_PRODUCTION, ALLOWED_ORIGINS)"
    result = run_python(code, ENV="production", SECRET_KEY="k" * 48, ALLOWED_ORIGINS="https://a.example.com, https://b.example.com ,")
    assert result.stdout.strip() == "True ['https://a.example.com', 'https://b.example.com']"
    result = run_python(code, ENV="production", SECRET_KEY="k" * 48, ALLOWED_ORIGINS="")
    assert result.stdout.strip() == "True []"


def test_development_cors_still_allows_every_origin(client):
    r = client.get("/health", headers={"Origin": "http://somewhere.example"})
    assert r.headers.get("access-control-allow-origin") == "*"


def test_production_variables_are_in_the_example_env_file():
    example = (ROOT / ".env.example").read_text(encoding="utf-8")
    for name in ("ENV=", "SECRET_KEY=", "DATABASE_URL=", "ALLOWED_ORIGINS=", "GEMINI_API_KEY=", "GEMINI_MODEL="):
        assert re.search(rf"^{name}", example, re.M), name
    assert re.search(r"^SECRET_KEY=$", example, re.M)           # no real secret in the example


# ---------- Database address, PostgreSQL readiness, indexes ----------

@pytest.mark.parametrize("given, expected", [
    ("postgres://u:p@host.example/db", "postgresql+psycopg://u:p@host.example/db"),
    ("postgresql://u:p@host.example/db", "postgresql+psycopg://u:p@host.example/db"),
    ("postgresql://u:p@ep-x-pooler.neon.tech/neondb?sslmode=require&channel_binding=require",
     "postgresql+psycopg://u:p@ep-x-pooler.neon.tech/neondb?sslmode=require&channel_binding=require"),
    ("postgres://u:p@host.example:5432/db?sslmode=require", "postgresql+psycopg://u:p@host.example:5432/db?sslmode=require"),
    ("  'postgresql://u:p@host/db'  ", "postgresql+psycopg://u:p@host/db"),                   # spaces and quotes
    ("postgresql+psycopg://u:p@host/db", "postgresql+psycopg://u:p@host/db"),                # already converted
    ("postgresql+psycopg2://u:p@host/db", "postgresql+psycopg2://u:p@host/db"),              # names its own driver
    ("sqlite:///./saathi.db", "sqlite:///./saathi.db"),
    ("", "sqlite:///./saathi.db"),
    (None, "sqlite:///./saathi.db"),
])
def test_database_url_conversion(given, expected):
    assert normalize_database_url(given) == expected


def test_a_postgres_engine_uses_psycopg_and_keeps_sslmode():
    pytest.importorskip("psycopg")
    engine = make_engine(normalize_database_url("postgres://u:p@ep-x.neon.tech/db?sslmode=require"))
    assert engine.dialect.name == "postgresql" and engine.url.drivername == "postgresql+psycopg"
    assert engine.url.query == {"sslmode": "require"}
    assert engine.pool._pre_ping is True                      # checks a sleeping database is awake before use
    sqlite = make_engine("sqlite://")
    assert sqlite.dialect.name == "sqlite"


def test_tables_and_migration_are_written_in_portable_sql():
    # Compile the table definitions for PostgreSQL (no server needed): proves the types make sense there
    ddl = {t.name: str(CreateTable(t).compile(dialect=postgresql.dialect())) for t in Base.metadata.sorted_tables}
    assert set(ddl) == {"households", "users", "medicines", "schedule_times", "dose_logs", "ai_plans"}
    assert "as_needed BOOLEAN" in ddl["medicines"] and "id SERIAL NOT NULL" in ddl["medicines"]
    assert "TIMESTAMP WITHOUT TIME ZONE" in ddl["dose_logs"] and "UNIQUE (medicine_id, scheduled_for)" in ddl["dose_logs"]
    # nothing that only SQLite understands anywhere in the app code
    for source in (BACKEND / "app").glob("*.py"):
        text = source.read_text(encoding="utf-8")
        for sqlite_only in ("PRAGMA", "AUTOINCREMENT", "INSERT OR", "func.strftime", "func.julianday", "func.date("):
            assert sqlite_only not in text, f"{source.name}: {sqlite_only}"
    # the migration uses a boolean default that PostgreSQL accepts (it rejects DEFAULT 0 for a boolean)
    assert 'ADD COLUMN as_needed BOOLEAN DEFAULT FALSE"' in (BACKEND / "app/database.py").read_text(encoding="utf-8")


def test_indexes_are_created_and_creating_them_twice_is_fine(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'index.db'}")
    Base.metadata.create_all(engine)
    create_indexes(engine)
    create_indexes(engine)  # the second run must not fail
    found = {table: {i["name"]: i["column_names"] for i in inspect(engine).get_indexes(table)} for table in INDEXES}
    assert found["dose_logs"]["ix_dose_logs_medicine_scheduled"] == ["medicine_id", "scheduled_for"]
    assert found["medicines"]["ix_medicines_household_active"] == ["household_id", "active"]
    assert found["users"]["ix_users_household"] == ["household_id"]
    assert found["schedule_times"]["ix_schedule_times_medicine"] == ["medicine_id"]
    assert found["ai_plans"]["ix_ai_plans_household_status"] == ["household_id", "status"]
    for sql in INDEXES.values():
        assert "IF NOT EXISTS" in sql                           # works on SQLite and PostgreSQL


def test_startup_steps_run_in_order_and_are_repeatable(tmp_path):
    # An old database: no as_needed column and no indexes yet. Both steps can run again and again.
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    Base.metadata.create_all(engine)
    for _ in range(2):
        add_missing_columns(engine)
        create_indexes(engine)
    assert "as_needed" in {c["name"] for c in inspect(engine).get_columns("medicines")}


# ---------- The demo reset ----------

def demo_snapshot(db, household_id):
    """Everything about a household's medicines and doses, without ids (so two runs can be compared)."""
    meds = db.scalars(select(Medicine).where(Medicine.household_id == household_id).order_by(Medicine.name)).all()
    medicines = [(m.name, m.strength, m.purpose, m.stock, m.refill_threshold, m.with_food, m.as_needed,
                  [t.time_of_day for t in m.times]) for m in meds]
    logs = sorted((m.name, d.scheduled_for.isoformat(), d.status, d.acted_at is not None)
                  for m in meds for d in db.scalars(select(DoseLog).where(DoseLog.medicine_id == m.id)))
    return medicines, logs


def household_id(db, name="Sharma family"):
    from app.models import Household
    return db.scalar(select(Household.id).where(Household.name == name))


def test_reset_demo_builds_the_expected_state(db):
    summary = reset_demo(db, now=NOW)
    hid = household_id(db)
    meds = {m.name: m for m in db.scalars(select(Medicine).where(Medicine.household_id == hid))}
    assert set(meds) == {"Amlodipine", "Metformin", "Atorvastatin"}
    a, m, t = meds["Amlodipine"], meds["Metformin"], meds["Atorvastatin"]
    assert (a.strength, a.purpose, a.stock, [x.time_of_day for x in a.times]) == ("5 mg", "Blood pressure", 25, ["08:00"])
    assert (m.strength, m.purpose, m.stock, m.refill_threshold, m.with_food, [x.time_of_day for x in m.times]) == \
        ("500 mg", "Diabetes", 6, 8, True, ["08:00", "20:00"])
    assert (t.strength, t.purpose, t.stock, [x.time_of_day for x in t.times]) == ("10 mg", "Cholesterol", 30, ["21:00"])
    assert not any(x.as_needed for x in meds.values())

    today = NOW.date()
    logs = db.scalars(select(DoseLog).join(Medicine).where(Medicine.household_id == hid)).all()
    past_week = [d for d in logs if d.scheduled_for.date() < today]
    assert len(past_week) == 28                                    # 4 doses a day for 7 days
    count = lambda status: sum(1 for d in past_week if d.status == status)
    assert (count("taken"), count("missed"), count("skipped")) == (24, 3, 1)
    missed_days = sorted((today - d.scheduled_for.date()).days for d in past_week if d.status == "missed")
    assert missed_days == [2, 4, 6]                                # three DIFFERENT days
    assert {d.medicine.name for d in past_week if d.status == "missed"} == {"Amlodipine"}
    skipped = next(d for d in past_week if d.status == "skipped")
    assert skipped.medicine.name == "Metformin" and skipped.scheduled_for.hour == 20
    assert all(d.acted_at is not None for d in past_week if d.status in ("taken", "skipped"))
    assert all(d.acted_at is None for d in past_week if d.status == "missed")
    assert {d.scheduled_for.date() for d in past_week} == {today - timedelta(days=n) for n in range(1, 8)}

    # Today at 3 PM: both 8:00 doses are past. One is missed, the other taken. Evening doses do not exist yet.
    todays = {(d.medicine.name, d.scheduled_for.strftime("%H:%M")): d.status for d in logs if d.scheduled_for.date() == today}
    assert todays == {("Amlodipine", "08:00"): "taken", ("Metformin", "08:00"): "missed"}
    assert summary["today_missed"] == "Metformin 08:00" and summary["today_taken"] == 1
    assert summary["history_doses"] == 28 and summary["demo_vitamin_at"] is None


def test_reset_demo_at_other_times_of_the_day(db):
    early = reset_demo(db, now=datetime(2026, 3, 10, 6, 0))        # before any dose time
    assert early["today_missed"] is None and early["today_taken"] == 0
    assert db.scalar(select(func.count(DoseLog.id)).where(DoseLog.scheduled_for >= datetime(2026, 3, 10))) == 0
    late = reset_demo(db, now=datetime(2026, 3, 10, 21, 30))       # every dose time has passed
    assert late["today_missed"] == "Atorvastatin 21:00" and late["today_taken"] == 3
    today_logs = db.scalars(select(DoseLog).where(DoseLog.scheduled_for >= datetime(2026, 3, 10))).all()
    assert sorted(d.status for d in today_logs) == ["missed", "taken", "taken", "taken"]


def test_reset_demo_is_repeatable_and_keeps_the_users(db):
    reset_demo(db, now=NOW)
    hid = household_id(db)
    users_before = {u.name: u.id for u in db.scalars(select(User).where(User.household_id == hid))}
    first = demo_snapshot(db, hid)
    reset_demo(db, now=NOW)
    reset_demo(db, now=NOW)
    assert demo_snapshot(db, hid) == first                         # the same result every time
    assert {u.name: u.id for u in db.scalars(select(User).where(User.household_id == hid))} == users_before
    assert set(users_before) == {"Dadaji", "Riya"}
    assert db.scalar(select(func.count(Medicine.id))) == 3         # old medicines were removed, not piled up
    dadaji = db.scalar(select(User).where(User.name == "Dadaji"))
    riya = db.scalar(select(User).where(User.name == "Riya"))
    assert (dadaji.role, riya.role) == ("elder", "caregiver")
    assert verify_pin("1111", dadaji.pin_hash) and verify_pin("2222", riya.pin_hash)


def test_reset_demo_wipes_the_demo_household_but_never_another(db):
    reset_demo(db, now=NOW)
    sharma = household_id(db)
    # something left over in the demo household...
    stray = Medicine(household_id=sharma, name="Leftover", stock=1, times=[ScheduleTime(time_of_day="09:00")])
    riya = db.scalar(select(User).where(User.name == "Riya"))
    db.add(stray)
    db.add(AIPlan(household_id=sharma, created_by=riya.id, goal_text="old", status="pending", plan_json="{}", created_at=NOW))
    # ...and a second family with its own data
    other = make_household(db, "Other family", "Other Elder", "Other Carer")
    mine = Medicine(household_id=other.id, name="Mine", stock=7, times=[ScheduleTime(time_of_day="10:00")])
    other_user = db.scalar(select(User).where(User.household_id == other.id, User.role == "caregiver"))
    db.add(mine)
    db.flush()
    db.add(DoseLog(medicine_id=mine.id, scheduled_for=datetime(2026, 3, 9, 10, 0), status="missed"))
    db.add(AIPlan(household_id=other.id, created_by=other_user.id, goal_text="keep me", status="pending", plan_json="{}", created_at=NOW))
    db.commit()
    before = (demo_snapshot(db, other.id), db.scalar(select(func.count(AIPlan.id)).where(AIPlan.household_id == other.id)),
              [u.id for u in db.scalars(select(User).where(User.household_id == other.id))], mine.id)

    reset_demo(db, now=NOW)
    reset_demo(db, now=NOW)

    assert db.scalar(select(Medicine).where(Medicine.name == "Leftover")) is None
    assert db.scalar(select(func.count(AIPlan.id)).where(AIPlan.household_id == sharma)) == 0
    after = (demo_snapshot(db, other.id), db.scalar(select(func.count(AIPlan.id)).where(AIPlan.household_id == other.id)),
            [u.id for u in db.scalars(select(User).where(User.household_id == other.id))], mine.id)
    assert after == before                                          # the other family is exactly as it was
    assert db.get(Medicine, mine.id).name == "Mine"


def test_reset_demo_creates_the_household_if_it_is_missing(db):
    assert household_id(db) is None
    reset_demo(db, now=NOW)
    names = sorted(u.name for u in db.scalars(select(User)))
    assert names == ["Dadaji", "Riya"]


def test_demo_live_adds_a_medicine_due_in_three_minutes(db):
    live = reset_demo(db, now=datetime(2026, 3, 10, 15, 0, 20), live=True)
    assert live["demo_vitamin_at"] == "15:04"                       # at least 3 minutes away (rounded up)
    vitamin = db.scalar(select(Medicine).where(Medicine.name == "Demo Vitamin"))
    assert [t.time_of_day for t in vitamin.times] == ["15:04"] and vitamin.stock == 30
    assert reset_demo(db, now=datetime(2026, 3, 10, 15, 0, 0), live=True)["demo_vitamin_at"] == "15:03"
    assert db.scalar(select(func.count(Medicine.id)).where(Medicine.name == "Demo Vitamin")) == 1   # not piled up
    plain = reset_demo(db, now=NOW)                                 # a normal reset removes it again
    assert plain["demo_vitamin_at"] is None
    assert db.scalar(select(Medicine).where(Medicine.name == "Demo Vitamin")) is None


def test_alerts_after_a_reset_show_missed_refill_and_often_missed(db, client):
    reset_demo(db, now=NOW)
    alerts = services.get_alerts(db, household_id(db), now=NOW)
    assert [(a["type"], a["title"]) for a in alerts] == [
        ("missed", "Missed: Metformin 8:00 AM"),
        ("repeat", "Often missed: Amlodipine"),
        ("refill", "Refill soon: Metformin"),
    ]
    assert alerts[1]["detail"] == "Missed 3 times in the last 7 days."
    assert alerts[2]["detail"] == "About 3 days left (6 tablets)"
    # and through the real route, as Riya (whatever the clock says, these two are always there)
    reset_demo(db)
    headers = login(client, "Riya", "2222")
    types = {a["type"] for a in client.get("/alerts", headers=headers).json()}
    assert {"repeat", "refill"} <= types
    if services.now_ist().hour >= 9:                                # an 8:00 dose is old enough to be missed
        assert "missed" in types


def test_the_reset_command_line(tmp_path):
    env = {**os.environ, "DATABASE_URL": f"sqlite:///{(tmp_path / 'cli.db').as_posix()}"}
    outputs = []
    for _ in range(2):
        result = subprocess.run([sys.executable, "seed.py", "--reset-demo"], cwd=BACKEND, env=env,
                                capture_output=True, text=True, timeout=120)
        assert result.returncode == 0, result.stderr
        outputs.append(result.stdout)
    for out in outputs:
        assert "DEMO DATA reset" in out and "Amlodipine, Metformin, Atorvastatin" in out
        assert "Dadaji / PIN 1111" in out and "other households were not touched" in out
    engine = create_engine(env["DATABASE_URL"])
    with Session(engine) as session:
        assert session.scalar(select(func.count(Medicine.id))) == 3
        assert session.scalar(select(func.count(User.id))) == 2
    live = subprocess.run([sys.executable, "seed.py", "--demo-live"], cwd=BACKEND, env=env, capture_output=True, text=True, timeout=120)
    assert live.returncode == 0 and "Demo Vitamin is due at" in live.stdout


# ---------- Files that Render needs ----------

def test_render_files():
    assert (BACKEND / ".python-version").read_text(encoding="ascii").strip() == "3.12"
    requirements = (BACKEND / "requirements.txt").read_text(encoding="utf-8").split()
    assert "psycopg[binary]" in requirements and "uvicorn[standard]" in requirements


# ---------- The documents ----------

DOCS = [ROOT / "README.md", ROOT / "docs/ARCHITECTURE.md", ROOT / "docs/SCALING_SECURITY.md",
        ROOT / "docs/DEPLOY.md", ROOT / "docs/AI_DESIGN.md"]


def test_all_documents_exist_and_their_links_work():
    for doc in DOCS:
        text = doc.read_text(encoding="utf-8")
        assert len(text) > 500, doc.name
        for target in re.findall(r"\]\((?!https?:|#|mailto:)([^)#\s]+)", text):
            assert (doc.parent / target).exists(), f"{doc.name} links to a missing file: {target}"
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    for link in ("docs/ARCHITECTURE.md", "docs/SCALING_SECURITY.md", "docs/DEPLOY.md", "docs/AI_DESIGN.md"):
        assert link in readme


def test_readme_has_the_checklist_and_is_honest():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "{TEAM_NAME}" in readme and "{MEMBERS}" in readme
    for item in ("Hybrid app", "Native: profile", "Native: theme", "Native: biometric", "Native: offline cache",
                 "Native: push notifications", "Web layer", "Agentic AI", "Demo flows", "Voice input", "Backend and database"):
        assert item in readme, item
    assert "Local notifications" in readme and "Server-sent push is NOT built" in readme and "development build" in readme
    assert "microphone on their keyboard" in readme and "Read aloud" in readme
    assert "have not run it against a real PostgreSQL server" in readme
    for command in ("seed.py --reset-demo", "seed.py --demo-live", "npx expo start", "uvicorn app.main:app"):
        assert command in readme, command
    assert "Dadaji" in readme and "1111" in readme and "Riya" in readme and "2222" in readme


def test_architecture_diagrams_match_the_real_database():
    text = (ROOT / "docs/ARCHITECTURE.md").read_text(encoding="utf-8")
    blocks = re.findall(r"```mermaid\n(.*?)```", text, re.S)
    assert len(blocks) == 2
    flow, er = blocks
    assert flow.startswith("flowchart") and er.startswith("erDiagram")
    for part in ("FastAPI", "WebView", "Gemini", "Local notifications", "Offline cache and sync queue", "Laptop browser", "Database"):
        assert part in flow, part
    # every table and every column of the real database is in the ER diagram (including as_needed and AIPlan)
    for table in Base.metadata.sorted_tables:
        body = re.search(rf"\n    {table.name} \{{(.*?)\n    \}}", er, re.S)
        assert body, f"table {table.name} is missing from the ER diagram"
        for column in table.columns:
            assert re.search(rf"\b{column.name}\b", body.group(1)), f"{table.name}.{column.name} is missing"
    assert "as_needed" in er and "ai_plans" in er
    assert "How a request flows" in text


def test_scaling_and_security_claims_match_the_code():
    doc = (ROOT / "docs/SCALING_SECURITY.md").read_text(encoding="utf-8")
    code = (BACKEND / "app/auth.py").read_text(encoding="utf-8")
    assert "200_000" in code and "200,000" in doc                              # PBKDF2 rounds
    assert auth.TOKEN_HOURS == 12 and "12 hours" in doc                        # token expiry
    assert LoginLimiter.MAX_FAILURES == 5 and LoginLimiter.WINDOW_SECONDS == 60 and "5 wrong PINs within 60 seconds" in doc
    assert assistant.RATE_LIMIT == 10 and assistant.CACHE_SECONDS == 600 and "10 plans a minute" in doc and "10 minutes" in doc
    for statement in ("Next steps", "Server push notifications", "licensed drug database", "audit log", "background job",
                      "innerHTML", "Content Security Policy", "PBKDF2", "household", "fingerprint", "textContent", ".env"):
        assert statement in doc, statement
    assert "innerHTML" not in "".join(p.read_text(encoding="utf-8") for p in (BACKEND / "web/js").glob("*.js"))


def test_deploy_guide_has_the_exact_settings():
    doc = (ROOT / "docs/DEPLOY.md").read_text(encoding="utf-8")
    for text in ("pip install -r requirements.txt", "uvicorn app.main:app --host 0.0.0.0 --port $PORT", "`backend`",
                 "ENV", "SECRET_KEY", "DATABASE_URL", "ALLOWED_ORIGINS", "GEMINI_API_KEY", "PYTHON_VERSION",
                 "Neon", "Render", "Server address", "15 minutes", "seed.py --reset-demo", "What we could not verify"):
        assert text in doc, text
    assert "Refusing to start" in doc


def test_server_startup_makes_tables_adds_columns_and_indexes_and_can_repeat(tmp_path):
    # Start the real app (its lifespan) twice on a fresh database file, like a restart on a new server
    db_file = tmp_path / "startup.db"
    env = {"DATABASE_URL": f"sqlite:///{db_file.as_posix()}", "ENV": "development"}
    code = ("from fastapi.testclient import TestClient\n"
            "from app.main import app\n"
            "with TestClient(app) as c:\n"
            "    print(c.get('/health').json()['status'])\n")
    for _ in range(2):
        result = run_python(code, **env)
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip().endswith("ok")
    engine = create_engine(env["DATABASE_URL"])
    assert "as_needed" in {c["name"] for c in inspect(engine).get_columns("medicines")}
    names = {i["name"] for table in INDEXES for i in inspect(engine).get_indexes(table)}
    assert {"ix_dose_logs_medicine_scheduled", "ix_medicines_household_active", "ix_users_household",
            "ix_schedule_times_medicine", "ix_ai_plans_household_status"} <= names
