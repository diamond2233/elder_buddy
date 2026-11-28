from datetime import datetime
from typing import Optional

from sqlalchemy import ForeignKey, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .database import Base


class Household(Base):
    """A family: one elder plus their caregivers."""
    __tablename__ = "households"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str]


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    household_id: Mapped[int] = mapped_column(ForeignKey("households.id"))
    name: Mapped[str]
    role: Mapped[str]  # "elder" or "caregiver"
    pin_hash: Mapped[str]  # salt$hash, never the real PIN
    household: Mapped[Household] = relationship()


class Medicine(Base):
    __tablename__ = "medicines"
    id: Mapped[int] = mapped_column(primary_key=True)
    household_id: Mapped[int] = mapped_column(ForeignKey("households.id"))
    name: Mapped[str]
    strength: Mapped[str] = mapped_column(default="")  # e.g. "5 mg"
    purpose: Mapped[str] = mapped_column(default="")  # e.g. "Blood pressure"
    pills_per_dose: Mapped[int] = mapped_column(default=1)
    stock: Mapped[int] = mapped_column(default=0)  # tablets left
    refill_threshold: Mapped[int] = mapped_column(default=5)
    with_food: Mapped[bool] = mapped_column(default=False)
    active: Mapped[bool] = mapped_column(default=True)  # False = deleted
    # "Only when needed" medicines (like a pain tablet): no times, no daily doses, no reminders
    as_needed: Mapped[bool] = mapped_column(default=False)
    times: Mapped[list["ScheduleTime"]] = relationship(
        cascade="all, delete-orphan", order_by="ScheduleTime.time_of_day"
    )


class ScheduleTime(Base):
    """One daily time for a medicine."""
    __tablename__ = "schedule_times"
    id: Mapped[int] = mapped_column(primary_key=True)
    medicine_id: Mapped[int] = mapped_column(ForeignKey("medicines.id"))
    time_of_day: Mapped[str]  # "HH:MM"


class AIPlan(Base):
    """A draft plan made by the assistant. Nothing becomes real until a caregiver approves it."""
    __tablename__ = "ai_plans"
    id: Mapped[int] = mapped_column(primary_key=True)
    household_id: Mapped[int] = mapped_column(ForeignKey("households.id"))
    created_by: Mapped[int] = mapped_column(ForeignKey("users.id"))
    goal_text: Mapped[str]  # what the user typed
    status: Mapped[str] = mapped_column(default="pending")  # pending/approved/rejected
    plan_json: Mapped[str]  # the whole plan, saved as JSON text
    created_at: Mapped[datetime]
    decided_by: Mapped[Optional[int]] = mapped_column(ForeignKey("users.id"))
    decided_at: Mapped[Optional[datetime]]


class DoseLog(Base):
    """One dose on one day. All datetimes are stored as India time (IST)."""
    __tablename__ = "dose_logs"
    # A medicine can only have one dose at one moment
    __table_args__ = (UniqueConstraint("medicine_id", "scheduled_for"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    medicine_id: Mapped[int] = mapped_column(ForeignKey("medicines.id"))
    scheduled_for: Mapped[datetime]
    status: Mapped[str] = mapped_column(default="pending")  # pending/taken/skipped/missed
    acted_at: Mapped[Optional[datetime]]
    medicine: Mapped[Medicine] = relationship()
