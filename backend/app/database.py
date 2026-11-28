import os

from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, sessionmaker

# Read settings from the .env file (if there is one)
load_dotenv()

# SQLite file for development; set DATABASE_URL to a PostgreSQL address later
DATABASE_URL = os.getenv("DATABASE_URL") or "sqlite:///./saathi.db"

# SQLite needs this flag because FastAPI uses several threads
connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(DATABASE_URL, connect_args=connect_args)
SessionLocal = sessionmaker(bind=engine)


class Base(DeclarativeBase):
    """All tables inherit from this."""


def get_db():
    """Give each request its own database session, and close it afterwards."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
