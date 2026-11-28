"""P7: "only when needed" medicines, the startup migration, alerts and refill."""
from datetime import datetime, timedelta

import pytest
from sqlalchemy import create_engine, func, inspect, select, text
from sqlalchemy.orm import Session

from app import services
from app.database import add_missing_columns
from app.models import DoseLog, Medicine, ScheduleTime
# Shared helpers and fixtures (database, client, logged-in family) from the first test file
from test_core import add_medicine, client, db, family, login, make_household  # noqa: F401


def make_med(db, household_id, name, times=(), stock=20, pills=1, threshold=5, as_needed=False):
    med = Medicine(household_id=household_id, name=name, stock=stock, pills_per_dose=pills,
                   refill_threshold=threshold, as_needed=as_needed,
                   times=[ScheduleTime(time_of_day=t) for t in times])
    db.add(med)
    db.commit()
    return med


def alert_titles(alerts):
    return [a["title"] for a in alerts]


# ---------- "Only when needed" medicines ----------

def test_as_needed_has_no_times_no_doses_and_is_never_missed(db, client, family):
    med = add_medicine(client, family["carer"], name="Ibuprofen", as_needed=True, times=["00:01", "08:00"])
    assert med["as_needed"] is True and med["times"] == []          # the times that were sent are ignored
    assert client.get("/today", headers=family["elder"]).json() == []
    assert db.scalar(select(func.count(DoseLog.id))) == 0           # no daily doses were created
    late = datetime(2026, 3, 2, 23, 0)
    services.ensure_today_doses(db, family["id"], now=late)
    assert services.mark_missed(db, family["id"], now=late) == 0     # and nothing can be missed
    assert services.get_alerts(db, family["id"], now=late) == []


def test_changing_a_scheduled_medicine_to_as_needed_removes_its_times(client, family):
    med = add_medicine(client, family["carer"], times=["08:00", "20:00"])
    assert len(client.get("/today", headers=family["elder"]).json()) == 2
    r = client.patch(f"/medicines/{med['id']}", json={"as_needed": True, "times": ["09:00"]}, headers=family["carer"])
    assert r.json()["as_needed"] is True and r.json()["times"] == []
    assert client.get("/today", headers=family["elder"]).json() == []   # today's waiting doses are gone
    back = client.patch(f"/medicines/{med['id']}", json={"as_needed": False, "times": ["07:00"]}, headers=family["carer"])
    assert back.json()["as_needed"] is False and back.json()["times"] == ["07:00"]


def test_took_one_lowers_stock_and_logs_a_taken_dose(db, client, family):
    med = add_medicine(client, family["carer"], name="Ibuprofen", as_needed=True, stock=3, pills_per_dose=2)
    assert med["last_taken_at"] is None
    r = client.post(f"/medicines/{med['id']}/took-one", headers=family["elder"])   # the elder can do it
    assert r.status_code == 200 and r.json()["stock"] == 1
    assert r.json()["last_taken_at"] is not None
    datetime.fromisoformat(r.json()["last_taken_at"])
    log = db.scalar(select(DoseLog))
    assert log.status == "taken" and log.acted_at is not None and log.medicine_id == med["id"]
    # stock never goes below 0
    assert client.post(f"/medicines/{med['id']}/took-one", headers=family["carer"]).json()["stock"] == 0
    assert client.post(f"/medicines/{med['id']}/took-one", headers=family["carer"]).json()["stock"] == 0
    assert db.scalar(select(func.count(DoseLog.id))) == 3
    # the list shows the last time, only for "only when needed" medicines
    listed = {m["name"]: m for m in client.get("/medicines", headers=family["elder"]).json()}
    assert listed["Ibuprofen"]["last_taken_at"] is not None


def test_took_one_is_only_for_as_needed_and_only_in_your_household(db, client, family):
    scheduled = add_medicine(client, family["carer"], name="Metformin")
    assert client.post(f"/medicines/{scheduled['id']}/took-one", headers=family["elder"]).status_code == 400
    needed = add_medicine(client, family["carer"], name="Ibuprofen", as_needed=True)
    make_household(db, "Other family", "Other Elder", "Other Carer")
    other = login(client, "Other Elder", "1111")
    assert client.post(f"/medicines/{needed['id']}/took-one", headers=other).status_code == 404
    assert [m["last_taken_at"] for m in client.get("/medicines", headers=family["elder"]).json()] == [None, None]


def test_as_needed_doses_do_not_count_in_adherence(db, family):
    now = datetime(2026, 3, 10, 12, 0)
    scheduled = make_med(db, family["id"], "Metformin", times=["08:00"])
    needed = make_med(db, family["id"], "Ibuprofen", as_needed=True, stock=10)
    db.add(DoseLog(medicine_id=scheduled.id, scheduled_for=datetime(2026, 3, 10, 8, 0), status="missed"))
    for hour in (9, 10, 11):  # three "I took one" doses
        services.log_took_one(db, needed, now=datetime(2026, 3, 10, hour, 0))
    db.commit()
    result = services.adherence(db, family["id"], days=1, now=now)
    assert result["overall"] == {"taken": 0, "missed": 1, "skipped": 0, "percent": 0.0}
    # a day with ONLY "I took one" doses has no percentage at all
    only = services.adherence(db, family["id"], days=1, now=datetime(2026, 3, 11, 12, 0))
    services.log_took_one(db, needed, now=datetime(2026, 3, 11, 9, 0))
    assert services.adherence(db, family["id"], days=1, now=datetime(2026, 3, 11, 12, 0))["days"][0]["percent"] is None
    assert only["days"][0]["percent"] is None


# ---------- The startup migration ----------

def test_migration_adds_the_column_to_an_old_database(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with engine.begin() as connection:  # a medicines table as it was BEFORE this change
        connection.execute(text(
            "CREATE TABLE medicines (id INTEGER PRIMARY KEY, household_id INTEGER, name VARCHAR NOT NULL, "
            "strength VARCHAR, purpose VARCHAR, pills_per_dose INTEGER, stock INTEGER, refill_threshold INTEGER, "
            "with_food BOOLEAN, active BOOLEAN)"))
        connection.execute(text(
            "INSERT INTO medicines VALUES (1, 1, 'Old medicine', '5 mg', '', 1, 10, 5, 0, 1)"))
    assert "as_needed" not in {c["name"] for c in inspect(engine).get_columns("medicines")}

    add_missing_columns(engine)
    add_missing_columns(engine)  # running it again is safe
    assert "as_needed" in {c["name"] for c in inspect(engine).get_columns("medicines")}
    with Session(engine) as session:  # the old row still works, and is NOT "as needed"
        old = session.get(Medicine, 1)
        assert old.name == "Old medicine" and old.as_needed is False


def test_migration_does_nothing_on_a_new_or_empty_database(tmp_path):
    empty = create_engine(f"sqlite:///{tmp_path / 'empty.db'}")
    add_missing_columns(empty)  # no medicines table yet: nothing to do, no error
    from app.database import Base
    Base.metadata.create_all(empty)
    add_missing_columns(empty)  # the new table already has the column
    assert "as_needed" in {c["name"] for c in inspect(empty).get_columns("medicines")}


# ---------- Alerts ----------

def test_missed_alerts_appear_after_30_minutes(db, family):
    now = datetime(2026, 3, 10, 12, 0)
    make_med(db, family["id"], "Metformin", times=["10:00"])
    make_med(db, family["id"], "Aspirin", times=["11:00"])
    make_med(db, family["id"], "Amlodipine", times=["11:15"])
    make_med(db, family["id"], "Zinc", times=["11:40"])   # only 20 minutes late: not missed yet
    alerts = services.get_alerts(db, family["id"], now=now)
    assert alert_titles(alerts) == ["Missed: Metformin 10:00 AM", "Missed: Aspirin 11:00 AM", "Missed: Amlodipine 11:15 AM"]
    assert [a["detail"] for a in alerts] == ["2 hours ago", "1 hour ago", "45 minutes ago"]
    first = alerts[0]
    assert first["type"] == "missed" and first["key"] == f"missed-{first['doseId']}" and first["severity"] == "high"
    dose = db.get(DoseLog, first["doseId"])
    assert dose.status == "missed"
    # later, Zinc is missed too (30 minutes is the limit)
    later = services.get_alerts(db, family["id"], now=datetime(2026, 3, 10, 12, 11))
    assert "Missed: Zinc 11:40 AM" in alert_titles(later)
    # taking a missed dose removes its alert
    dose.status = "taken"
    db.commit()
    assert "Missed: Metformin 10:00 AM" not in alert_titles(services.get_alerts(db, family["id"], now=now))


def test_refill_alerts_and_the_days_left_maths(db, family):
    make_med(db, family["id"], "Metformin", times=["08:00", "20:00"], stock=6, pills=2, threshold=8)    # 4 tablets a day
    make_med(db, family["id"], "Amlodipine", times=["08:00"], stock=3, pills=1, threshold=5)             # 1 a day
    make_med(db, family["id"], "Telmisartan", times=["08:00", "20:00"], stock=3, pills=2, threshold=5)  # 4 a day, 3 left
    make_med(db, family["id"], "Empty", times=["08:00"], stock=0)
    make_med(db, family["id"], "Ibuprofen", as_needed=True, stock=4, threshold=5)                       # no daily use
    make_med(db, family["id"], "Plenty", times=["08:00"], stock=50)                                      # not low
    early = datetime(2026, 3, 10, 6, 0)  # before any dose time, so nothing is missed
    alerts = services.get_alerts(db, family["id"], now=early)
    by_title = {a["title"]: a for a in alerts}
    assert set(by_title) == {"Refill soon: Metformin", "Refill soon: Amlodipine", "Refill soon: Telmisartan",
                             "Refill soon: Empty", "Refill soon: Ibuprofen"}
    assert by_title["Refill soon: Metformin"]["detail"] == "About 1 day left (6 tablets)"
    assert by_title["Refill soon: Amlodipine"]["detail"] == "About 3 days left (3 tablets)"
    assert by_title["Refill soon: Telmisartan"]["detail"] == "Less than 1 day left (3 tablets)"
    assert by_title["Refill soon: Empty"]["detail"] == "No tablets left"
    assert by_title["Refill soon: Ibuprofen"]["detail"] == "4 tablets left"       # usage 0: just the count
    assert all(a["type"] == "refill" and a["key"].startswith("refill-") for a in alerts)
    # fewest days left first
    assert alert_titles(alerts)[:2] == ["Refill soon: Empty", "Refill soon: Telmisartan"]
    assert by_title["Refill soon: Amlodipine"]["severity"] == "medium" and by_title["Refill soon: Metformin"]["severity"] == "high"


def test_a_medicine_missed_three_times_in_a_week_is_flagged(db, family):
    now = datetime(2026, 3, 10, 6, 0)
    often = make_med(db, family["id"], "Metformin", times=["08:00"])
    twice = make_med(db, family["id"], "Amlodipine", times=["08:00"])
    old = make_med(db, family["id"], "Aspirin", times=["08:00"])
    for days in (1, 3, 6):
        db.add(DoseLog(medicine_id=often.id, scheduled_for=datetime(2026, 3, 10 - days, 8, 0), status="missed"))
    for days in (1, 2):
        db.add(DoseLog(medicine_id=twice.id, scheduled_for=datetime(2026, 3, 10 - days, 8, 0), status="missed"))
    for days in (1, 2, 8):  # the third miss is 8 days ago: outside the week
        db.add(DoseLog(medicine_id=old.id, scheduled_for=datetime(2026, 3, 10 - days, 8, 0), status="missed"))
    db.commit()
    alerts = services.get_alerts(db, family["id"], now=now)
    assert alert_titles(alerts) == ["Often missed: Metformin"]
    assert alerts[0]["detail"] == "Missed 3 times in the last 7 days."
    assert alerts[0]["key"] == f"repeat-{often.id}" and alerts[0]["type"] == "repeat"


def test_alerts_are_sorted_missed_then_repeat_then_refill_and_keys_are_stable(db, family):
    now = datetime(2026, 3, 10, 12, 0)
    low = make_med(db, family["id"], "Low", times=["20:00"], stock=1)                 # refill
    often = make_med(db, family["id"], "Often", times=["20:00"])                      # repeat
    late = make_med(db, family["id"], "Late", times=["10:00"])                        # missed
    for days in (1, 2, 3):
        db.add(DoseLog(medicine_id=often.id, scheduled_for=datetime(2026, 3, 10 - days, 8, 0), status="missed"))
    db.commit()
    alerts = services.get_alerts(db, family["id"], now=now)
    assert [a["type"] for a in alerts] == ["missed", "repeat", "refill"]
    again = services.get_alerts(db, family["id"], now=now)
    assert [a["key"] for a in again] == [a["key"] for a in alerts]            # the same keys every time
    assert alerts[1]["key"] == f"repeat-{often.id}" and alerts[2]["key"] == f"refill-{low.id}"
    assert {late.id, often.id, low.id} == {a["medicineId"] for a in alerts}


def test_alerts_endpoint_is_for_caregivers_in_their_own_household(db, client, family):
    add_medicine(client, family["carer"], name="Low", stock=1)                          # a refill alert
    assert client.get("/alerts", headers=family["elder"]).status_code == 403
    r = client.get("/alerts", headers=family["carer"])
    assert r.status_code == 200
    (alert,) = [a for a in r.json() if a["type"] == "refill"]
    assert set(alert) >= {"key", "type", "title", "detail", "severity"}
    assert alert["title"] == "Refill soon: Low" and alert["detail"] == "About 1 day left (1 tablet)"
    # another household sees nothing of it
    make_household(db, "Other family", "Other Elder", "Other Carer")
    assert client.get("/alerts", headers=login(client, "Other Carer", "2222")).json() == []
    assert client.get("/alerts").status_code == 401


# ---------- Refill ----------

def test_refill_is_for_caregivers_and_adds_stock(db, client, family):
    med = add_medicine(client, family["carer"], name="Metformin", stock=2)
    url = f"/medicines/{med['id']}/refill"
    assert client.post(url, json={"tablets": 10}, headers=family["elder"]).status_code == 403
    r = client.post(url, json={"tablets": 10}, headers=family["carer"])
    assert r.status_code == 200 and r.json()["stock"] == 12 and r.json()["name"] == "Metformin"
    assert client.get("/medicines", headers=family["carer"]).json()[0]["stock"] == 12
    # the refill alert goes away once the stock is above the refill level
    assert client.get("/alerts", headers=family["carer"]).json() == []
    # other household
    make_household(db, "Other family", "Other Elder", "Other Carer")
    assert client.post(url, json={"tablets": 5}, headers=login(client, "Other Carer", "2222")).status_code == 404


@pytest.mark.parametrize("bad", [0, -5, 1.5, "3", "many", None, 100000])
def test_refill_needs_a_positive_whole_number(client, family, bad):
    med = add_medicine(client, family["carer"], stock=2)
    r = client.post(f"/medicines/{med['id']}/refill", json={"tablets": bad}, headers=family["carer"])
    assert r.status_code == 422
    assert client.get("/medicines", headers=family["carer"]).json()[0]["stock"] == 2   # nothing changed
    assert client.post(f"/medicines/{med['id']}/refill", json={}, headers=family["carer"]).status_code == 422
