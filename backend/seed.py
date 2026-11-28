"""DEMO DATA. Run from the backend folder:
    python seed.py                adds the demo family and medicines
    python seed.py --history      also adds 7 days of fake dose history (for the dashboard)
    python seed.py --reset-demo   wipes the demo family's data and rebuilds a fresh demo state
                                  relative to NOW (use it before every demo)
    python seed.py --demo-live    like --reset-demo, plus a medicine due in 3 minutes
                                  (to show a live reminder)
All of them are safe to run again and again. Everything here is made-up demo data."""
import argparse
from datetime import datetime, time, timedelta

from sqlalchemy import delete, func, select

from app import services
from app.auth import hash_pin
from app.database import Base, SessionLocal, add_missing_columns, create_indexes, engine
from app.models import AIPlan, DoseLog, Household, Medicine, ScheduleTime, User


def seed(db) -> bool:
    """Add the demo family. Returns False if it already exists."""
    if db.scalar(select(Household).where(Household.name == "Sharma family")):
        return False

    family = Household(name="Sharma family")
    db.add(family)
    db.flush()  # gives the household an id

    db.add_all([
        User(household_id=family.id, name="Dadaji", role="elder", pin_hash=hash_pin("1111")),
        User(household_id=family.id, name="Riya", role="caregiver", pin_hash=hash_pin("2222")),
    ])

    amlodipine = Medicine(
        household_id=family.id, name="Amlodipine", strength="5 mg", purpose="Blood pressure",
        stock=20, times=[ScheduleTime(time_of_day="08:00")])
    # Stock 6 is below the refill level 8, so this one shows as low stock
    metformin = Medicine(
        household_id=family.id, name="Metformin", strength="500 mg", purpose="Diabetes",
        stock=6, refill_threshold=8, with_food=True,
        times=[ScheduleTime(time_of_day="08:00"), ScheduleTime(time_of_day="20:00")])
    db.add_all([amlodipine, metformin])
    db.commit()
    return True


def demo_status(days_ago: int, medicine_id: int, slot: int) -> str:
    """DEMO DATA: a fixed pattern (not random), mostly 'taken' with a few missed and skipped."""
    n = days_ago * 7 + medicine_id * 3 + slot
    if n % 8 == 0:
        return "missed"
    if n % 13 == 0:
        return "skipped"
    return "taken"


def add_history(db, days: int = 7) -> int:
    """DEMO DATA ONLY: fake dose history for the past `days` days, so the dashboard shows real bars.
    Returns how many doses were added (0 if they were already there)."""
    family = db.scalar(select(Household).where(Household.name == "Sharma family"))
    if family is None:
        return 0
    medicines = db.scalars(select(Medicine).where(
        Medicine.household_id == family.id, Medicine.active == True)).all()  # noqa: E712
    today = services.now_ist().date()

    added = 0
    for days_ago in range(1, days + 1):
        day = today - timedelta(days=days_ago)
        for med in medicines:
            for slot, schedule in enumerate(med.times):
                hour, minute = schedule.time_of_day.split(":")
                when = datetime.combine(day, time(int(hour), int(minute)))
                already = db.scalar(select(DoseLog.id).where(
                    DoseLog.medicine_id == med.id, DoseLog.scheduled_for == when))
                if already:
                    continue  # safe to run twice
                status = demo_status(days_ago, med.id, slot)
                acted = when + timedelta(minutes=10) if status in ("taken", "skipped") else None
                db.add(DoseLog(medicine_id=med.id, scheduled_for=when, status=status, acted_at=acted))
                added += 1
    db.commit()
    return added


# ---------- Reset the demo: a fresh, believable state relative to NOW ----------

DEMO_HOUSEHOLD = "Sharma family"
DEMO_USERS = [("Dadaji", "elder", "1111"), ("Riya", "caregiver", "2222")]
AMLODIPINE_MISSED_DAYS = (2, 4, 6)  # days ago: 3 misses in the week -> the "Often missed" alert
METFORMIN_SKIPPED_DAY = 3           # days ago: the one skipped dose (Metformin, evening)


def _demo_household(db):
    """The demo household with Dadaji and Riya. Created if it is missing; existing users are kept as they are."""
    family = db.scalar(select(Household).where(Household.name == DEMO_HOUSEHOLD))
    if family is None:
        family = Household(name=DEMO_HOUSEHOLD)
        db.add(family)
        db.flush()
    for name, role, pin in DEMO_USERS:
        exists = db.scalar(select(User.id).where(User.household_id == family.id, func.lower(User.name) == name.lower()))
        if exists is None:
            db.add(User(household_id=family.id, name=name, role=role, pin_hash=hash_pin(pin)))
    db.flush()
    return family


def _wipe_household_data(db, household_id):
    """Delete the medicines, times, dose logs and AI plans of THIS household only. Users are kept."""
    medicine_ids = db.scalars(select(Medicine.id).where(Medicine.household_id == household_id)).all()
    if medicine_ids:
        db.execute(delete(DoseLog).where(DoseLog.medicine_id.in_(medicine_ids)))
        db.execute(delete(ScheduleTime).where(ScheduleTime.medicine_id.in_(medicine_ids)))
        db.execute(delete(Medicine).where(Medicine.id.in_(medicine_ids)))
    db.execute(delete(AIPlan).where(AIPlan.household_id == household_id))
    db.flush()
    db.expire_all()


def reset_demo(db, now=None, live=False) -> dict:
    """DEMO DATA ONLY. Wipe the demo household's data and rebuild it around `now` (India time):
      - 3 medicines (Amlodipine, Metformin with a refill alert, Atorvastatin)
      - 7 days of history: mostly taken, Amlodipine missed on 3 days, one skipped dose
      - today: every dose time already past is taken, except ONE dose that is missed
        (so the dashboard shows a "Missed" alert at the start)
      - live=True: also "Demo Vitamin", due about 3 minutes from now (for a live reminder)
    Returns a summary of what was created. Never touches another household."""
    now = now or services.now_ist()
    today = now.date()
    family = _demo_household(db)
    _wipe_household_data(db, family.id)

    def medicine(name, strength, purpose, times, stock, threshold=5, with_food=False):
        med = Medicine(household_id=family.id, name=name, strength=strength, purpose=purpose, stock=stock,
                       refill_threshold=threshold, with_food=with_food,
                       times=[ScheduleTime(time_of_day=t) for t in times])
        db.add(med)
        return med

    amlodipine = medicine("Amlodipine", "5 mg", "Blood pressure", ["08:00"], stock=25)
    # Stock 6 is below the refill level 8: a "Refill soon" alert
    metformin = medicine("Metformin", "500 mg", "Diabetes", ["08:00", "20:00"], stock=6, threshold=8, with_food=True)
    atorvastatin = medicine("Atorvastatin", "10 mg", "Cholesterol", ["21:00"], stock=30)
    db.flush()

    # Every scheduled dose of a day: (medicine, "HH:MM")
    slots = [(med, t.time_of_day) for med in (amlodipine, metformin, atorvastatin) for t in med.times]

    def when(day, hhmm):
        hour, minute = hhmm.split(":")
        return datetime.combine(day, time(int(hour), int(minute)))

    def add_dose(med, scheduled, status):
        acted = scheduled + timedelta(minutes=5) if status in ("taken", "skipped") else None
        db.add(DoseLog(medicine_id=med.id, scheduled_for=scheduled, status=status, acted_at=acted))

    # The past 7 days
    history = {"taken": 0, "missed": 0, "skipped": 0}
    for days_ago in range(1, 8):
        day = today - timedelta(days=days_ago)
        for med, hhmm in slots:
            status = "taken"
            if med is amlodipine and days_ago in AMLODIPINE_MISSED_DAYS:
                status = "missed"
            elif med is metformin and hhmm == "20:00" and days_ago == METFORMIN_SKIPPED_DAY:
                status = "skipped"
            add_dose(med, when(day, hhmm), status)
            history[status] += 1

    # Today: doses whose time has passed are taken, except the most recent one: it is missed
    past = sorted(((when(today, hhmm), med) for med, hhmm in slots if when(today, hhmm) <= now),
                  key=lambda pair: (pair[0], pair[1].name))
    missed_today = past[-1] if past else None
    for scheduled, med in past:
        add_dose(med, scheduled, "missed" if (scheduled, med) == missed_today else "taken")

    live_time = None
    if live:
        due = now + timedelta(minutes=3)
        if due.second or due.microsecond:  # round UP to the next minute, so it is at least 3 minutes away
            due = due.replace(second=0, microsecond=0) + timedelta(minutes=1)
        live_time = due.strftime("%H:%M")
        medicine("Demo Vitamin", "1 tablet", "Demo: shows a live reminder", [live_time], stock=30)

    db.commit()
    return {
        "household": family.name,
        "medicines": [m.name for m in (amlodipine, metformin, atorvastatin)] + (["Demo Vitamin"] if live else []),
        "history": history, "history_doses": sum(history.values()),
        "today_taken": len(past) - (1 if missed_today else 0),
        "today_missed": f"{missed_today[1].name} {missed_today[0].strftime('%H:%M')}" if missed_today else None,
        "demo_vitamin_at": live_time,
    }


def print_reset_summary(summary):
    print(f"DEMO DATA reset for the '{summary['household']}' (other households were not touched).")
    print("  Medicines: " + ", ".join(summary["medicines"]))
    h = summary["history"]
    print(f"  Past 7 days: {summary['history_doses']} doses ({h['taken']} taken, {h['missed']} missed, {h['skipped']} skipped)")
    print(f"  Today: {summary['today_taken']} past dose(s) marked taken")
    if summary["today_missed"]:
        print(f"  Today's missed dose (shows as a 'Missed' alert): {summary['today_missed']}")
    else:
        print("  No dose time has passed yet today, so there is no 'Missed' alert right now (run it after 8:00 AM India time).")
    print("  Alerts to expect: Often missed (Amlodipine), Refill soon (Metformin: 6 tablets left)")
    if summary["demo_vitamin_at"]:
        print(f"  Demo Vitamin is due at {summary['demo_vitamin_at']} (open the app now so the phone sets its reminder).")
    print("  Logins: Dadaji / PIN 1111 (elder), Riya / PIN 2222 (caregiver)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Add demo data to the Saathi database.")
    parser.add_argument("--history", action="store_true", help="also add 7 days of demo dose history")
    parser.add_argument("--reset-demo", action="store_true",
                        help="wipe the demo family's data and rebuild a fresh demo state around the current time")
    parser.add_argument("--demo-live", action="store_true",
                        help="like --reset-demo, plus a medicine 'Demo Vitamin' due in 3 minutes")
    args = parser.parse_args()

    Base.metadata.create_all(engine)
    add_missing_columns(engine)
    create_indexes(engine)
    with SessionLocal() as session:
        if args.reset_demo or args.demo_live:
            print_reset_summary(reset_demo(session, live=args.demo_live))
            raise SystemExit(0)
        if seed(session):
            print("Demo data added: Dadaji (PIN 1111, elder), Riya (PIN 2222, caregiver)")
        else:
            print("Demo data already exists. Nothing changed.")
        if args.history:
            count = add_history(session)
            print(f"Demo history: {count} doses added." if count else "Demo history already exists.")
