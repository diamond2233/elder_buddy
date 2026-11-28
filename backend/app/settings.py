"""Settings that come from the environment (the .env file in development).

ENV=production turns on the stricter rules:
  - the server refuses to start without a real SECRET_KEY
  - CORS only allows the origins listed in ALLOWED_ORIGINS
"""
import os

from dotenv import load_dotenv

load_dotenv()  # reads the .env file in the project root, if there is one

# The unsafe key used in development when SECRET_KEY is not set
DEV_SECRET_KEY = "dev-only-secret-key-please-set-your-own-in-env"


def check_secret_key(env, secret):
    """Return the key to use. In production a missing or default key is an error (the server will not start)."""
    if not secret or secret == DEV_SECRET_KEY:
        if env == "production":
            raise RuntimeError(
                "Refusing to start: ENV=production but SECRET_KEY is missing or is the development default. "
                "Set SECRET_KEY to a long random text (for example: python -c \"import secrets; print(secrets.token_urlsafe(48))\")."
            )
        print("WARNING: SECRET_KEY is not set in .env. Using an unsafe development key.")
        return DEV_SECRET_KEY
    return secret


def cors_origins(is_production, allowed_origins):
    """Which websites may call the API from a browser.
    Development: everyone ("*"). Production: only the listed origins; an empty list = same-origin only."""
    if is_production:
        return list(allowed_origins)
    return ["*"]


ENV = (os.getenv("ENV") or "development").strip().lower()
IS_PRODUCTION = ENV == "production"
SECRET_KEY = check_secret_key(ENV, os.getenv("SECRET_KEY"))
# "https://a.example.com, https://b.example.com" -> ["https://a.example.com", "https://b.example.com"]
ALLOWED_ORIGINS = [o.strip() for o in (os.getenv("ALLOWED_ORIGINS") or "").split(",") if o.strip()]
