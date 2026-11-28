import os

from dotenv import load_dotenv
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import DeclarativeBase, sessionmaker

# Read settings from the .env file (if there is one)
load_dotenv()

DEFAULT_URL = "sqlite:///./saathi.db"  # a SQLite file for development


def normalize_database_url(url):
    """Make a DATABASE_URL that SQLAlchemy understands.
    Neon and Render give 'postgres://...' or 'postgresql://...'. We use the psycopg 3 driver,
    so both become 'postgresql+psycopg://...'. Everything after (like ?sslmode=require) is kept."""
    url = (url or "").strip().strip('"').strip("'")
    if not url:
        return DEFAULT_URL
    for start in ("postgres://", "postgresql://"):
        if url.startswith(start):
            return "postgresql+psycopg://" + url[len(start):]
    return url  # SQLite, or a URL that already names its driver


def make_engine(url):
    if url.startswith("sqlite"):
        # SQLite needs this flag because FastAPI uses several threads
        return create_engine(url, connect_args={"check_same_thread": False})
    # PostgreSQL: check a connection is alive before using it (a free database may have gone to sleep),
    # and do not keep very old connections
    return create_engine(url, pool_pre_ping=True, pool_recycle=300)


DATABASE_URL = normalize_database_url(os.getenv("DATABASE_URL"))
engine = make_engine(DATABASE_URL)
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


# Indexes make the common questions fast: "the doses of this medicine today",
# "the medicines of this household", and so on. IF NOT EXISTS works on SQLite and PostgreSQL.
INDEXES = {
    "dose_logs": "CREATE INDEX IF NOT EXISTS ix_dose_logs_medicine_scheduled ON dose_logs (medicine_id, scheduled_for)",
    "medicines": "CREATE INDEX IF NOT EXISTS ix_medicines_household_active ON medicines (household_id, active)",
    "users": "CREATE INDEX IF NOT EXISTS ix_users_household ON users (household_id)",
    "schedule_times": "CREATE INDEX IF NOT EXISTS ix_schedule_times_medicine ON schedule_times (medicine_id)",
    "ai_plans": "CREATE INDEX IF NOT EXISTS ix_ai_plans_household_status ON ai_plans (household_id, status)",
}


def create_indexes(db_engine=None):
    """Create the indexes (safe to run on every start)."""
    db_engine = db_engine or engine
    tables = set(inspect(db_engine).get_table_names())
    with db_engine.begin() as connection:
        for table, sql in INDEXES.items():
            if table in tables:
                connection.execute(text(sql))


def get_db():
    """Give each request its own database session, and close it afterwards."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
