"""Dose logic: creating today's doses, marking missed ones, and adherence stats."""
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import delete, func, select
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
        select(Medicine).where(Medicine.household_id == household_id, Medicine.active == True,  # noqa: E712
                               Medicine.as_needed == False)  # "only when needed" medicines have no daily doses  # noqa: E712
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
            Medicine.as_needed == False,  # an "only when needed" medicine is never missed  # noqa: E712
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
               Medicine.as_needed == False,  # noqa: E712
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
               Medicine.as_needed == False,  # "I took one" doses are not part of the schedule  # noqa: E712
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


# ---------- "Only when needed" medicines ----------

def log_took_one(db: Session, med: Medicine, now: datetime = None) -> DoseLog:
    """The person took one now. Save it as a taken dose and use up the tablets (never below 0)."""
    now = now or now_ist()
    dose = DoseLog(medicine_id=med.id, scheduled_for=now, status="taken", acted_at=now)
    db.add(dose)
    med.stock = max(0, med.stock - med.pills_per_dose)
    db.commit()
    return dose


def last_taken(db: Session, medicine_ids: list) -> dict:
    """When each of these medicines was last taken: {medicine id: datetime}."""
    if not medicine_ids:
        return {}
    rows = db.execute(
        select(DoseLog.medicine_id, func.max(DoseLog.acted_at))
        .where(DoseLog.medicine_id.in_(medicine_ids), DoseLog.status == "taken")
        .group_by(DoseLog.medicine_id)
    ).all()
    return {medicine_id: when for medicine_id, when in rows if when is not None}


def refill(db: Session, med: Medicine, tablets: int) -> Medicine:
    """The caregiver bought more tablets."""
    med.stock += tablets
    db.commit()
    return med


# ---------- Alerts for the caregiver ----------

def _clock(when: datetime) -> str:
    """08:00 -> '8:00 AM'"""
    return f"{when.hour % 12 or 12}:{when.minute:02d} {'PM' if when.hour >= 12 else 'AM'}"


def _plural(n: int, word: str) -> str:
    return f"{n} {word}" + ("" if n == 1 else "s")


def _ago(minutes: int) -> str:
    if minutes >= 60:
        return _plural(minutes // 60, "hour") + " ago"
    return _plural(minutes, "minute") + " ago"


def get_alerts(db: Session, household_id: int, now: datetime = None) -> list:
    """Things the caregiver should look at: missed doses today, medicines often missed, low stock.
    Every alert has a stable key (so the phone can tell if it has seen it before).
    Order: missed first, then often-missed, then refill."""
    now = now or now_ist()
    ensure_today_doses(db, household_id, now)  # so a dose that was due earlier today exists...
    mark_missed(db, household_id, now=now)     # ...and is marked missed after 30 minutes

    medicines = db.scalars(select(Medicine).where(
        Medicine.household_id == household_id, Medicine.active == True)).all()  # noqa: E712
    by_id = {m.id: m for m in medicines}
    start, end = day_bounds(now.date())

    # 1. Missed today
    missed = []
    late_doses = db.scalars(
        select(DoseLog).join(Medicine)
        .where(Medicine.household_id == household_id, Medicine.active == True,  # noqa: E712
               Medicine.as_needed == False,  # noqa: E712
               DoseLog.status == "missed", DoseLog.scheduled_for >= start, DoseLog.scheduled_for < end)
        .order_by(DoseLog.scheduled_for)
    ).all()
    for dose in late_doses:
        minutes = max(0, int((now - dose.scheduled_for).total_seconds() // 60))
        missed.append({
            "key": f"missed-{dose.id}", "type": "missed", "severity": "high",
            "title": f"Missed: {dose.medicine.name} {_clock(dose.scheduled_for)}",
            "detail": _ago(minutes), "doseId": dose.id, "medicineId": dose.medicine_id,
        })

    # 2. The same medicine missed 3 or more times in the last 7 days
    repeat = []
    counts = db.execute(
        select(DoseLog.medicine_id, func.count(DoseLog.id))
        .join(Medicine)
        .where(Medicine.household_id == household_id, Medicine.active == True,  # noqa: E712
               Medicine.as_needed == False,  # noqa: E712
               DoseLog.status == "missed", DoseLog.scheduled_for >= now - timedelta(days=7))
        .group_by(DoseLog.medicine_id)
    ).all()
    for medicine_id, times in sorted(counts, key=lambda row: -row[1]):
        if times >= 3:
            repeat.append({
                "key": f"repeat-{medicine_id}", "type": "repeat", "severity": "medium",
                "title": f"Often missed: {by_id[medicine_id].name}",
                "detail": f"Missed {times} times in the last 7 days.", "medicineId": medicine_id,
            })

    # 3. Running low (stock at or below the refill level)
    refill_alerts = []
    for med in medicines:
        if med.stock > med.refill_threshold:
            continue
        per_day = med.pills_per_dose * len(med.times)  # tablets used per day (0 for "only when needed")
        days = med.stock // per_day if per_day else None
        if med.stock == 0:
            detail = "No tablets left"
        elif per_day == 0:
            detail = _plural(med.stock, "tablet") + " left"
        elif days < 1:
            detail = f"Less than 1 day left ({_plural(med.stock, 'tablet')})"
        else:
            detail = f"About {_plural(days, 'day')} left ({_plural(med.stock, 'tablet')})"
        urgent = med.stock == 0 or (days is not None and days <= 1)
        # sort by days left, and by tablets left when the days are the same
        refill_alerts.append(((days if days is not None else med.stock, med.stock), {
            "key": f"refill-{med.id}", "type": "refill", "severity": "high" if urgent else "medium",
            "title": f"Refill soon: {med.name}", "detail": detail, "medicineId": med.id,
        }))
    refill_alerts.sort(key=lambda pair: pair[0])  # fewest days left first

    return missed + repeat + [alert for _, alert in refill_alerts]
