"""Dose logic: creating today's doses, marking missed ones, and adherence stats."""
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .models import DoseLog, Medicine

TZ = ZoneInfo("Asia/Kolkata")


def now_ist() -> datetime:
    """Current India time. Stored without a timezone because SQLite has none."""
    return datetime.now(TZ).replace(tzinfo=None)


def day_bounds(day: date):
    """Start of the day and start of the next day."""
    start = datetime.combine(day, time.min)
    return start, start + timedelta(days=1)


def ensure_today_doses(db: Session, household_id: int, now: datetime = None):
    """Create today's pending dose for every active medicine time (only if missing)."""
    now = now or now_ist()
    start, end = day_bounds(now.date())
    medicines = db.scalars(
        select(Medicine).where(Medicine.household_id == household_id, Medicine.active == True)  # noqa: E712
    ).all()
    # Doses that already exist today, so we never create a duplicate
    existing = set(
        db.execute(
            select(DoseLog.medicine_id, DoseLog.scheduled_for)
            .join(Medicine)
            .where(Medicine.household_id == household_id,
                   DoseLog.scheduled_for >= start, DoseLog.scheduled_for < end)
        ).all()
    )
    for med in medicines:
        for slot in med.times:
            hour, minute = slot.time_of_day.split(":")
            when = datetime.combine(now.date(), time(int(hour), int(minute)))
            if (med.id, when) not in existing:
                db.add(DoseLog(medicine_id=med.id, scheduled_for=when, status="pending"))
    try:
        db.commit()
    except IntegrityError:  # two requests ran at once; the other one created them
        db.rollback()


def mark_missed(db: Session, household_id: int, grace_minutes: int = 30, now: datetime = None):
    """Pending doses more than `grace_minutes` old become 'missed'."""
    now = now or now_ist()
    cutoff = now - timedelta(minutes=grace_minutes)
    late = db.scalars(
        select(DoseLog).join(Medicine).where(
            Medicine.household_id == household_id, Medicine.active == True,  # noqa: E712
            DoseLog.status == "pending", DoseLog.scheduled_for < cutoff)
    ).all()
    for dose in late:
        dose.status = "missed"
    db.commit()
    return len(late)


def dose_out(dose: DoseLog) -> dict:
    """The dose as the app sees it."""
    med = dose.medicine
    return {
        "id": dose.id,
        "medicine_name": med.name,
        "strength": med.strength,
        "time": dose.scheduled_for.strftime("%H:%M"),
        "with_food": med.with_food,
        "status": dose.status,
    }


def today_doses(db: Session, household_id: int, now: datetime = None) -> list:
    """Today's doses of active medicines, earliest first."""
    start, end = day_bounds((now or now_ist()).date())
    doses = db.scalars(
        select(DoseLog).join(Medicine)
        .where(Medicine.household_id == household_id, Medicine.active == True,  # noqa: E712
               DoseLog.scheduled_for >= start, DoseLog.scheduled_for < end)
        .order_by(DoseLog.scheduled_for, Medicine.name)
    ).all()
    return [dose_out(d) for d in doses]


def get_dose(db: Session, dose_id: int, household_id: int):
    """Find a dose, but only if it belongs to this household."""
    dose = db.get(DoseLog, dose_id)
    if dose is None or dose.medicine.household_id != household_id:
        return None
    return dose


def mark_taken(db: Session, dose: DoseLog, now: datetime = None):
    """Dose taken: record the time and use up tablets (stock never goes below 0)."""
    dose.status = "taken"
    dose.acted_at = now or now_ist()
    med = dose.medicine
    med.stock = max(0, med.stock - med.pills_per_dose)
    db.commit()


def mark_skipped(db: Session, dose: DoseLog, now: datetime = None):
    """Dose skipped on purpose: no stock change."""
    dose.status = "skipped"
    dose.acted_at = now or now_ist()
    db.commit()


def reset_pending_today(db: Session, medicine_id: int, now: datetime = None):
    """After the times of a medicine change, drop today's pending doses so they are rebuilt."""
    start, _ = day_bounds((now or now_ist()).date())
    db.execute(delete(DoseLog).where(
        DoseLog.medicine_id == medicine_id, DoseLog.status == "pending",
        DoseLog.scheduled_for >= start))
    db.commit()


def percent(taken: int, missed: int, skipped: int):
    """taken / (taken + missed + skipped). Pending doses are ignored."""
    total = taken + missed + skipped
    return round(100 * taken / total, 1) if total else None


def adherence(db: Session, household_id: int, days: int = 7, now: datetime = None) -> dict:
    """Taken/missed/skipped counts and percent for each of the last `days` days."""
    today = (now or now_ist()).date()
    first_day = today - timedelta(days=days - 1)
    doses = db.scalars(
        select(DoseLog).join(Medicine)
        .where(Medicine.household_id == household_id,
               DoseLog.scheduled_for >= day_bounds(first_day)[0],
               DoseLog.scheduled_for < day_bounds(today)[1])
    ).all()

    # One counter per day, oldest first (days with no doses still appear)
    per_day = {}
    for i in range(days):
        day = first_day + timedelta(days=i)
        per_day[day] = {"date": day.isoformat(), "taken": 0, "missed": 0, "skipped": 0}
    for dose in doses:
        if dose.status in ("taken", "missed", "skipped"):
            per_day[dose.scheduled_for.date()][dose.status] += 1

    overall = {"taken": 0, "missed": 0, "skipped": 0}
    for row in per_day.values():
        for key in overall:
            overall[key] += row[key]
        row["percent"] = percent(row["taken"], row["missed"], row["skipped"])
    overall["percent"] = percent(**overall)
    return {"days": list(per_day.values()), "overall": overall}
