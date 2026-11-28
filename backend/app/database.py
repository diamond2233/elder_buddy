import os

from dotenv import load_dotenv
from sqlalchemy import create_engine, inspect, text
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


def add_missing_columns(db_engine=None):
    """A tiny migration: add columns that an older database does not have yet.
    Safe to run on every start: it does nothing when the column is already there.
    (create_all makes new tables, but it never changes a table that already exists.)"""
    db_engine = db_engine or engine
    if "medicines" not in inspect(db_engine).get_table_names():
        return  # a brand new database: create_all makes the table with every column
    columns = {c["name"] for c in inspect(db_engine).get_columns("medicines")}
    if "as_needed" not in columns:
        # FALSE works on SQLite and on PostgreSQL (PostgreSQL does not accept DEFAULT 0 for a boolean)
        with db_engine.begin() as connection:
            connection.execute(text("ALTER TABLE medicines ADD COLUMN as_needed BOOLEAN DEFAULT FALSE"))


def get_db():
    """Give each request its own database session, and close it afterwards."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
