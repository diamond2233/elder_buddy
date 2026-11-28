// Alerts for the caregiver: missed doses, medicines running low, medicines often missed.
// The phone asks the server (GET /alerts) every 30 seconds while the app is open and online,
// and shows a notification for each alert it has NOT told about before.
// Every alert has a stable key (like "missed-12"), so the same alert never notifies twice.
import { AppState } from "react-native";
import { getJson } from "./api";
import { ALERT_POLL_MS } from "./config";
import * as notifications from "./notifications";
import * as storage from "./storage";

// Which alerts are new? Pure function (easy to test): the ones whose key was not seen before.
export function splitAlerts(alerts, seenKeys) {
  const seen = new Set(seenKeys);
  return alerts.filter((alert) => !seen.has(alert.key));
}

// One check. Returns { ok, count, notified } or { ok: false, status }.
// Keys that are no longer in the list are forgotten, so an alert that comes back notifies again.
export async function pollAlerts(token) {
  let alerts;
  try {
    alerts = await getJson("/alerts", token);
  } catch (error) {
    return { ok: false, status: error.status }; // no internet or logged out: change nothing
  }

  let notified = 0;
  try {
    const seen = await storage.getSeenAlerts();
    const fresh = splitAlerts(alerts, seen);
    const told = new Set();
    if (fresh.length && (await notifications.getPermission()).granted) {
      for (const alert of fresh) {
        if (await notifications.notifyNow("alert-" + alert.key, alert.title, alert.detail)) {
          told.add(alert.key);
          notified++;
        }
      }
    }
    // Remember the alerts we told about (and the ones we already knew). An alert that could not be
    // shown (no permission yet, or an error) is not remembered, so it is tried again at the next check.
    const seenNow = new Set(seen);
    const keep = alerts.map((a) => a.key).filter((key) => seenNow.has(key) || told.has(key));
    await storage.saveSeenAlerts(keep);
  } catch (error) {
    console.warn("Saathi: could not check the alerts:", error && error.message);
  }
  return { ok: true, count: alerts.length, notified: notified };
}

// Start checking (caregivers only: App.js decides). It checks right away and then every 30 seconds,
// but only while the app is in the foreground and online. Returns a function that stops it.
//   getToken(): the login token      isOnline(): is the connection up?
//   onCount(n): how many alerts there are now (for the badge)      onUnauthorized(): the login ran out
export function startAlertPolling({ getToken, isOnline, onCount, onUnauthorized, everyMs = ALERT_POLL_MS }) {
  let timer = null;
  let busy = false;

  async function check() {
    const token = getToken();
    if (busy || !token || !isOnline()) return;
    busy = true;
    try {
      const result = await pollAlerts(token);
      if (result.status === 401) onUnauthorized();
      else if (result.ok) onCount(result.count);
    } catch (error) {
      console.warn("Saathi: alert check failed:", error && error.message);
    }
    busy = false;
  }
  function start() {
    if (timer) return;
    check();
    timer = setInterval(check, everyMs);
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") start();
    else stop(); // not while the app is in the background
  });
  if (AppState.currentState === "active") start();

  return () => {
    subscription.remove();
    stop();
  };
}
