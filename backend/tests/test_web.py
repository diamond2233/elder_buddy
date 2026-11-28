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


# ---------- Phone app (embed mode and the files in mobile/) ----------

MOBILE = WEB.parent.parent / "mobile"


def test_embed_mode_hides_the_web_bars_and_talks_to_the_app():
    common = (WEB / "js/common.js").read_text(encoding="utf-8")
    css = (WEB / "css/app.css").read_text(encoding="utf-8")
    assert "embed=1" in common and '"saathi_embed"' in common          # remembered for the session
    assert "ReactNativeWebView.postMessage" in common
    assert '{ type: "unauthorized" }' in common and '{ type: "navigate", to: page }' in common
    assert "if (!embed)" in common                                       # top bar and menu are skipped
    # The bars are hidden ONLY in embed mode, so a laptop browser still shows them
    assert re.search(r':root\[data-embed="1"\] \.topbar,\s*:root\[data-embed="1"\] \.bottomnav \{ display: none; \}', css)
    assert not re.search(r"^\.(topbar|bottomnav)[^{]*\{[^}]*display: none", css, re.M)
    # No page jumps that would stay inside the WebView
    dashboard = (WEB / "js/dashboard.js").read_text(encoding="utf-8")
    assert "location.replace" not in dashboard and 'Saathi.go("today"' in dashboard


def test_phone_app_files_exist_and_settings_are_right():
    import json
    for name in ["App.js", "src/config.js", "src/storage.js", "src/api.js", "src/theme.js",
                 "src/screens/LoginScreen.js", "src/screens/WebScreen.js", "src/screens/ProfileScreen.js",
                 "src/notifications.js", "src/sync.js", "src/screens/LockScreen.js",
                 "src/connectivity.js", "src/speech.js", "src/screens/OfflineTodayScreen.js"]:
        assert (MOBILE / name).is_file(), name
    expo = json.loads((MOBILE / "app.json").read_text(encoding="utf-8"))["expo"]
    assert expo["name"] == "Saathi" and expo["slug"] == "saathi"
    assert expo["userInterfaceStyle"] == "automatic"
    assert expo["android"]["package"] == "com.saathi.app"


def test_phone_app_and_web_pages_agree_on_messages_and_keys():
    web_js = (WEB / "js/common.js").read_text(encoding="utf-8")
    screen = (MOBILE / "src/screens/WebScreen.js").read_text(encoding="utf-8")
    for word in ('unauthorized', 'navigate', 'saathi_token', 'saathi_theme'):
        assert word in web_js and word in screen, word
    for tab in ("dashboard", "today", "medicines", "assistant"):
        assert f"{tab}.html" in web_js or tab in web_js
    assert "embed=1" in screen and "pullToRefreshEnabled" in screen
    assert "onShouldStartLoadWithRequest" in screen  # only the server's own pages are allowed


def _hex_values(block, key_pattern):
    return {m.group(1): m.group(2).lower() for m in re.finditer(key_pattern, block)}


def test_phone_colours_match_the_web_css_exactly():
    css = (WEB / "css/app.css").read_text(encoding="utf-8")
    theme = (MOBILE / "src/theme.js").read_text(encoding="utf-8")
    light_css = _hex_values(re.search(r"^:root \{(.*?)\}", css, re.S | re.M).group(1), r"--([\w-]+):\s*(#[0-9a-fA-F]{6})")
    dark_css = _hex_values(re.search(r':root\[data-theme="dark"\] \{(.*?)\}', css, re.S).group(1), r"--([\w-]+):\s*(#[0-9a-fA-F]{6})")
    # css variable name -> name used in theme.js
    names = {"bg": "bg", "card": "card", "border": "border", "text": "text", "muted": "muted",
             "accent": "accent", "accent-text": "accentText", "accent-soft": "accentSoft",
             "danger": "danger", "danger-soft": "dangerSoft", "warn": "warn", "warn-soft": "warnSoft"}
    for const, wanted in (("LIGHT", light_css), ("DARK", dark_css)):
        block = re.search(const + r"\s*=\s*\{(.*?)\}", theme, re.S).group(1)
        got = _hex_values(block, r"(\w+):\s*\"(#[0-9a-fA-F]{6})\"")
        for css_name, js_name in names.items():
            assert got[js_name] == wanted[css_name], f"{const}.{js_name}: phone {got[js_name]} vs web {wanted[css_name]}"


def test_phone_build_folders_and_secrets_are_not_committed():
    import subprocess
    root = WEB.parent.parent
    for path in ("mobile/node_modules/x", "mobile/.expo/x", "mobile/dist/x", ".env"):
        result = subprocess.run(["git", "check-ignore", "-q", path], cwd=root)
        assert result.returncode == 0, f"{path} is not git-ignored"


# ---------- P5: data_changed message, fingerprint lock, dose reminders ----------

def test_web_pages_tell_the_app_when_data_changes():
    common = (WEB / "js/common.js").read_text(encoding="utf-8")
    # Sent after a successful call that is not a GET, and only inside the app
    assert 'embed && (opt.method || "GET").toUpperCase() !== "GET") postToApp({ type: "data_changed" })' in common
    # ...and only after the error check, so a failed call sends nothing
    assert common.index("throw new ApiError(messageFor") < common.index('type: "data_changed"')
    screen = (MOBILE / "src/screens/WebScreen.js").read_text(encoding="utf-8")
    assert 'message.type === "data_changed"' in screen and "refreshReminders()" in screen


def test_phone_settings_and_native_config():
    import json
    config = (MOBILE / "src/config.js").read_text(encoding="utf-8")
    assert "export const LOCK_AFTER_SECONDS = 30;" in config
    expo = json.loads((MOBILE / "app.json").read_text(encoding="utf-8"))["expo"]
    notifications_plugin = [p for p in expo["plugins"] if isinstance(p, list) and p[0] == "expo-notifications"]
    assert notifications_plugin and notifications_plugin[0][1]["color"] == "#0f766e"  # the teal
    packages = json.loads((MOBILE / "package.json").read_text(encoding="utf-8"))["dependencies"]
    assert "expo-notifications" in packages and "expo-local-authentication" in packages


def test_reminders_use_the_current_expo_apis():
    notes = (MOBILE / "src/notifications.js").read_text(encoding="utf-8")
    assert "shouldShowBanner: true" in notes and "shouldShowList: true" in notes
    assert "shouldShowAlert" not in notes                          # the old, deprecated name
    assert "AndroidImportance.HIGH" in notes and 'CHANNEL_ID = "doses"' in notes
    assert "SchedulableTriggerInputTypes.DATE" in notes and "trigger.channelId = CHANNEL_ID" in notes
    # the channel is made BEFORE the permission question (Android 13 needs that)
    assert notes.index("await ensureChannel();", notes.index("export async function askPermission")) < notes.index("requestPermissionsAsync")
    sync = (MOBILE / "src/sync.js").read_text(encoding="utf-8")
    for text in ('"dose-"', '"nudge-"', "saveCache", "cancelOurs", "scheduleAll", "REMINDER_FOLLOWUP_MINUTES"):
        assert text in sync, text


def test_fingerprint_lock_rules():
    lock = (MOBILE / "src/screens/LockScreen.js").read_text(encoding="utf-8")
    assert "hasHardwareAsync" in lock and "isEnrolledAsync" in lock and "authenticateAsync" in lock
    assert "Saathi is locked" in lock and "Unlock with fingerprint" in lock and "Use my PIN instead" in lock
    assert "login(name, pin)" in lock                               # the PIN is checked with POST /auth/token
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert 'user.role === "caregiver" && enabled' in app            # elders are never locked
    assert "LOCK_AFTER_SECONDS" in app and 'status === "loggedOut") return <LoginScreen />' in app
    assert app.index('status === "loggedOut"') < app.index("if (locked)")  # never locked on the login screen


def test_the_pin_is_never_saved_on_the_phone():
    for name in ("storage.js", "App.js", "screens/LockScreen.js", "screens/LoginScreen.js", "sync.js"):
        code = (MOBILE / "src" / name if name != "App.js" else MOBILE / "App.js").read_text(encoding="utf-8")
        assert not re.search(r"(AsyncStorage|SecureStore)\.\w+\([^)]*\bpin\b", code, re.I), name
        assert not re.search(r"saathi_\w*pin", code, re.I), name


def test_reminder_logic_works():
    # Runs mobile/src/sync.js (buildReminders) in Node with the phone libraries stubbed out
    import subprocess
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    script = Path(__file__).resolve().parent / "phone_logic_check.mjs"
    result = subprocess.run([node, "--no-warnings", str(script)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "phone logic ok" in result.stdout


# ---------- P5 fix: the notification channel must never crash the app ----------

def test_notification_channel_is_minimal_and_failures_are_caught():
    notes = (MOBILE / "src/notifications.js").read_text(encoding="utf-8")
    call = re.search(r"setNotificationChannelAsync\(CHANNEL_ID, \{(.*?)\}\)", notes, re.S).group(1)
    # only the two required options (name, importance)
    assert re.findall(r"(\w+):", call) == ["name", "importance"], call
    for risky in ("sound", "audioAttributes", "bypassDnd", "lockscreenVisibility", "vibrationPattern", "lightColor", "null"):
        assert risky not in call, risky
    # Expo Go is detected with expo-constants, and the real dependency is declared
    assert 'Constants.executionEnvironment === "storeClient"' in notes
    import json
    assert "expo-constants" in json.loads((MOBILE / "package.json").read_text(encoding="utf-8"))["dependencies"]
    # Every function that calls expo-notifications has a catch, so it cannot reject
    for chunk in re.split(r"\n(?=export (?:async )?function |async function |function )", notes):
        if "await Notifications." in chunk or "Notifications.add" in chunk:
            assert "catch (error)" in chunk, chunk.splitlines()[0]
    sync = (MOBILE / "src/sync.js").read_text(encoding="utf-8")
    assert ".catch((error)" in sync and "saveCache" in sync


def test_notifications_never_crash_even_when_expo_notifications_fails():
    # Runs the real notifications.js in Node against a fake expo-notifications that fails like Expo Go did
    import subprocess
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    script = Path(__file__).resolve().parent / "phone_notifications_check.mjs"
    result = subprocess.run([node, "--no-warnings", str(script)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert "notification safety ok" in result.stdout


# ---------- P6: offline mode, read aloud, tab bar, notification tap ----------

def test_web_pages_have_a_read_aloud_button():
    common = (WEB / "js/common.js").read_text(encoding="utf-8")
    assert 'button("Read aloud"' in common and "readAloudButton" in common
    assert 'postToApp({ type: "speak", text: text })' in common          # inside the app: the app speaks
    assert "window.speechSynthesis" in common and '"en-IN"' in common    # in a browser: the browser's voice
    # the button is on the Today screen and on the Ask Saathi plan, and reads built text (not the screen)
    today = (WEB / "js/today.js").read_text(encoding="utf-8")
    assistant = (WEB / "js/assistant.js").read_text(encoding="utf-8")
    assert "Saathi.readAloudButton" in today and "Saathi.speech.today(todaysDoses)" in today
    assert "Saathi.readAloudButton" in assistant and "Saathi.speech.plan(plan)" in assistant
    for script in (today, assistant, common):
        assert "innerText" not in script and "textContent;" not in script.replace("text = ", "")  # never reads the screen
    # and the files really are served
    assert "Read aloud" in web.get("/app/js/common.js").text
    assert "readAloudButton" in web.get("/app/js/today.js").text


def test_the_app_speaks_what_the_web_pages_ask():
    screen = (MOBILE / "src/screens/WebScreen.js").read_text(encoding="utf-8")
    assert 'message.type === "speak"' in screen and "speech.toggle(" in screen
    assert "speech.stop()" in screen                                      # stops when leaving the screen
    speech = (MOBILE / "src/speech.js").read_text(encoding="utf-8")
    assert '"en-IN"' in speech and "Speech.stop()" in speech and "getAvailableVoicesAsync" in speech
    offline = (MOBILE / "src/screens/OfflineTodayScreen.js").read_text(encoding="utf-8")
    assert "Read aloud" in offline and "Stop reading" in offline and "speech.stop()" in offline


def test_offline_mode_pieces_are_in_place():
    connectivity = (MOBILE / "src/connectivity.js").read_text(encoding="utf-8")
    assert "export function useOnline" in connectivity and "export async function isServerReachable" in connectivity
    assert "net.isConnected === false" in connectivity
    assert "isInternetReachable" not in connectivity.replace("not enough", "")  # a LAN-only server must still count as online
    api = (MOBILE / "src/api.js").read_text(encoding="utf-8")
    assert re.search(r'health\(serverUrl, timeoutMs = 5000\)', api) and 'timeoutMs: timeoutMs' in api  # no answer in time = unreachable
    offline = (MOBILE / "src/screens/OfflineTodayScreen.js").read_text(encoding="utf-8")
    for text in ("No connection. Showing your saved schedule from",
                 "No saved schedule for today.", "Connect to refresh.",
                 "Saved on this phone. Will sync when the connection is back.",
                 "This screen needs a connection. Your Today schedule still works offline.",
                 "Open Today", "isToday(saved.savedAt)"):
        assert text in offline, text
    screen = (MOBILE / "src/screens/WebScreen.js").read_text(encoding="utf-8")
    assert "!online || failed" in screen
    for kind in ('kind === "today"', 'kind === "medicines"', "NeedsConnection"):
        assert kind in screen, kind
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert "syncQueue(t)" in app and "Synced " in app and "connectivity.subscribe" in app
    assert app.count("sendQueue()") >= 3                                  # start/login, connection back, foreground


def test_tab_bar_uses_icons_and_short_labels():
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert 'from "@expo/vector-icons"' in app and "<Ionicons" in app
    for label in ('label: "Home"', 'label: "Today"', 'label: "Meds"', 'label: "Ask"'):
        assert label in app, label
    # headers keep the full names
    for title in ('title: "Dashboard"', 'title: "Medicines"', 'title: "Ask Saathi"'):
        assert title in app, title
    assert not re.search("[\U0001F300-\U0001FAFF\u2600-\u27BF]", app), "no emoji icons"
    import json
    assert "@expo/vector-icons" in json.loads((MOBILE / "package.json").read_text(encoding="utf-8"))["dependencies"]


def test_notification_tap_is_registered_once_and_remembered_for_later():
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert app.count("notifications.onReminderTap(") == 1                 # registered once, at start
    assert "openedByReminder()" in app and 'navigationRef.navigate("Today")' in app
    assert "pendingTab.current = \"Today\"" in app and "initialRouteName={start}" in app   # kept while locked / starting
    assert app.count("console.warn(\"Saathi:") >= 6                       # logs at each step
    notes = (MOBILE / "src/notifications.js").read_text(encoding="utf-8")
    assert "getLastNotificationResponseAsync" in notes and 'data.screen === "Today"' in notes


# ---------- P6 fix: reliable offline detection ----------

def test_heartbeat_settings_and_rules():
    config = (MOBILE / "src/config.js").read_text(encoding="utf-8")
    assert "HEARTBEAT_EVERY_MS = 10000" in config                         # every 10 seconds
    assert "HEALTH_TIMEOUT_MS = 4000" in config                           # 4 second limit
    assert "FAILS_BEFORE_OFFLINE = 2" in config                           # 2 failures in a row = offline
    connectivity = (MOBILE / "src/connectivity.js").read_text(encoding="utf-8")
    assert "health(await getServerUrl(), settings.timeoutMs)" in connectivity
    assert "setInterval(checkNow, settings.everyMs)" in connectivity       # always, not only while offline
    assert "AppState.addEventListener" in connectivity and "stopBeating" in connectivity   # foreground only
    assert "export function markOffline" in connectivity                   # a failed page goes offline at once
    # every change is logged, with the reason
    assert 'console.warn("Saathi: connection "' in connectivity
    assert "server check failed (" in connectivity


def test_every_tab_checks_the_connection_and_shows_the_offline_strip():
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert "screenListeners" in app and "connectivity.checkNow()" in app   # on every tab focus
    offline = (MOBILE / "src/screens/OfflineTodayScreen.js").read_text(encoding="utf-8")
    assert "export function OfflineStrip" in offline and "No connection" in offline
    for name in ("WebScreen.js", "ProfileScreen.js"):                       # all five tabs (4 web + Profile)
        assert "<OfflineStrip />" in (MOBILE / "src/screens" / name).read_text(encoding="utf-8"), name


def test_a_failed_page_load_means_offline_at_once():
    screen = (MOBILE / "src/screens/WebScreen.js").read_text(encoding="utf-8")
    assert 'markOffline("the page could not load: "' in screen              # onError
    assert "if (status >= 500) markOffline(" in screen                      # onHttpError, server errors
    # the page loads again by itself when the connection comes back
    assert "if (online && failed) tryAgain();" in screen


# ---------- P7: as-needed medicines, alerts and refill (web + phone) ----------

def test_web_screens_for_as_needed_and_alerts():
    medicines = (WEB / "js/medicines.js").read_text(encoding="utf-8")
    assert "Only when needed (no reminders)" in medicines
    assert "timesBox.hidden = neededIn.checked" in medicines               # the times are hidden when ticked
    assert 'badge("When needed"' in medicines and "Saathi.lastTakenText(m.last_taken_at)" in medicines
    assert "as_needed: neededIn.checked" in medicines and "neededIn.checked ? [] : times" in medicines
    today = (WEB / "js/today.js").read_text(encoding="utf-8")
    assert '"When needed"' in today and '"I took one"' in today and "/took-one" in today and '"Saved"' in today
    dashboard = (WEB / "js/dashboard.js").read_text(encoding="utf-8")
    for text in ('"Needs attention"', 'api("/alerts")', "Nothing needs attention.", '["Missed", "bad"]',
                 '["Refill", "warn"]', '["Often missed", "warn"]', '"Mark as taken"', '"I refilled"',
                 "How many tablets did you add?", "/refill", "setInterval(function () { if (!document.hidden) refreshAll(); }, 15000)",
                 "visibilitychange"):
        assert text in dashboard, text
    # "Often missed" gets no button: only missed and refill alerts add one
    assert dashboard.count("parts.push(") == 2
    assistant = (WEB / "js/assistant.js").read_text(encoding="utf-8")
    assert "Only when needed. No reminders." in assistant and "item.as_needed" in assistant


def test_phone_alerts_polling_and_badge():
    config = (MOBILE / "src/config.js").read_text(encoding="utf-8")
    assert "ALERT_POLL_MS = 30000" in config
    alerts = (MOBILE / "src/alerts.js").read_text(encoding="utf-8")
    assert 'getJson("/alerts", token)' in alerts and "AppState.addEventListener" in alerts and "isOnline()" in alerts
    assert "notifications.notifyNow(" in alerts and "getSeenAlerts" in alerts and "saveSeenAlerts" in alerts
    app = (MOBILE / "App.js").read_text(encoding="utf-8")
    assert 'me.role === "caregiver"' in app and "startAlertPolling({" in app   # caregivers only
    assert "tabBarBadge:" in app and "alertCount" in app                      # the number on the Home tab
    assert "clearSeenAlerts()" in app                                         # forgotten on logout
    notes = (MOBILE / "src/notifications.js").read_text(encoding="utf-8")
    assert "export async function notifyNow" in notes and "catch (error)" in notes.split("export async function notifyNow")[1].split("export ")[0]


def test_phone_skips_as_needed_medicines():
    sync = (MOBILE / "src/sync.js").read_text(encoding="utf-8")
    assert "if (med.as_needed) continue;" in sync                           # no reminders
    offline = (MOBILE / "src/screens/OfflineTodayScreen.js").read_text(encoding="utf-8")
    assert 'label="When needed"' in offline and "m.as_needed" in offline    # offline Meds shows the badge
