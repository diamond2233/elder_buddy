import mimetypes
import re
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from fastapi.security import OAuth2PasswordRequestForm
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from . import assistant, services
from .auth import authenticate, create_token, get_current_user, hash_pin, login_limiter, register_limiter, require_role
from .database import Base, add_missing_columns, create_indexes, engine, get_db
from .models import AIPlan, Household, Medicine, ScheduleTime, User
from .settings import ALLOWED_ORIGINS, IS_PRODUCTION, cors_origins


@asynccontextmanager
async def lifespan(app: FastAPI):
    # When the server starts: create the tables (does nothing if they exist),
    # add any column an older database is missing, and make sure the indexes exist.
    # All three are safe to run on every start.
    Base.metadata.create_all(engine)
    add_missing_columns(engine)
    create_indexes(engine)
    yield


app = FastAPI(title="Saathi API", lifespan=lifespan)

# Who may call the API from a browser (see settings.py):
#   development: everyone ("*"), so the phone, the laptop and /docs all work. DEVELOPMENT ONLY.
#   production (ENV=production): only the origins in ALLOWED_ORIGINS; empty = same-origin only.
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins(IS_PRODUCTION, ALLOWED_ORIGINS),
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    # Simple check that the server is running
    return {"status": "ok", "app": "Saathi"}


# ---------- Login ----------

@app.post("/auth/token")
def login(request: Request, form: OAuth2PasswordRequestForm = Depends(), db: Session = Depends(get_db)):
    """username = the user's name, password = the PIN.
    5 wrong tries in a minute (same address, same user name) are blocked with a 429."""
    address = request.client.host if request.client else "unknown"
    login_limiter.check(address, form.username)
    user = authenticate(db, form.username, form.password)
    if user is None:
        login_limiter.record_failure(address, form.username)
        raise HTTPException(401, "Wrong name or PIN", headers={"WWW-Authenticate": "Bearer"})
    login_limiter.reset(address, form.username)
    return {"access_token": create_token(user), "token_type": "bearer"}


class RegisterIn(BaseModel):
    family_name: str
    name: str
    pin: str


def check_signup(body: RegisterIn):
    """Check the sign-up form. Returns (family name, user name, pin) cleaned up, or raises a plain-words error."""
    family_name = " ".join(body.family_name.split())
    name = " ".join(body.name.split())
    if not 2 <= len(family_name) <= 40:
        raise HTTPException(422, "The family name must be 2 to 40 characters.")
    if not 2 <= len(name) <= 30:
        raise HTTPException(422, "Your name must be 2 to 30 characters.")
    if not re.fullmatch(r"[0-9]{4}", body.pin):  # exactly 4 plain digits
        raise HTTPException(422, "The PIN must be exactly 4 digits.")
    return family_name, name, body.pin


@app.post("/auth/register", status_code=201)
def register(body: RegisterIn, request: Request, db: Session = Depends(get_db)):
    """A new family signs up: makes a new, EMPTY household and one caregiver, and logs them in.
    Login finds users by name alone, so a name can only be used once (capital letters do not matter)."""
    address = request.client.host if request.client else "unknown"
    register_limiter.check(address, "register")          # 429 after 5 tries in a minute
    register_limiter.record_failure(address, "register")  # (every try counts)
    family_name, name, pin = check_signup(body)
    taken = db.scalar(select(User.id).where(func.lower(User.name) == name.lower()))
    if taken is not None:
        raise HTTPException(409, "That name is taken. Try another.")
    household = Household(name=family_name)
    db.add(household)
    db.flush()  # gives the household its id
    user = User(household_id=household.id, name=name, role="caregiver", pin_hash=hash_pin(pin))
    db.add(user)
    db.commit()
    return {"access_token": create_token(user), "token_type": "bearer"}  # the same answer as login


@app.get("/me")
def me(user: User = Depends(get_current_user)):
    return {"id": user.id, "name": user.name, "role": user.role, "household": user.household.name}


# ---------- Medicines ----------

def clean_times(times):
    """Check every time looks like HH:MM; remove duplicates; sort."""
    result = set()
    for t in times:
        try:
            result.add(datetime.strptime(t.strip(), "%H:%M").strftime("%H:%M"))
        except ValueError:
            raise ValueError(f"Time '{t}' must look like HH:MM, for example 08:00")
    return sorted(result)


class MedicineIn(BaseModel):
    name: str = Field(min_length=1)
    strength: str = ""
    purpose: str = ""
    pills_per_dose: int = Field(default=1, ge=1)
    stock: int = Field(default=0, ge=0)
    refill_threshold: int = Field(default=5, ge=0)
    with_food: bool = False
    as_needed: bool = False  # "only when needed": no times, no reminders
    times: list[str] = []

    @field_validator("times")
    @classmethod
    def check_times(cls, v):
        return clean_times(v)


class MedicineUpdate(BaseModel):
    """Every field is optional: only the ones you send are changed."""
    name: Optional[str] = Field(default=None, min_length=1)
    strength: Optional[str] = None
    purpose: Optional[str] = None
    pills_per_dose: Optional[int] = Field(default=None, ge=1)
    stock: Optional[int] = Field(default=None, ge=0)
    refill_threshold: Optional[int] = Field(default=None, ge=0)
    with_food: Optional[bool] = None
    as_needed: Optional[bool] = None
    times: Optional[list[str]] = None

    @field_validator("times")
    @classmethod
    def check_times(cls, v):
        return clean_times(v) if v is not None else None


def medicine_out(m: Medicine, last_taken=None) -> dict:
    """last_taken: when an "only when needed" medicine was last taken (a datetime), if known."""
    return {
        "id": m.id, "name": m.name, "strength": m.strength, "purpose": m.purpose,
        "pills_per_dose": m.pills_per_dose, "stock": m.stock,
        "refill_threshold": m.refill_threshold, "with_food": m.with_food,
        "as_needed": m.as_needed,
        "times": [t.time_of_day for t in m.times],
        "low_stock": m.stock <= m.refill_threshold,
        # only for "only when needed" medicines; None if it was never taken
        "last_taken_at": last_taken.isoformat() if (m.as_needed and last_taken) else None,
    }


def full_medicine_out(db: Session, m: Medicine) -> dict:
    """medicine_out for one medicine, with its last-taken time."""
    last = services.last_taken(db, [m.id]) if m.as_needed else {}
    return medicine_out(m, last.get(m.id))


def own_medicine(db: Session, med_id: int, user: User) -> Medicine:
    """Find a medicine, but only in the user's own household (and not deleted)."""
    med = db.get(Medicine, med_id)
    if med is None or med.household_id != user.household_id or not med.active:
        raise HTTPException(404, "Medicine not found")
    return med


@app.post("/medicines", status_code=201)
def add_medicine(body: MedicineIn, user: User = Depends(require_role("caregiver")),
                 db: Session = Depends(get_db)):
    data = body.model_dump(exclude={"times"})
    med = Medicine(household_id=user.household_id, **data)
    times = [] if body.as_needed else body.times  # "only when needed" has no times: any given are ignored
    med.times = [ScheduleTime(time_of_day=t) for t in times]
    db.add(med)
    db.commit()
    return full_medicine_out(db, med)


@app.get("/medicines")
def list_medicines(q: Optional[str] = None, user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    query = select(Medicine).where(Medicine.household_id == user.household_id,
                                   Medicine.active == True)  # noqa: E712
    if q:  # search in name or purpose
        like = f"%{q.strip()}%"
        query = query.where(or_(Medicine.name.ilike(like), Medicine.purpose.ilike(like)))
    meds = db.scalars(query.order_by(Medicine.name)).all()
    last = services.last_taken(db, [m.id for m in meds if m.as_needed])
    return [medicine_out(m, last.get(m.id)) for m in meds]


@app.patch("/medicines/{med_id}")
def edit_medicine(med_id: int, body: MedicineUpdate,
                  user: User = Depends(require_role("caregiver")), db: Session = Depends(get_db)):
    med = own_medicine(db, med_id, user)
    changes = body.model_dump(exclude_unset=True)
    new_times = changes.pop("times", None)
    for field, value in changes.items():
        if value is not None:
            setattr(med, field, value)
    if med.as_needed:
        # "only when needed" never has times: drop any it had, and ignore any that were sent
        if med.times:
            new_times = []
        else:
            new_times = None
    if new_times is not None:
        med.times = [ScheduleTime(time_of_day=t) for t in new_times]
    db.commit()
    if new_times is not None:
        services.reset_pending_today(db, med.id)  # today's doses get rebuilt with the new times
    return full_medicine_out(db, med)


@app.post("/medicines/{med_id}/took-one")
def took_one(med_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """'I took one' for an "only when needed" medicine. Elder or caregiver."""
    med = own_medicine(db, med_id, user)
    if not med.as_needed:
        raise HTTPException(400, "This medicine has a schedule. Mark it as taken on the Today screen.")
    services.log_took_one(db, med)
    return full_medicine_out(db, med)


class RefillRequest(BaseModel):
    tablets: int = Field(gt=0, le=10000, strict=True)  # a positive whole number (not "3", not 1.5)


@app.post("/medicines/{med_id}/refill")
def refill_medicine(med_id: int, body: RefillRequest, user: User = Depends(require_role("caregiver")),
                    db: Session = Depends(get_db)):
    """The caregiver added tablets: add them to the stock."""
    med = own_medicine(db, med_id, user)
    services.refill(db, med, body.tablets)
    return full_medicine_out(db, med)


@app.delete("/medicines/{med_id}")
def delete_medicine(med_id: int, user: User = Depends(require_role("caregiver")),
                    db: Session = Depends(get_db)):
    med = own_medicine(db, med_id, user)
    med.active = False  # soft delete: history is kept
    db.commit()
    return {"deleted": True}


# ---------- Doses ----------

@app.get("/today")
def today(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    services.ensure_today_doses(db, user.household_id)
    services.mark_missed(db, user.household_id)
    return services.today_doses(db, user.household_id)


def open_dose(db: Session, dose_id: int, user: User):
    """Find the dose; it must still be pending or missed."""
    dose = services.get_dose(db, dose_id, user.household_id)
    if dose is None:
        raise HTTPException(404, "Dose not found")
    if dose.status not in ("pending", "missed"):
        raise HTTPException(409, f"This dose is already marked {dose.status}")
    return dose


@app.post("/doses/{dose_id}/taken")
def dose_taken(dose_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    dose = open_dose(db, dose_id, user)
    services.mark_taken(db, dose)
    return services.dose_out(dose)


@app.post("/doses/{dose_id}/skip")
def dose_skip(dose_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    dose = open_dose(db, dose_id, user)
    services.mark_skipped(db, dose)
    return services.dose_out(dose)


# ---------- AI assistant (drafts a plan; a caregiver must approve) ----------

class PlanRequest(BaseModel):
    goal: str = Field(min_length=1, max_length=500)  # what the user typed


class ApproveRequest(BaseModel):
    acknowledged: bool = False  # "I will ask my doctor or pharmacist about the flagged items"


@app.post("/assistant/plan")
def make_plan(body: PlanRequest, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return assistant.build_plan(db, user, body.goal)


@app.get("/assistant/plans")
def list_plans(status: Optional[str] = Query(None, pattern="^(pending|approved|rejected)$"),
               user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    query = select(AIPlan).where(AIPlan.household_id == user.household_id)
    if status:
        query = query.where(AIPlan.status == status)
    return [assistant.plan_out(p) for p in db.scalars(query.order_by(AIPlan.id.desc()))]


@app.get("/assistant/plans/{plan_id}")
def get_plan(plan_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return assistant.plan_out(assistant.get_plan(db, plan_id, user.household_id))


@app.post("/assistant/plans/{plan_id}/approve")
def approve_plan(plan_id: int, body: ApproveRequest = ApproveRequest(),
                 user: User = Depends(require_role("caregiver")), db: Session = Depends(get_db)):
    return assistant.approve_plan(db, user, plan_id, body.acknowledged)


@app.post("/assistant/plans/{plan_id}/reject")
def reject_plan(plan_id: int, user: User = Depends(require_role("caregiver")),
                db: Session = Depends(get_db)):
    return assistant.reject_plan(db, user, plan_id)


@app.get("/alerts")
def alerts(user: User = Depends(require_role("caregiver")), db: Session = Depends(get_db)):
    """What the caregiver should look at: missed doses, medicines often missed, low stock."""
    return services.get_alerts(db, user.household_id)


@app.get("/stats/adherence")
def adherence(days: int = Query(7, ge=1, le=90), user: User = Depends(require_role("caregiver")),
              db: Session = Depends(get_db)):
    services.mark_missed(db, user.household_id)  # make sure late doses are counted
    return services.adherence(db, user.household_id, days)


# ---------- Web screens (plain HTML, CSS and JavaScript in backend/web) ----------

# Windows can guess the wrong type for these files, so we say it ourselves
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")

WEB_DIR = Path(__file__).resolve().parent.parent / "web"


class WebFiles(StaticFiles):
    """Serves the web folder. Pages are always re-checked, and may only load files from this server."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"  # so a phone never shows an old screen
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'")
        return response


@app.get("/", include_in_schema=False)
def open_app():
    return RedirectResponse("/app/index.html")


app.mount("/app", WebFiles(directory=WEB_DIR, html=True), name="web")
