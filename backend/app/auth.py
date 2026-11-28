import hashlib
import hmac
import os
import threading
import time
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import Depends, HTTPException
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .database import get_db
from .models import User
from .settings import SECRET_KEY  # the key that signs login tokens (from .env; production refuses a weak one)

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


# ---------- Login rate limit ----------

class LoginLimiter:
    """Slows down PIN guessing. After 5 failed logins within 60 seconds, that user name is blocked
    from that address until the minute is over. A successful login clears the count.
    It lives in memory: it resets when the server restarts, and each server copy counts on its own."""

    MAX_FAILURES = 5
    WINDOW_SECONDS = 60

    def __init__(self, clock=time.monotonic):
        self.clock = clock  # (a test can replace this to move time forward)
        self._failures = {}  # (address, lowercased name) -> times of recent failures
        self._lock = threading.Lock()

    def _recent(self, key):
        """The failures of this key in the last minute (and forget older ones)."""
        cutoff = self.clock() - self.WINDOW_SECONDS
        recent = [t for t in self._failures.get(key, []) if t > cutoff]
        if recent:
            self._failures[key] = recent
        else:
            self._failures.pop(key, None)
        return recent

    @staticmethod
    def _key(address, name):
        return (address, name.strip().lower())

    def check(self, address, name):
        """Call BEFORE checking the PIN. Raises 429 if this user name was tried wrongly too often."""
        with self._lock:
            if len(self._recent(self._key(address, name))) >= self.MAX_FAILURES:
                raise HTTPException(429, "Too many tries. Please wait a minute.", headers={"Retry-After": str(self.WINDOW_SECONDS)})

    def record_failure(self, address, name):
        with self._lock:
            key = self._key(address, name)
            self._recent(key)
            self._failures.setdefault(key, []).append(self.clock())

    def reset(self, address, name):
        """A good login: start counting from zero again."""
        with self._lock:
            self._failures.pop(self._key(address, name), None)

    def clear(self):
        with self._lock:
            self._failures.clear()


login_limiter = LoginLimiter()
# Sign-up: at most 5 tries a minute from one address. Every try counts (not only failures).
register_limiter = LoginLimiter()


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
