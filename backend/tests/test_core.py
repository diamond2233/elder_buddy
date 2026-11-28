import os
import sys
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker

# Let the tests import the "app" package and seed.py from the backend folder
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import services  # noqa: E402
from app.auth import hash_pin, login_limiter, register_limiter, verify_pin  # noqa: E402
from app.database import Base, get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models import DoseLog, Household, Medicine, ScheduleTime, User  # noqa: E402
from seed import seed  # noqa: E402


# ---------- Helpers ----------

@pytest.fixture()
def db(tmp_path):
    """A fresh empty database for every test."""
    login_limiter.clear()  # wrong-PIN tests must not affect each other
    register_limiter.clear()
    engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)

    def override_get_db():
        with Session() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    with Session() as session:
        yield session
    app.dependency_overrides.clear()


@pytest.fixture()
def client(db):
    return TestClient(app)  # no "with": we create the tables ourselves


def make_household(db, name, elder, caregiver):
    """A household with one elder (PIN 1111) and one caregiver (PIN 2222)."""
    house = Household(name=name)
    db.add(house)
    db.flush()
    db.add_all([
        User(household_id=house.id, name=elder, role="elder", pin_hash=hash_pin("1111")),
        User(household_id=house.id, name=caregiver, role="caregiver", pin_hash=hash_pin("2222")),
    ])
    db.commit()
    return house


def login(client, name, pin):
    """Log in and return the Authorization header."""
    r = client.post("/auth/token", data={"username": name, "password": pin})
    assert r.status_code == 200, r.text
    return {"Authorization": "Bearer " + r.json()["access_token"]}


@pytest.fixture()
def family(db, client):
    """Household with logged-in elder and caregiver headers."""
    house = make_household(db, "Test family", "Elder", "Carer")
    return {
        "id": house.id,
        "elder": login(client, "Elder", "1111"),
        "carer": login(client, "Carer", "2222"),
    }


# "23:59" is never more than 30 minutes ago during today, so these doses stay pending
LATE = "23:59"


def add_medicine(client, headers, **extra):
    body = {"name": "Testol", "strength": "10 mg", "purpose": "Testing", "stock": 10,
            "times": [LATE]}
    body.update(extra)
    r = client.post("/medicines", json=body, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


# ---------- Login ----------

def test_pin_is_hashed_with_salt():
    first, second = hash_pin("1234"), hash_pin("1234")
    assert "1234" not in first
    assert first != second  # different random salt each time
    assert verify_pin("1234", first)
    assert not verify_pin("9999", first)


def test_login_and_me(client, family):
    me = client.get("/me", headers=family["elder"]).json()
    assert (me["name"], me["role"], me["household"]) == ("Elder", "elder", "Test family")
    bad = client.post("/auth/token", data={"username": "Elder", "password": "0000"})
    assert bad.status_code == 401


def test_routes_need_login(client):
    assert client.get("/me").status_code == 401
    assert client.get("/today", headers={"Authorization": "Bearer nonsense"}).status_code == 401


# ---------- Medicines ----------

def test_only_caregiver_can_change_medicines(client, family):
    body = {"name": "Nope", "times": ["08:00"]}
    assert client.post("/medicines", json=body, headers=family["elder"]).status_code == 403
    med = add_medicine(client, family["carer"])
    assert client.patch(f"/medicines/{med['id']}", json={"stock": 1}, headers=family["elder"]).status_code == 403
    assert client.delete(f"/medicines/{med['id']}", headers=family["elder"]).status_code == 403
    # But the elder can read
    assert len(client.get("/medicines", headers=family["elder"]).json()) == 1


def test_list_search_and_low_stock(client, family):
    add_medicine(client, family["carer"], name="Amlodipine", purpose="Blood pressure", stock=20)
    add_medicine(client, family["carer"], name="Metformin", purpose="Diabetes", stock=6, refill_threshold=8)
    everything = client.get("/medicines", headers=family["carer"]).json()
    low = {m["name"]: m["low_stock"] for m in everything}
    assert low == {"Amlodipine": False, "Metformin": True}
    # Search finds by name or by purpose
    by_name = client.get("/medicines?q=amlo", headers=family["carer"]).json()
    by_purpose = client.get("/medicines?q=diabet", headers=family["carer"]).json()
    assert [m["name"] for m in by_name] == ["Amlodipine"]
    assert [m["name"] for m in by_purpose] == ["Metformin"]


def test_bad_time_is_rejected_and_times_are_cleaned(client, family):
    r = client.post("/medicines", json={"name": "X", "times": ["25:99"]}, headers=family["carer"])
    assert r.status_code == 422
    med = add_medicine(client, family["carer"], times=["20:00", "8:00", "08:00"])
    assert med["times"] == ["08:00", "20:00"]


def test_edit_and_soft_delete(client, family):
    med = add_medicine(client, family["carer"])
    r = client.patch(f"/medicines/{med['id']}", json={"stock": 3, "times": ["09:00"]}, headers=family["carer"])
    assert r.json()["stock"] == 3 and r.json()["times"] == ["09:00"]
    assert client.delete(f"/medicines/{med['id']}", headers=family["carer"]).status_code == 200
    assert client.get("/medicines", headers=family["carer"]).json() == []
    assert client.patch(f"/medicines/{med['id']}", json={"stock": 1}, headers=family["carer"]).status_code == 404


def test_other_household_is_invisible(db, client, family):
    med = add_medicine(client, family["carer"])
    make_household(db, "Other family", "Other Elder", "Other Carer")
    other = login(client, "Other Carer", "2222")
    assert client.get("/medicines", headers=other).json() == []
    assert client.patch(f"/medicines/{med['id']}", json={"stock": 1}, headers=other).status_code == 404
    assert client.delete(f"/medicines/{med['id']}", headers=other).status_code == 404


# ---------- Doses ----------

def test_today_creates_each_dose_once(client, family):
    add_medicine(client, family["carer"], times=["08:00", LATE])
    first = client.get("/today", headers=family["elder"]).json()
    second = client.get("/today", headers=family["elder"]).json()
    assert len(first) == 2 and len(second) == 2  # no duplicates on the second call
    assert [d["time"] for d in first] == ["08:00", LATE]  # sorted by time
    assert set(first[0]) == {"id", "medicine_name", "strength", "time", "with_food", "status"}


def test_taken_reduces_stock_and_never_goes_below_zero(client, family):
    add_medicine(client, family["carer"], stock=3, pills_per_dose=2, refill_threshold=1)
    dose = client.get("/today", headers=family["elder"]).json()[0]

    r = client.post(f"/doses/{dose['id']}/taken", headers=family["elder"])
    assert r.status_code == 200 and r.json()["status"] == "taken"
    assert client.get("/medicines", headers=family["elder"]).json()[0]["stock"] == 1
    # Taking the same dose twice is not allowed
    assert client.post(f"/doses/{dose['id']}/taken", headers=family["elder"]).status_code == 409


def test_stock_stops_at_zero(db, client, family):
    add_medicine(client, family["carer"], stock=1, pills_per_dose=2, times=["08:00", LATE])
    first, second = client.get("/today", headers=family["elder"]).json()
    client.post(f"/doses/{first['id']}/taken", headers=family["elder"])
    client.post(f"/doses/{second['id']}/taken", headers=family["elder"])
    assert client.get("/medicines", headers=family["elder"]).json()[0]["stock"] == 0


def test_skip_keeps_stock(client, family):
    add_medicine(client, family["carer"], stock=10)
    dose = client.get("/today", headers=family["elder"]).json()[0]
    r = client.post(f"/doses/{dose['id']}/skip", headers=family["elder"])
    assert r.json()["status"] == "skipped"
    assert client.get("/medicines", headers=family["elder"]).json()[0]["stock"] == 10


def test_cannot_touch_another_household_dose(db, client, family):
    add_medicine(client, family["carer"])
    dose = client.get("/today", headers=family["elder"]).json()[0]
    make_household(db, "Other family", "Other Elder", "Other Carer")
    other = login(client, "Other Elder", "1111")
    assert client.post(f"/doses/{dose['id']}/taken", headers=other).status_code == 404


def test_missed_only_after_grace_period(db, family):
    med = Medicine(household_id=family["id"], name="Late", stock=5, times=[ScheduleTime(time_of_day="08:00")])
    db.add(med)
    db.commit()
    now = datetime(2026, 3, 2, 8, 0)
    services.ensure_today_doses(db, family["id"], now=now)

    # 29 minutes after the time: still pending
    assert services.mark_missed(db, family["id"], now=now + timedelta(minutes=29)) == 0
    assert db.scalar(select(DoseLog.status)) == "pending"
    # 31 minutes after: missed
    assert services.mark_missed(db, family["id"], now=now + timedelta(minutes=31)) == 1
    assert db.scalar(select(DoseLog.status)) == "missed"


def test_missed_dose_can_still_be_taken(db, client, family):
    med = Medicine(household_id=family["id"], name="Late", stock=5, times=[ScheduleTime(time_of_day="08:00")])
    db.add(med)
    db.commit()
    yesterday = services.now_ist().replace(hour=8, minute=0, second=0, microsecond=0) - timedelta(days=1)
    db.add(DoseLog(medicine_id=med.id, scheduled_for=yesterday, status="pending"))
    db.commit()
    client.get("/today", headers=family["elder"])  # old pending dose becomes missed
    dose = db.scalar(select(DoseLog).where(DoseLog.scheduled_for == yesterday))
    db.refresh(dose)
    assert dose.status == "missed"
    assert client.post(f"/doses/{dose.id}/taken", headers=family["elder"]).status_code == 200


# ---------- Adherence ----------

def test_adherence_percent_ignores_pending(db, family):
    med = Medicine(household_id=family["id"], name="Stats", stock=50)
    db.add(med)
    db.commit()
    now = datetime(2026, 3, 10, 12, 0)
    today, yesterday = datetime(2026, 3, 10), datetime(2026, 3, 9)

    def dose(day, hour, status):
        db.add(DoseLog(medicine_id=med.id, scheduled_for=day.replace(hour=hour), status=status))

    # Today: 2 taken, 1 missed, 1 pending (pending must not count)
    dose(today, 6, "taken"); dose(today, 8, "taken"); dose(today, 10, "missed"); dose(today, 20, "pending")
    # Yesterday: 1 skipped, 1 taken
    dose(yesterday, 8, "skipped"); dose(yesterday, 20, "taken")
    db.commit()

    result = services.adherence(db, family["id"], days=3, now=now)
    assert [d["date"] for d in result["days"]] == ["2026-03-08", "2026-03-09", "2026-03-10"]
    assert result["days"][0]["percent"] is None  # no doses that day
    assert result["days"][1]["percent"] == 50.0  # 1 of 2
    assert result["days"][2]["percent"] == 66.7  # 2 of 3
    assert result["overall"] == {"taken": 3, "missed": 1, "skipped": 1, "percent": 60.0}


def test_adherence_is_caregiver_only(client, family):
    assert client.get("/stats/adherence", headers=family["elder"]).status_code == 403
    r = client.get("/stats/adherence?days=7", headers=family["carer"])
    assert r.status_code == 200 and len(r.json()["days"]) == 7
    assert client.get("/stats/adherence?days=0", headers=family["carer"]).status_code == 422


# ---------- Seed ----------

def test_seed_is_safe_to_run_twice(db):
    assert seed(db) is True
    assert seed(db) is False
    assert db.scalar(select(func.count(Household.id))) == 1
    assert db.scalar(select(func.count(User.id))) == 2
    meds = {m.name: m for m in db.scalars(select(Medicine))}
    assert meds["Metformin"].stock <= meds["Metformin"].refill_threshold  # shows as low stock
    assert [t.time_of_day for t in meds["Metformin"].times] == ["08:00", "20:00"]
