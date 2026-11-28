"""Tests for the web screens: files are served, the code is safe, and the demo history works."""
import re
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import services
from app.main import app
from app.models import DoseLog
from seed import add_history, seed
# Shared database fixtures from the first test file
from test_core import db  # noqa: F401

WEB = Path(__file__).resolve().parent.parent / "web"
PAGES = ["index", "login", "today", "medicines", "assistant", "dashboard"]
SCRIPTS = ["common", "today", "medicines", "assistant", "dashboard"]
ALL_FILES = [f"{p}.html" for p in PAGES] + ["css/app.css"] + [f"js/{s}.js" for s in SCRIPTS]

web = TestClient(app)  # static files need no database


# ---------- Files are served ----------

@pytest.mark.parametrize("path", ALL_FILES)
def test_web_file_is_served(path):
    r = web.get("/app/" + path)
    assert r.status_code == 200, path
    assert len(r.content) > 100


def test_correct_content_types():
    assert web.get("/app/css/app.css").headers["content-type"].startswith("text/css")
    assert "javascript" in web.get("/app/js/common.js").headers["content-type"]
    assert web.get("/app/today.html").headers["content-type"].startswith("text/html")


def test_root_redirects_to_the_app():
    r = web.get("/", follow_redirects=False)
    assert r.status_code in (301, 302, 307, 308)
    assert r.headers["location"] == "/app/index.html"
    assert web.get("/").status_code == 200  # and following it works


def test_pages_are_not_cached_and_have_a_security_policy():
    headers = web.get("/app/today.html").headers
    assert headers["cache-control"] == "no-cache"
    assert "default-src 'self'" in headers["content-security-policy"]


def test_api_still_works_next_to_the_web_files():
    assert web.get("/health").json() == {"status": "ok", "app": "Saathi"}


# ---------- The code follows the rules ----------

def test_javascript_has_no_syntax_errors():
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    for script in WEB.glob("js/*.js"):
        result = subprocess.run([node, "--check", str(script)], capture_output=True, text=True)
        assert result.returncode == 0, f"{script.name}: {result.stderr}"


def test_no_unsafe_html_building():
    # API data must never go into the page as HTML: only textContent / text nodes
    for script in WEB.glob("js/*.js"):
        code = script.read_text(encoding="utf-8")
        for bad in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("):
            assert bad not in code, f"{script.name} uses {bad}"


def test_nothing_is_loaded_from_the_internet():
    for path in ALL_FILES:
        text = (WEB / path).read_text(encoding="utf-8")
        assert not re.search(r"https?://", text), f"{path} mentions an internet address"
        assert "@import" not in text and "<link rel=\"preconnect\"" not in text


def test_pages_can_be_zoomed_and_have_the_basics():
    for page in PAGES:
        html = (WEB / f"{page}.html").read_text(encoding="utf-8")
        assert 'name="viewport"' in html and "initial-scale=1" in html
        assert "user-scalable" not in html and "maximum-scale" not in html  # never block zoom
        assert 'lang="en"' in html and "<title>" in html


def test_text_and_buttons_are_big_enough():
    css = (WEB / "css/app.css").read_text(encoding="utf-8")
    assert "font-size: 1.125rem" in css           # body text 18px
    assert re.search(r"\.btn \{[^}]*min-height: 56px", css)  # buttons 56px tall
    assert re.search(r"\.btn \{[^}]*width: 100%", css)       # and full width
    assert 'data-theme="dark"' in css and "prefers-color-scheme: dark" in css
    assert "max-width: 560px" in css


def test_phone_app_hooks_exist():
    common = (WEB / "js/common.js").read_text(encoding="utf-8")
    assert "setTheme" in common and "setToken" in common and '"saathi_token"' in common


# ---------- Demo history for the dashboard ----------

def test_history_is_added_once_and_looks_real(db):
    seed(db)
    first = add_history(db)
    assert first == 7 * 3  # 3 doses a day for 7 days
    assert add_history(db) == 0  # safe to run twice
    statuses = {d.status for d in db.scalars(select(DoseLog))}
    assert statuses == {"taken", "missed", "skipped"}

    from app.models import Household
    house = db.scalar(select(Household))
    result = services.adherence(db, house.id, days=7)
    assert 50 <= result["overall"]["percent"] <= 95  # mostly taken, not perfect
    assert sum(1 for d in result["days"] if d["percent"] is not None) >= 6  # real bars
