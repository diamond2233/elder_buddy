import hashlib
import hmac
import os
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import Depends, HTTPException
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .database import get_db  # importing this also loads the .env file
from .models import User

# Secret used to sign login tokens. Real one comes from .env
SECRET_KEY = os.getenv("SECRET_KEY")
if not SECRET_KEY:
    print("WARNING: SECRET_KEY is not set in .env. Using an unsafe development key.")
    SECRET_KEY = "dev-only-secret-key-please-set-your-own-in-env"

ALGORITHM = "HS256"
TOKEN_HOURS = 12

# Tells /docs where to log in (gives us the Authorize button)
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="auth/token")


# ---------- PIN hashing (standard library only) ----------

def hash_pin(pin: str) -> str:
    """Return 'salt$hash'. A random salt makes equal PINs look different."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode(), salt, 200_000)
    return salt.hex() + "$" + digest.hex()


def verify_pin(pin: str, stored: str) -> bool:
    salt_hex, digest_hex = stored.split("$")
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt_hex), 200_000)
    return hmac.compare_digest(digest.hex(), digest_hex)


# ---------- Login and tokens ----------

def authenticate(db: Session, name: str, pin: str):
    """Find the user with this name and PIN. Returns None if wrong."""
    users = db.scalars(select(User).where(func.lower(User.name) == name.strip().lower()))
    for user in users:
        if verify_pin(pin, user.pin_hash):
            return user
    return None


def create_token(user: User) -> str:
    """A signed token holding the user id and role, valid for 12 hours."""
    expires = datetime.now(timezone.utc) + timedelta(hours=TOKEN_HOURS)
    payload = {"sub": str(user.id), "role": user.role, "exp": expires}
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


# ---------- Who is calling? ----------

def get_current_user(token: str = Depends(oauth2_scheme), db: Session = Depends(get_db)) -> User:
    """Read the token from the request and load that user."""
    problem = HTTPException(401, "Please log in again", headers={"WWW-Authenticate": "Bearer"})
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        user = db.get(User, int(payload["sub"]))
    except (jwt.PyJWTError, KeyError, ValueError):
        raise problem
    if user is None:
        raise problem
    return user


def require_role(role: str):
    """Use as Depends(require_role("caregiver")) to limit a route to one role."""
    def check(user: User = Depends(get_current_user)) -> User:
        if user.role != role:
            raise HTTPException(403, f"Only a {role} can do this")
        return user
    return check
