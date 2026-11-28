// Where the Saathi backend runs.
// You never need to edit this: type your PC's address in the app (Log in > Server address).
// This is only the starting value. 192.168.1.10 is a placeholder.
export const DEFAULT_SERVER_URL = "http://192.168.1.10:8000";

// Tidy what the user typed: "192.168.1.5:8000/" becomes "http://192.168.1.5:8000"
export function cleanServerUrl(text) {
  let url = (text || "").trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = "http://" + url; // people often forget "http://"
  return url.replace(/\/+$/, ""); // no slash at the end
}

// Fingerprint lock (caregivers): lock again when the app was in the background longer than this
export const LOCK_AFTER_SECONDS = 30;

// Connection heartbeat: while the app is open and logged in, ask the server "are you there?" every
// 10 seconds (GET /health, 4 second limit). 2 failed checks in a row = offline. 1 good check = online.
export const HEARTBEAT_EVERY_MS = 10000;
export const HEALTH_TIMEOUT_MS = 4000;
export const FAILS_BEFORE_OFFLINE = 2;

// Dose reminders: how many days ahead to schedule (today + tomorrow), and the gentle follow-up delay
export const REMINDER_DAYS = 2;
export const REMINDER_FOLLOWUP_MINUTES = 15;

// Caregiver alerts: ask the server for new alerts this often while the app is open and online
export const ALERT_POLL_MS = 30000;
