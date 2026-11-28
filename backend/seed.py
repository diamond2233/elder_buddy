"""Demo data. Run from the backend folder:
    python seed.py             adds the demo family and medicines
    python seed.py --history   also adds 7 days of fake dose history (for the dashboard)
Both are safe to run twice."""
import argparse
from datetime import datetime, time, timedelta

from sqlalchemy import select

from app import services
from app.auth import hash_pin
from app.database import Base, SessionLocal, add_missing_columns, engine
from app.models import DoseLog, Household, Medicine, ScheduleTime, User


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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Add demo data to the Saathi database.")
    parser.add_argument("--history", action="store_true", help="also add 7 days of demo dose history")
    args = parser.parse_args()

    Base.metadata.create_all(engine)
    add_missing_columns(engine)
    with SessionLocal() as session:
        if seed(session):
            print("Demo data added: Dadaji (PIN 1111, elder), Riya (PIN 2222, caregiver)")
        else:
            print("Demo data already exists. Nothing changed.")
        if args.history:
            count = add_history(session)
            print(f"Demo history: {count} doses added." if count else "Demo history already exists.")
