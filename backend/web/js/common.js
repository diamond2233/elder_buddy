/* Saathi shared code. Plain JavaScript, no libraries.
   Every page loads this file first. It gives each page:
     - el(): builds page elements safely (text is never turned into HTML)
     - api(): talks to the backend and handles login and errors
     - theme, top bar, bottom menu, and the login / home logic
   The phone app can call window.Saathi.setToken(...) and window.Saathi.setTheme(...). */
(function () {
  "use strict";

  const TOKEN_KEY = "saathi_token";   // where the login token is kept
  const THEME_KEY = "saathi_theme";
  const ME_KEY = "saathi_me";         // cached copy of /me for this tab
  const EMBED_KEY = "saathi_embed";   // "1" when the page is shown inside the phone app

  // ---------- Browser storage (can fail in private mode, so always wrapped) ----------

  function read(kind, key) {
    try { return (kind === "session" ? window.sessionStorage : window.localStorage).getItem(key); }
    catch (e) { return null; }
  }

  function write(kind, key, value) {
    try {
      const store = kind === "session" ? window.sessionStorage : window.localStorage;
      if (value === null || value === undefined) store.removeItem(key); else store.setItem(key, value);
    } catch (e) { /* storage not available: ignore */ }
  }

  // ---------- Embed mode: the page is shown inside the phone app (WebView) ----------
  // The app opens pages like ".../today.html?embed=1". We remember that for the session,
  // hide the web top bar and menu (the app has its own), and talk to the app with messages.

  try { if (/[?&]embed=1(&|$)/.test(location.search)) write("session", EMBED_KEY, "1"); } catch (e) { /* ignore */ }
  const embed = read("session", EMBED_KEY) === "1";
  if (embed) document.documentElement.setAttribute("data-embed", "1");  // the CSS hides the bars

  // Send a message to the phone app. Returns false when there is no app around (a normal browser).
  function postToApp(message) {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify(message));
      return true;
    }
    return false;
  }

  // Go to another screen: "today", "medicines", "assistant" or "dashboard".
  // In the app we ask it to switch tabs; in a browser we just open the page.
  function go(page, replace) {
    if (embed) postToApp({ type: "navigate", to: page });
    else if (replace) location.replace(page + ".html");
    else location.href = page + ".html";
  }

  // In the app, links to other screens must not open inside the WebView: ask the app to switch tabs
  document.addEventListener("click", function (event) {
    if (!embed || !event.target.closest) return;
    const link = event.target.closest("a[href]");
    const match = link && /^(dashboard|today|medicines|assistant)\.html(\?.*)?$/.exec(link.getAttribute("href"));
    if (match) {
      event.preventDefault();
      go(match[1]);
    }
  }, true);

  // "Last taken 10:30 AM" (or "Last taken 27 Nov, 10:30 AM" if it was not today)
  function lastTakenText(iso) {
    const when = new Date(iso);
    const now = new Date();
    const clock = formatTime(String(when.getHours()).padStart(2, "0") + ":" + String(when.getMinutes()).padStart(2, "0"));
    const today = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate();
    return "Last taken " + (today ? "" : when.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + ", ") + clock;
  }

  // ---------- Read aloud ----------
  // Inside the app we ask the app to speak (it has the phone's voice). In a browser we use the
  // browser's own voice when it has one. Tapping the button again stops the voice.

  function canSpeak() {
    return embed || !!window.speechSynthesis;
  }

  function speak(text) {
    if (embed) {
      postToApp({ type: "speak", text: text });
      return;
    }
    if (!window.speechSynthesis) return;
    if (window.speechSynthesis.speaking) {  // already reading: stop
      window.speechSynthesis.cancel();
      return;
    }
    const voice = new window.SpeechSynthesisUtterance(text);
    voice.lang = "en-IN";  // the browser uses another voice if it has no Indian English
    window.speechSynthesis.speak(voice);
  }

  // Reading stops when you leave the page
  window.addEventListener("pagehide", function () {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  });

  const SPEECH_STATUS = { taken: "taken", skipped: "skipped", missed: "missed", pending: "not taken yet" };

  // What "Read aloud" says on the Today screen. Built from the data, never by reading the screen.
  function speechForToday(doses) {
    if (!doses.length) return "You have no medicines today.";
    const parts = ["You have " + doses.length + (doses.length === 1 ? " medicine" : " medicines") + " today."];
    doses.forEach(function (d) {
      const name = [d.medicine_name, d.strength].filter(Boolean).join(" ");
      parts.push(formatTime(d.time) + ", " + name + "." + (d.with_food ? " Take with food." : "") +
        " Status: " + (SPEECH_STATUS[d.status] || d.status) + ".");
    });
    return parts.join(" ");
  }

  // What "Read aloud" says on a plan: the summary, then each "ask your doctor or pharmacist" item
  function speechForPlan(plan) {
    const parts = [plan.summary];
    const ask = plan.flags.filter(function (f) { return f.severity === "ask_doctor"; });
    if (ask.length) {
      parts.push("Things to ask your doctor or pharmacist.");
      ask.forEach(function (f) { parts.push(f.title + ". Ask: " + f.question_for_doctor); });
    }
    return parts.join(" ");
  }

  // A labelled "Read aloud" button. getText is called when it is pressed (so it reads the latest data).
  // Returns nothing if this browser cannot speak.
  function readAloudButton(getText) {
    if (!canSpeak()) return null;
    return button("Read aloud", "secondary", function () { speak(getText()); },
      { "aria-label": "Read aloud. Tap again to stop." });
  }

  // ---------- Building the page safely ----------
  // el("p", {class: "muted", text: "Hello"}, [child, child])
  // All text goes in with textContent, so a medicine called "<script>" is just shown as text.

  function addChild(node, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) child.forEach(function (c) { addChild(node, c); });
    else if (child.nodeType) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    const p = props || {};
    Object.keys(p).forEach(function (key) {
      const value = p[key];
      if (value === null || value === undefined) return;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "for") node.htmlFor = value;
      else if (key.indexOf("on") === 0) node.addEventListener(key.slice(2), value);
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    });
    addChild(node, children);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // ---------- Small building blocks used on many pages ----------

  function badge(text, kind) {
    return el("span", { class: "badge badge-" + (kind || "plain"), text: text });
  }

  // Status always has a word AND a symbol, never colour alone
  function statusBadge(status) {
    const map = {
      taken: ["✓ Taken", "ok"],
      missed: ["! Missed", "bad"],
      skipped: ["– Skipped", "plain"],
      pending: ["○ Pending", "warn"],
    };
    const pair = map[status] || [status, "plain"];
    return badge(pair[0], pair[1]);
  }

  function message(text, kind) {
    const isError = kind === "error";
    return el("div", { class: "note note-" + (kind || "ok"), role: isError ? "alert" : "status", text: text });
  }

  function button(label, kind, onclick, extra) {
    const props = Object.assign({ type: "button", class: "btn" + (kind ? " btn-" + kind : ""), text: label, onclick: onclick }, extra || {});
    return el("button", props);
  }

  // "08:00" -> "8:00 AM" (easier to read than 24-hour time)
  function formatTime(hhmm) {
    const parts = String(hhmm).split(":");
    let hour = parseInt(parts[0], 10);
    const suffix = hour >= 12 ? "PM" : "AM";
    hour = hour % 12 || 12;
    return hour + ":" + parts[1] + " " + suffix;
  }

  // ---------- Login token ----------

  function getToken() { return read("local", TOKEN_KEY); }

  function setToken(token) {
    write("local", TOKEN_KEY, token || null);
    write("session", ME_KEY, null);  // forget the cached user
  }

  function goLogin() {
    setToken(null);
    if (embed) { postToApp({ type: "unauthorized" }); return; }  // the app shows its own login
    if (location.pathname.indexOf("login.html") === -1) location.href = "login.html";
  }

  function logout() { goLogin(); }

  // ---------- Talking to the backend ----------

  class ApiError extends Error {
    constructor(text, status) { super(text); this.status = status; }
  }

  // Turn an error reply into a plain sentence
  function messageFor(status, data) {
    if (data && typeof data.detail === "string") return data.detail;
    if (status === 422) return "Please check what you typed and try again.";
    if (status === 403) return "You are not allowed to do this.";
    if (status === 404) return "We could not find that.";
    return "Something went wrong. Please try again.";
  }

  // api("/today")  or  api("/medicines", {method: "POST", json: {...}})
  async function api(path, options) {
    const opt = options || {};
    const headers = {};
    const token = getToken();
    if (token) headers["Authorization"] = "Bearer " + token;
    let body;
    if (opt.form) body = new URLSearchParams(opt.form);                     // login form
    else if (opt.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opt.json); }

    let response;
    try {
      response = await fetch(path, { method: opt.method || "GET", headers: headers, body: body });
    } catch (e) {
      throw new ApiError("Cannot reach Saathi. Check your internet.", 0);
    }
    if (response.status === 401 && !opt.noRedirect) {  // token missing or expired: log in again
      goLogin();
      throw new ApiError("Please log in again.", 401);
    }
    let data = null;
    try { data = await response.json(); } catch (e) { /* some replies have no body */ }
    if (!response.ok) throw new ApiError(messageFor(response.status, data), response.status);
    // Inside the app: tell it when something was saved or changed, so it can refresh its reminders
    if (embed && (opt.method || "GET").toUpperCase() !== "GET") postToApp({ type: "data_changed" });
    return data;
  }

  // Who is logged in? Asked once, then kept for this tab.
  async function loadMe() {
    const cached = read("session", ME_KEY);
    if (cached) {
      try { return JSON.parse(cached); } catch (e) { /* ignore a broken copy */ }
    }
    const me = await api("/me");
    write("session", ME_KEY, JSON.stringify(me));
    return me;
  }

  // ---------- Theme (light, dark or follow the phone) ----------

  function effectiveTheme() {
    const chosen = document.documentElement.getAttribute("data-theme");
    if (chosen) return chosen;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function updateThemeButton() {
    const btn = document.getElementById("theme-btn");
    if (!btn) return;
    const dark = effectiveTheme() === "dark";
    btn.textContent = dark ? "Light" : "Dark";
    btn.setAttribute("aria-label", dark ? "Switch to light theme" : "Switch to dark theme");
  }

  function setTheme(mode) {  // "light", "dark" or "auto"
    if (mode === "light" || mode === "dark") {
      document.documentElement.setAttribute("data-theme", mode);
      write("local", THEME_KEY, mode);
    } else {
      document.documentElement.removeAttribute("data-theme");
      write("local", THEME_KEY, null);
    }
    updateThemeButton();
  }

  // Apply the saved choice straight away, before the page is drawn (no flash)
  const savedTheme = read("local", THEME_KEY);
  if (savedTheme === "light" || savedTheme === "dark") document.documentElement.setAttribute("data-theme", savedTheme);
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", updateThemeButton);
  }

  // ---------- Top bar and bottom menu ----------

  function buildTopbar(me) {
    const bar = document.getElementById("topbar");
    if (!bar) return;
    clear(bar);
    bar.appendChild(el("div", { class: "wrap topbar-inner" }, [
      el("div", { class: "who" }, [
        el("strong", { text: me.name }),
        el("span", { class: "role", text: me.role === "caregiver" ? "Caregiver" : "Elder" }),
      ]),
      el("div", { class: "topbar-actions" }, [
        el("button", { type: "button", class: "linkbtn", id: "theme-btn", onclick: function () { setTheme(effectiveTheme() === "dark" ? "light" : "dark"); } }),
        el("button", { type: "button", class: "linkbtn", "aria-label": "Log out of Saathi", text: "Log out", onclick: logout }),
      ]),
    ]));
    updateThemeButton();
  }

  function buildNav(me, page) {
    const nav = document.getElementById("nav");
    if (!nav) return;
    clear(nav);
    const links = [["today", "Today", "today.html"], ["medicines", "Medicines", "medicines.html"], ["assistant", "Ask Saathi", "assistant.html"]];
    if (me.role === "caregiver") links.unshift(["dashboard", "Dashboard", "dashboard.html"]);
    if (links.length === 4) nav.classList.add("four");
    nav.appendChild(el("div", { class: "bottomnav-inner" }, links.map(function (link) {
      return el("a", { href: link[2], text: link[1], "aria-current": link[0] === page ? "page" : null });
    })));
  }

  // ---------- Starting a page ----------
  // Saathi.start("today", function (main, me) { ... draw the page into main ... })

  async function start(page, render) {
    const main = document.getElementById("main");
    if (!getToken()) { goLogin(); return; }
    let me;
    try {
      me = await loadMe();
    } catch (e) {
      if (e.status !== 401) { clear(main); main.appendChild(message(e.message, "error")); }
      return;
    }
    if (!embed) {  // inside the app, the app has its own top bar and tabs
      buildTopbar(me);
      buildNav(me, page);
    }
    try {
      await render(main, me);
    } catch (e) {
      if (e.status === 401) return;  // already sent to the login page
      clear(main);
      main.appendChild(message(e.message || "Something went wrong. Please try again.", "error"));
    }
  }

  // ---------- Pages without a bottom menu: index and login ----------

  // index.html: send each person to their first screen
  async function home() {
    const main = document.getElementById("main");
    if (!getToken()) { goLogin(); return; }
    try {
      const me = await loadMe();
      go(me.role === "caregiver" ? "dashboard" : "today", true);
    } catch (e) {
      if (e.status === 401) return;
      clear(main);
      main.appendChild(el("div", { class: "stack" }, [
        message(e.message, "error"),
        button("Try again", "", function () { location.reload(); }),
        el("a", { class: "btn btn-secondary", href: "login.html", text: "Go to log in" }),
      ]));
    }
  }

  // login.html: send the name and PIN, keep the token
  function initLogin() {
    const form = document.getElementById("login-form");
    const errorBox = document.getElementById("login-error");
    const submit = document.getElementById("login-button");
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      clear(errorBox);
      const name = document.getElementById("name").value.trim();
      const pin = document.getElementById("pin").value;
      if (!name || !pin) {
        errorBox.appendChild(message("Please type your name and your PIN.", "error"));
        return;
      }
      submit.disabled = true;
      submit.textContent = "Logging in...";
      try {
        const data = await api("/auth/token", { method: "POST", form: { username: name, password: pin }, noRedirect: true });
        setToken(data.access_token);
        location.href = "index.html";
      } catch (e) {
        const text = e.status === 401 ? "That name or PIN is not right. Please try again." : e.message;
        errorBox.appendChild(message(text, "error"));
        submit.disabled = false;
        submit.textContent = "Log in";
      }
    });

    // Sign up: "New family? Create account" swaps the two forms
    const registerForm = document.getElementById("register-form");
    const registerError = document.getElementById("register-error");
    const registerButton = document.getElementById("register-button");
    function showForm(signUp) {
      form.hidden = signUp;
      registerForm.hidden = !signUp;
      clear(errorBox);
      clear(registerError);
    }
    document.getElementById("show-register").addEventListener("click", function () { showForm(true); });
    document.getElementById("show-login").addEventListener("click", function () { showForm(false); });

    registerForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      clear(registerError);
      const familyName = document.getElementById("reg-family").value.trim();
      const userName = document.getElementById("reg-name").value.trim();
      const pin = document.getElementById("reg-pin").value;
      const pin2 = document.getElementById("reg-pin2").value;
      // Check the form here first, with plain messages (the server checks again)
      let problem = "";
      if (familyName.length < 2) problem = "Please type your family name (at least 2 letters).";
      else if (userName.length < 2 || userName.length > 30) problem = "Your name must be 2 to 30 letters.";
      else if (!/^[0-9]{4}$/.test(pin)) problem = "The PIN must be exactly 4 digits.";
      else if (pin !== pin2) problem = "The two PINs do not match.";
      if (problem) { registerError.appendChild(message(problem, "error")); return; }

      registerButton.disabled = true;
      registerButton.textContent = "Creating...";
      try {
        const data = await api("/auth/register", { method: "POST", json: { family_name: familyName, name: userName, pin: pin }, noRedirect: true });
        setToken(data.access_token);  // the family is made and we are logged in
        location.href = "index.html";
      } catch (e) {
        registerError.appendChild(message(e.message, "error"));
        registerButton.disabled = false;
        registerButton.textContent = "Create account";
      }
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    const page = document.body.getAttribute("data-page");
    if (page === "index") home();
    if (page === "login") initLogin();
  });

  // What the pages (and later the phone app) can use
  window.Saathi = {
    api: api, el: el, clear: clear, badge: badge, statusBadge: statusBadge, message: message,
    button: button, formatTime: formatTime, start: start, loadMe: loadMe,
    getToken: getToken, setToken: setToken, logout: logout, setTheme: setTheme,
    isEmbed: embed, go: go, postToApp: postToApp,
    speak: speak, canSpeak: canSpeak, readAloudButton: readAloudButton, lastTakenText: lastTakenText,
    speech: { today: speechForToday, plan: speechForPlan },
  };
})();
