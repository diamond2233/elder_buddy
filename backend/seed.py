"""Demo data. Run from the backend folder:  python seed.py   (safe to run twice)"""
from sqlalchemy import select

from app.auth import hash_pin
from app.database import Base, SessionLocal, engine
from app.models import Household, Medicine, ScheduleTime, User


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


if __name__ == "__main__":
    Base.metadata.create_all(engine)
    with SessionLocal() as session:
        if seed(session):
            print("Demo data added: Dadaji (PIN 1111, elder), Riya (PIN 2222, caregiver)")
        else:
            print("Demo data already exists. Nothing changed.")
