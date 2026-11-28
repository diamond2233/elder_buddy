// Saving small things on the phone.
// The login token is a secret, so it goes in secure storage (encrypted by the phone).
// The server address and theme choice are not secret, so plain storage is fine.
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DEFAULT_SERVER_URL } from "./config";

const TOKEN_KEY = "saathi_token";
const SERVER_KEY = "saathi_server_url";
const THEME_KEY = "saathi_theme_mode";

export async function getToken() {
  return SecureStore.getItemAsync(TOKEN_KEY);
}
export async function saveToken(token) {
  await SecureStore.setItemAsync(TOKEN_KEY, token);
}
export async function clearToken() {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
}

export async function getServerUrl() {
  return (await AsyncStorage.getItem(SERVER_KEY)) || DEFAULT_SERVER_URL;
}
export async function saveServerUrl(url) {
  await AsyncStorage.setItem(SERVER_KEY, url);
}

// "light", "dark" or "auto" (follow the phone)
export async function getThemeMode() {
  const mode = await AsyncStorage.getItem(THEME_KEY);
  return mode === "light" || mode === "dark" ? mode : "auto";
}
export async function saveThemeMode(mode) {
  await AsyncStorage.setItem(THEME_KEY, mode);
}

// ---------- Settings added for the fingerprint lock and the dose reminders ----------
// None of these are secret (the PIN is NEVER saved), so plain storage is fine.

const USER_NAME_KEY = "saathi_user_name";
const LOCK_KEY = "saathi_lock_enabled";
const REMINDERS_KEY = "saathi_reminders_enabled";
const INTRO_KEY = "saathi_reminder_intro_done";
const CACHE_PREFIX = "saathi_cache_";

// The user's name, so the lock screen can check the PIN with the server
export async function saveUserName(name) {
  await AsyncStorage.setItem(USER_NAME_KEY, name);
}
export async function getUserName() {
  return AsyncStorage.getItem(USER_NAME_KEY);
}

// Fingerprint lock: ON unless the user switched it off
export async function getLockEnabled() {
  return (await AsyncStorage.getItem(LOCK_KEY)) !== "off";
}
export async function saveLockEnabled(on) {
  await AsyncStorage.setItem(LOCK_KEY, on ? "on" : "off");
}

// Dose reminders: ON unless the user switched it off
export async function getRemindersEnabled() {
  return (await AsyncStorage.getItem(REMINDERS_KEY)) !== "off";
}
export async function saveRemindersEnabled(on) {
  await AsyncStorage.setItem(REMINDERS_KEY, on ? "on" : "off");
}

// Has the friendly "Saathi will remind you" screen been shown already?
export async function getIntroDone() {
  return (await AsyncStorage.getItem(INTRO_KEY)) === "yes";
}
export async function saveIntroDone() {
  await AsyncStorage.setItem(INTRO_KEY, "yes");
}

// A saved copy of the last data from the server, with the time it was saved
// ("today" and "medicines"). Phase 6 (offline mode) will read these.
export async function saveCache(name, data) {
  await AsyncStorage.setItem(CACHE_PREFIX + name, JSON.stringify({ savedAt: new Date().toISOString(), data }));
}
export async function getCache(name) {
  const text = await AsyncStorage.getItem(CACHE_PREFIX + name);
  return text ? JSON.parse(text) : null; // { savedAt, data } or null
}
export async function clearCache() {
  await AsyncStorage.multiRemove([CACHE_PREFIX + "today", CACHE_PREFIX + "medicines"]);
}

// Change the saved copy but KEEP the time it was saved ("change" gets the data and returns the new data)
export async function updateCache(name, change) {
  const saved = await getCache(name);
  if (!saved) return null;
  saved.data = change(saved.data);
  await AsyncStorage.setItem(CACHE_PREFIX + name, JSON.stringify(saved));
  return saved;
}

// ---------- The action queue: Taken / Skip done while offline, waiting to be sent ----------
const QUEUE_KEY = "saathi_action_queue";

export async function getQueue() {
  try {
    const list = JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}
export async function saveQueue(list) {
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(list));
}

// ---------- Alerts the caregiver's phone has already told about ----------
// (so the same alert never makes a notification twice)
const SEEN_ALERTS_KEY = "saathi_seen_alerts";

export async function getSeenAlerts() {
  try {
    const list = JSON.parse((await AsyncStorage.getItem(SEEN_ALERTS_KEY)) || "[]");
    return Array.isArray(list) ? list : [];
  } catch (error) {
    return [];
  }
}
export async function saveSeenAlerts(keys) {
  await AsyncStorage.setItem(SEEN_ALERTS_KEY, JSON.stringify(keys));
}
export async function clearSeenAlerts() {
  await AsyncStorage.removeItem(SEEN_ALERTS_KEY);
}
