// Checks the phone's logic (mobile/src/sync.js) in plain Node, without a phone:
//   - buildReminders: which reminders exist
//   - the offline action queue (flushQueue, recordOfflineAction, syncQueue), with a FAKE fetch
//   - the "Read aloud" text builders of the web pages (backend/web/js/common.js)
// Only the phone-only libraries are replaced by stand-ins. api.js, storage.js and config.js are the real files.
// Run by tests/test_web.py (or by hand: node tests/phone_logic_check.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import vm from "node:vm";

const STUBS = {
  // AsyncStorage kept in memory (globalThis.__store)
  "@react-native-async-storage/async-storage": `export default {
    getItem: async (k) => (globalThis.__store.has(k) ? globalThis.__store.get(k) : null),
    setItem: async (k, v) => { globalThis.__store.set(k, v); },
    removeItem: async (k) => { globalThis.__store.delete(k); },
    multiRemove: async (keys) => { keys.forEach((k) => globalThis.__store.delete(k)); },
  };`,
  "expo-secure-store": "export const getItemAsync = async () => null; export const setItemAsync = async () => {}; export const deleteItemAsync = async () => {};",
  // For connectivity.js: the app state (foreground / background) and NetInfo are steered by the test
  react: "export const useState = (v) => [v, () => {}]; export const useEffect = () => {};",
  "react-native": `export const AppState = {
    get currentState() { return globalThis.__appState; },
    addEventListener: (type, callback) => {
      globalThis.__appListeners.push(callback);
      return { remove() { globalThis.__appListeners = globalThis.__appListeners.filter((l) => l !== callback); } };
    },
  };`,
  "@react-native-community/netinfo": `export default {
    fetch: async () => globalThis.__net,
    addEventListener: (callback) => { globalThis.__netListeners.push(callback); return () => {}; },
  };`,
  // The notifications file: only records what sync.js asks it to do
  "./notifications": `
    export const cancelReminders = async (ids) => { globalThis.__spy.cancelled.push(...ids); };
    export const cancelOurs = async () => { globalThis.__spy.cancelOurs++; };
    export const scheduleAll = async (list) => { globalThis.__spy.scheduled.push(...list); };
    export const getPermission = async () => ({ granted: globalThis.__spy.permission !== false, canAskAgain: true });
    export const notifyNow = async (id, title, body) => {
      globalThis.__spy.notified.push({ id, title, body });
      return !globalThis.__spy.failIds.includes(id);
    };`,
};
const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, next) {
  if (specifier in STUBS) return { url: "data:text/javascript," + encodeURIComponent(STUBS[specifier]), shortCircuit: true };
  // The phone code writes imports without ".js" (Metro allows it, Node does not)
  if (specifier.startsWith("./") && !/\\.\\w+$/.test(specifier)) return next(specifier + ".js", context);
  return next(specifier, context);
}`;
register("data:text/javascript," + encodeURIComponent(hooks), import.meta.url);

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const src = (name) => pathToFileURL(path.resolve(here, "../../mobile/src", name)).href;
globalThis.__store = new Map();
globalThis.__spy = { cancelled: [], cancelOurs: 0, scheduled: [], notified: [], permission: true, failIds: [] };
const sync = await import(src("sync.js"));
const storage = await import(src("storage.js"));
const { buildReminders, flushQueue, queueAction, recordOfflineAction, syncQueue, doseReminderIds } = sync;

const medicines = [
  { id: 1, name: "Amlodipine", strength: "5 mg", pills_per_dose: 1, with_food: false, times: ["08:00"] },
  { id: 2, name: "Metformin", strength: "500 mg", pills_per_dose: 2, with_food: true, times: ["08:00", "20:00"] },
];
const dose = (name, time, status) => ({ id: 1, medicine_name: name, strength: "", time, with_food: false, status });
const ids = (list) => list.map((r) => r.id);

// =====================================================================
// 1. buildReminders
// =====================================================================

// --- 09:00 on 28 Nov: Amlodipine already taken, Metformin 08:00 missed, Metformin 20:00 pending
const now = new Date(2026, 10, 28, 9, 0);
const doses = [dose("Amlodipine", "08:00", "taken"), dose("Metformin", "08:00", "missed"), dose("Metformin", "20:00", "pending")];
const list = buildReminders({ medicines, doses, now });

// Today: only Metformin 20:00 is left (dose + follow-up). The taken dose has no reminder and no follow-up.
assert.ok(!ids(list).some((id) => id.includes("1-2026-11-28")), "a taken dose must not be reminded");
assert.ok(ids(list).includes("dose-2-2026-11-28-20:00"));
assert.ok(ids(list).includes("nudge-2-2026-11-28-20:00"));
assert.ok(!ids(list).includes("dose-2-2026-11-28-08:00"), "past times are skipped");
assert.ok(!ids(list).includes("nudge-2-2026-11-28-08:00"), "a follow-up that is already past is skipped");
// Tomorrow: every time, with a follow-up each
assert.deepEqual(ids(list).filter((id) => id.includes("2026-11-29")).sort(), [
  "dose-1-2026-11-29-08:00", "dose-2-2026-11-29-08:00", "dose-2-2026-11-29-20:00",
  "nudge-1-2026-11-29-08:00", "nudge-2-2026-11-29-08:00", "nudge-2-2026-11-29-20:00",
]);
assert.equal(list.length, 8);
assert.equal(list.filter((r) => r.id.startsWith("dose-")).length, 4);
// Only today and tomorrow
assert.ok(!ids(list).some((id) => id.includes("2026-11-30")));
// Sorted by time, and every date is in the future
assert.ok(list.every((r, i) => r.date > now && (i === 0 || list[i - 1].date <= r.date)));

// --- Texts
const metformin = list.find((r) => r.id === "dose-2-2026-11-28-20:00");
assert.equal(metformin.title, "Time for Metformin 500 mg");
assert.equal(metformin.body, "2 tablets. Take with food.");
assert.equal(metformin.date.getHours(), 20);
const amlodipine = list.find((r) => r.id === "dose-1-2026-11-29-08:00");
assert.equal(amlodipine.body, "1 tablet.");
assert.equal(list.find((r) => r.id === "nudge-2-2026-11-28-20:00").title, "Did you take Metformin?");
assert.equal(list.find((r) => r.id === "nudge-2-2026-11-28-20:00").date.getMinutes(), 15);

// --- 08:05: the 08:00 dose is past, but its follow-up (08:15) is still to come
const later = buildReminders({ medicines, doses: [dose("Amlodipine", "08:00", "pending")], now: new Date(2026, 10, 28, 8, 5) });
assert.ok(!ids(later).includes("dose-1-2026-11-28-08:00"));
assert.ok(ids(later).includes("nudge-1-2026-11-28-08:00"));

// --- A skipped dose is not reminded either, and nothing is made when there are no medicines
const skipped = buildReminders({ medicines, doses: [dose("Metformin", "20:00", "skipped")], now });
assert.ok(!ids(skipped).some((id) => id.endsWith("2026-11-28-20:00")));
assert.deepEqual(buildReminders({ medicines: [], doses: [], now }), []);

// --- No strength: the title has no extra space
const plain = buildReminders({ medicines: [{ id: 9, name: "Zinc", strength: "", pills_per_dose: 1, with_food: false, times: ["21:00"] }], doses: [], now });
assert.equal(plain[0].title, "Time for Zinc");

// --- "Only when needed" medicines never get reminders (even if they somehow still have times)
const withNeeded = buildReminders({
  medicines: [...medicines, { id: 7, name: "Ibuprofen", strength: "400 mg", pills_per_dose: 1, with_food: true, as_needed: true, times: ["08:00", "20:00"] }],
  doses, now,
});
assert.ok(!ids(withNeeded).some((id) => id.includes("-7-")), "no reminder for an as-needed medicine");
assert.equal(withNeeded.length, list.length);

// --- The ids used to cancel one dose are the same ids buildReminders makes
assert.deepEqual(doseReminderIds(2, "20:00", now), ["dose-2-2026-11-28-20:00", "nudge-2-2026-11-28-20:00"]);

// =====================================================================
// 2. The offline action queue, with a fake fetch
// =====================================================================

// A fake server. handler(method, path) returns a status number, {status, body}, or throws (= no connection).
function fakeServer(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || "GET";
    const pathName = new URL(url).pathname;
    calls.push(method + " " + pathName);
    let reply = await handler(method, pathName);
    if (typeof reply === "number") reply = { status: reply };
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body ?? { detail: "reply " + reply.status } };
  };
  return calls;
}
const noConnection = () => { throw new TypeError("Network request failed"); };
const doseId = (pathName) => Number(pathName.split("/")[2]);

async function seed(items) {
  globalThis.__store.clear();
  for (const [id, action] of items) await queueAction(id, action);
}
const waiting = async () => (await storage.getQueue()).map((i) => i.doseId + ":" + i.action);

// --- Order is kept, 200 removes items, "skip" uses /skip
{
  await seed([[1, "taken"], [2, "skip"], [3, "taken"]]);
  const calls = fakeServer(() => 200);
  const result = await flushQueue("token");
  assert.deepEqual(calls, ["POST /doses/1/taken", "POST /doses/2/skip", "POST /doses/3/taken"]);
  assert.deepEqual(result, { sent: 3, dropped: 0, handled: 3, remaining: 0, stoppedBy: null });
  assert.deepEqual(await waiting(), []);
}

// --- 409 (already done on the server) also removes the item, but is not counted as "sent"
{
  await seed([[1, "taken"], [2, "taken"]]);
  fakeServer((method, p) => (doseId(p) === 1 ? 409 : 200));
  const result = await flushQueue("token");
  assert.equal(result.sent, 1);
  assert.equal(result.handled, 2);
  assert.deepEqual(await waiting(), []);
}

// --- A network error stops the flush and keeps that item and every item after it
{
  await seed([[1, "taken"], [2, "skip"], [3, "taken"]]);
  const calls = fakeServer((method, p) => (doseId(p) === 2 ? noConnection() : 200));
  const result = await flushQueue("token");
  assert.deepEqual(calls, ["POST /doses/1/taken", "POST /doses/2/skip"], "item 3 must not be tried");
  assert.equal(result.stoppedBy, 0);
  assert.equal(result.sent, 1);
  assert.deepEqual(await waiting(), ["2:skip", "3:taken"]);
  // ...and when the connection is back, the rest goes out
  fakeServer(() => 200);
  assert.equal((await flushQueue("token")).sent, 2);
  assert.deepEqual(await waiting(), []);
}

// --- 404 (the dose is gone) drops the item and carries on
{
  await seed([[1, "taken"], [2, "taken"]]);
  const calls = fakeServer((method, p) => (doseId(p) === 1 ? 404 : 200));
  const result = await flushQueue("token");
  assert.equal(calls.length, 2);
  assert.equal(result.dropped, 1);
  assert.equal(result.sent, 1);
  assert.deepEqual(await waiting(), []);
}

// --- 401 stops and keeps EVERYTHING (the user must log in again)
{
  await seed([[1, "taken"], [2, "skip"]]);
  const calls = fakeServer(() => 401);
  const result = await flushQueue("token");
  assert.equal(calls.length, 1);
  assert.equal(result.stoppedBy, 401);
  assert.equal(result.sent, 0);
  assert.deepEqual(await waiting(), ["1:taken", "2:skip"]);
}

// --- A server error (500) also stops and keeps the item
{
  await seed([[1, "taken"], [2, "taken"]]);
  const calls = fakeServer(() => 500);
  const result = await flushQueue("token");
  assert.equal(calls.length, 1);
  assert.equal(result.stoppedBy, 500);
  assert.deepEqual(await waiting(), ["1:taken", "2:taken"]);
}

// --- Two flushes at the same time never send anything twice
{
  await seed([[1, "taken"], [2, "taken"]]);
  const calls = fakeServer(async () => { await new Promise((r) => setTimeout(r, 20)); return 200; });
  const [a, b] = await Promise.all([flushQueue("token"), flushQueue("token")]);
  assert.equal(calls.length, 2, "each action is sent exactly once");
  assert.equal(a, b, "the second call shares the first flush");
  assert.deepEqual(await waiting(), []);
  // after it finished, a new flush works again
  await queueAction(3, "taken");
  fakeServer(() => 200);
  assert.equal((await flushQueue("token")).sent, 1);
}

// --- An action added WHILE sending is not lost
{
  await seed([[1, "taken"]]);
  fakeServer(async (method, p) => { if (doseId(p) === 1) await queueAction(9, "skip"); return 200; });
  await flushQueue("token");
  assert.deepEqual(await waiting(), ["9:skip"]);
}

// --- Taken / Skip while offline: saved copy changed, reminders cancelled, queued
{
  globalThis.__store.clear();
  globalThis.__spy.cancelled.length = 0;
  await storage.saveCache("today", [
    { id: 5, medicine_name: "Metformin", strength: "500 mg", time: "08:00", with_food: true, status: "pending" },
    { id: 6, medicine_name: "Metformin", strength: "500 mg", time: "20:00", with_food: true, status: "pending" },
  ]);
  await storage.saveCache("medicines", [{ id: 2, name: "Metformin", pills_per_dose: 2, stock: 6, refill_threshold: 3, low_stock: false, times: ["08:00", "20:00"] }]);
  const savedAt = (await storage.getCache("today")).savedAt;
  const when = new Date(2026, 10, 28, 7, 55);

  await recordOfflineAction({ id: 5, medicine_name: "metformin", time: "08:00" }, "taken", when);
  let today = await storage.getCache("today");
  assert.equal(today.data[0].status, "taken");
  assert.equal(today.data[1].status, "pending");
  assert.equal(today.savedAt, savedAt, "the time the copy was saved does not change");
  assert.deepEqual(globalThis.__spy.cancelled, ["dose-2-2026-11-28-08:00", "nudge-2-2026-11-28-08:00"]);
  let meds = await storage.getCache("medicines");
  assert.equal(meds.data[0].stock, 4, "taking a dose uses up tablets, like the server does");
  assert.equal(meds.data[0].low_stock, false);

  await recordOfflineAction({ id: 6, medicine_name: "Metformin", time: "20:00" }, "skip", when);
  today = await storage.getCache("today");
  assert.equal(today.data[1].status, "skipped");
  assert.equal((await storage.getCache("medicines")).data[0].stock, 4, "skipping does not use tablets");
  assert.deepEqual(await waiting(), ["5:taken", "6:skip"]);
}

// --- syncQueue: after a good flush the data and reminders are refreshed; after a failed one they are not
{
  await seed([[1, "taken"]]);
  globalThis.__spy.scheduled.length = 0;
  const calls = fakeServer((method, p) => (method === "GET" ? { status: 200, body: [] } : 200));
  const result = await syncQueue("token");
  assert.equal(result.sent, 1);
  assert.deepEqual(calls, ["POST /doses/1/taken", "GET /today", "GET /medicines"]);
  assert.ok((await storage.getCache("today")).savedAt, "the saved copy is updated");

  await seed([[1, "taken"]]);
  const calls2 = fakeServer(noConnection);
  await syncQueue("token");
  assert.deepEqual(calls2, ["POST /doses/1/taken"], "no refresh after a failed flush");
  assert.deepEqual(await waiting(), ["1:taken"]);
}

// =====================================================================
// 3. Offline detection (connectivity.js): the heartbeat and its rules
// =====================================================================
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...parts) => { warnings.push(parts.join(" ")); };
  const healthy = { status: 200, body: { status: "ok", app: "Saathi" } };
  let runNumber = 0;
  const freshConnectivity = async (settings = {}) => {
    globalThis.__appState = "active";
    globalThis.__appListeners = [];
    globalThis.__netListeners = [];
    globalThis.__net = { isConnected: true };
    const c = await import(src("connectivity.js") + "?run=" + ++runNumber); // a new copy: starts online with 0 failures
    c.configure({ everyMs: 30, timeoutMs: 60, ...settings });
    const changes = [];
    c.subscribe((value) => changes.push(value));
    return { c, changes };
  };

  // --- 2 failed checks in a row = offline (ONE failure is not enough); 1 success = online again
  {
    const { c, changes } = await freshConnectivity();
    fakeServer(noConnection);
    assert.equal(await c.checkNow(), false);
    assert.equal(c.isOnline(), true, "one failed check must not flip the screen");
    assert.deepEqual(changes, []);
    assert.equal(await c.checkNow(), false);
    assert.equal(c.isOnline(), false, "2 failed checks in a row = offline");
    assert.deepEqual(changes, [false]);
    await c.checkNow();
    assert.deepEqual(changes, [false], "staying offline is not announced again");

    fakeServer(() => healthy);
    assert.equal(await c.checkNow(), true);
    assert.equal(c.isOnline(), true, "1 good check = online again");
    assert.deepEqual(changes, [false, true]);

    // the two failures must be IN A ROW: failure, success, failure is still online
    fakeServer(noConnection); await c.checkNow();
    fakeServer(() => healthy); await c.checkNow();
    fakeServer(noConnection); await c.checkNow();
    assert.equal(c.isOnline(), true);
    // and a server error (500) on /health counts as a failure too
    fakeServer(() => 500); await c.checkNow();
    assert.equal(c.isOnline(), false);
  }

  // --- A reply that takes too long is a failure
  {
    const { c } = await freshConnectivity({ timeoutMs: 40 });
    globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    const started = Date.now();
    assert.equal(await c.checkNow(), false);
    assert.ok(Date.now() - started < 1000, "gave up at the time limit");
    await c.checkNow();
    assert.equal(c.isOnline(), false);
  }

  // --- A page that fails to load (markOffline) goes offline AT ONCE, and 1 good check brings it back
  {
    const { c, changes } = await freshConnectivity();
    c.markOffline("the page could not load: net::ERR_CONNECTION_REFUSED");
    assert.equal(c.isOnline(), false);
    fakeServer(() => healthy);
    await c.checkNow();
    assert.deepEqual(changes, [false, true]);
  }

  // --- "The phone has no connection" is offline at once, without even asking the server
  {
    const { c } = await freshConnectivity();
    const calls = fakeServer(() => healthy);
    globalThis.__net = { isConnected: false };
    assert.equal(await c.checkNow(), false);
    assert.equal(c.isOnline(), false);
    assert.equal(calls.length, 0);
    globalThis.__net = { isConnected: true };
  }

  // --- Callers at the same moment share ONE check
  {
    const { c } = await freshConnectivity();
    const calls = fakeServer(async () => { await sleep(20); return healthy; });
    await Promise.all([c.checkNow(), c.checkNow(), c.checkNow()]);
    assert.equal(calls.length, 1);
  }

  // --- The heartbeat: runs by itself, finds a dead server WITHOUT any page failing, stops in the
  //     background, starts again (with an immediate check) in the foreground
  {
    const { c, changes } = await freshConnectivity({ everyMs: 30 });
    const calls = fakeServer(noConnection);
    const stop = c.startConnectivity();
    await sleep(10);
    assert.ok(calls.length >= 1, "it checks right away");
    await sleep(160);
    assert.ok(calls.length >= 4, "and keeps checking by itself");
    assert.equal(c.isOnline(), false, "a stopped server is noticed by the heartbeat alone");
    assert.deepEqual(changes, [false]);

    // the server comes back: noticed by the next beat
    fakeServer(() => healthy);
    await sleep(100);
    assert.equal(c.isOnline(), true);

    // background: the beats stop
    globalThis.__appListeners.forEach((listener) => listener("background"));
    const counter = fakeServer(() => healthy);
    await sleep(120);
    assert.equal(counter.length, 0, "no checks while the app is in the background");

    // foreground: one check right away, then the beats go on
    globalThis.__appListeners.forEach((listener) => listener("active"));
    await sleep(10);
    assert.ok(counter.length >= 1, "an immediate check when the app comes back");
    await sleep(100);
    assert.ok(counter.length >= 3);

    // stopping (log out) ends it all
    stop();
    const after = counter.length;
    await sleep(100);
    assert.equal(counter.length, after);
  }

  // --- Every change is logged with a "Saathi:" line, with the reason
  console.warn = realWarn;
  assert.ok(warnings.some((w) => w.startsWith("Saathi: connection is now OFFLINE (")));
  assert.ok(warnings.some((w) => w.startsWith("Saathi: connection is back ONLINE (")));
  assert.ok(warnings.some((w) => w.includes("server check failed (1 of 2)")));
  assert.ok(warnings.some((w) => w.includes("the page could not load")));
  assert.ok(warnings.some((w) => w.includes("the phone has no connection")));
}

// =====================================================================
// 3b. Caregiver alerts: the same alert never makes a notification twice
// =====================================================================
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { splitAlerts, pollAlerts, startAlertPolling } = await import(src("alerts.js"));
  const A = { key: "missed-1", type: "missed", title: "Missed: Metformin 8:00 AM", detail: "2 hours ago" };
  const B = { key: "refill-2", type: "refill", title: "Refill soon: Aspirin", detail: "About 2 days left (4 tablets)" };
  const C = { key: "repeat-3", type: "repeat", title: "Often missed: Zinc", detail: "Missed 3 times in the last 7 days." };
  const answer = (list) => () => ({ status: 200, body: list });
  const told = () => globalThis.__spy.notified.map((n) => n.id);
  const reset = () => { globalThis.__store.clear(); Object.assign(globalThis.__spy, { notified: [], permission: true, failIds: [] }); };

  // --- The pure part: which alerts are new?
  assert.deepEqual(splitAlerts([A, B, C], ["refill-2"]).map((a) => a.key), ["missed-1", "repeat-3"]);
  assert.deepEqual(splitAlerts([A], ["missed-1"]), []);
  assert.deepEqual(splitAlerts([], ["x"]), []);

  // --- New keys notify once; the same alert never notifies twice
  reset();
  fakeServer(answer([A, B]));
  let result = await pollAlerts("token");
  assert.deepEqual(result, { ok: true, count: 2, notified: 2 });
  assert.deepEqual(told(), ["alert-missed-1", "alert-refill-2"]);
  assert.deepEqual(globalThis.__spy.notified[0], { id: "alert-missed-1", title: "Missed: Metformin 8:00 AM", body: "2 hours ago" });
  assert.deepEqual(await storage.getSeenAlerts(), ["missed-1", "refill-2"]);
  await pollAlerts("token");
  await pollAlerts("token");
  assert.equal(told().length, 2, "polling again changes nothing");

  // --- A new key notifies; a key that left the list is forgotten
  fakeServer(answer([B, C]));
  await pollAlerts("token");
  assert.deepEqual(told().slice(2), ["alert-repeat-3"]);
  assert.deepEqual(await storage.getSeenAlerts(), ["refill-2", "repeat-3"], "missed-1 was forgotten");

  // --- ...so if the same alert comes back later, it notifies again
  fakeServer(answer([A, B, C]));
  await pollAlerts("token");
  assert.deepEqual(told().slice(3), ["alert-missed-1"]);
  await pollAlerts("token");
  assert.equal(told().length, 4);

  // --- No connection / logged out: nothing changes and nothing is forgotten
  fakeServer(noConnection);
  assert.equal((await pollAlerts("token")).ok, false);
  fakeServer(() => 401);
  assert.equal((await pollAlerts("token")).status, 401);
  assert.deepEqual(await storage.getSeenAlerts(), ["missed-1", "refill-2", "repeat-3"]);
  assert.equal(told().length, 4);

  // --- No permission yet: nothing is shown AND nothing is remembered, so it is shown once allowed
  reset();
  globalThis.__spy.permission = false;
  fakeServer(answer([A]));
  assert.equal((await pollAlerts("token")).notified, 0);
  assert.deepEqual(await storage.getSeenAlerts(), []);
  globalThis.__spy.permission = true;
  assert.equal((await pollAlerts("token")).notified, 1);
  assert.deepEqual(told(), ["alert-missed-1"]);

  // --- One notification that fails is tried again later; the others are not repeated
  reset();
  globalThis.__spy.failIds = ["alert-refill-2"];
  fakeServer(answer([A, B]));
  assert.equal((await pollAlerts("token")).notified, 1);
  assert.deepEqual(await storage.getSeenAlerts(), ["missed-1"]);
  globalThis.__spy.failIds = [];
  globalThis.__spy.notified = [];
  assert.equal((await pollAlerts("token")).notified, 1);
  assert.deepEqual(told(), ["alert-refill-2"]);
  assert.deepEqual(await storage.getSeenAlerts(), ["missed-1", "refill-2"]);

  // --- The polling loop: right away, then repeatedly; only while the app is in the foreground AND online
  reset();
  globalThis.__appState = "active";
  globalThis.__appListeners = [];
  let calls = fakeServer(answer([A, B]));
  let online = true;
  let unauthorized = 0;
  const counts = [];
  const stop = startAlertPolling({ getToken: () => "token", isOnline: () => online, onCount: (n) => counts.push(n), onUnauthorized: () => unauthorized++, everyMs: 30 });
  await sleep(15);
  assert.ok(calls.length >= 1 && counts[0] === 2, "checks right away and reports the number for the badge");
  await sleep(120);
  assert.ok(calls.length >= 3, "and keeps checking");
  online = false;
  await sleep(40);
  const whileOffline = calls.length;
  await sleep(120);
  assert.equal(calls.length, whileOffline, "no checks while offline");
  online = true;
  globalThis.__appListeners.forEach((listener) => listener("background"));
  const inBackground = calls.length;
  await sleep(120);
  assert.equal(calls.length, inBackground, "no checks in the background");
  globalThis.__appListeners.forEach((listener) => listener("active"));
  await sleep(15);
  assert.ok(calls.length > inBackground, "a check right away when the app comes back");
  calls = fakeServer(() => 401);
  await sleep(100);
  assert.ok(unauthorized >= 1, "a login that ran out is reported");
  stop();
  await sleep(40);
  const stopped = calls.length;
  await sleep(100);
  assert.equal(calls.length, stopped, "logging out stops it");
  reset();
}

// =====================================================================
// 4. The "Read aloud" text of the web pages
// =====================================================================
{
  // Run common.js in a bare sandbox (no page), then use the builders it exposes
  const sandbox = {
    console,
    document: { documentElement: { setAttribute() {}, getAttribute() { return null; }, removeAttribute() {} }, addEventListener() {}, getElementById() { return null; }, body: { getAttribute() { return null; } } },
    location: { search: "", pathname: "/app/today.html" },
  };
  sandbox.window = sandbox;
  sandbox.matchMedia = () => ({ matches: false, addEventListener() {} });
  sandbox.addEventListener = () => {};
  const store = { getItem() { return null; }, setItem() {}, removeItem() {} };
  sandbox.localStorage = store;
  sandbox.sessionStorage = store;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.resolve(here, "../web/js/common.js"), "utf8"), sandbox);
  const speech = sandbox.Saathi.speech;

  const text = speech.today([
    { medicine_name: "Amlodipine", strength: "5 mg", time: "08:00", with_food: false, status: "taken" },
    { medicine_name: "Metformin", strength: "500 mg", time: "20:00", with_food: true, status: "pending" },
  ]);
  assert.equal(text, "You have 2 medicines today. 8:00 AM, Amlodipine 5 mg. Status: taken. 8:00 PM, Metformin 500 mg. Take with food. Status: not taken yet.");
  assert.equal(speech.today([]), "You have no medicines today.");
  assert.ok(speech.today([{ medicine_name: "Zinc", strength: "", time: "13:30", with_food: false, status: "missed" }]).startsWith("You have 1 medicine today. 1:30 PM, Zinc."));

  const plan = {
    summary: "I found 2 medicines.",
    flags: [
      { severity: "ask_doctor", title: "Pain tablets and BP medicines", question_for_doctor: "Is this fine for me?", why: "NOT READ ALOUD" },
      { severity: "info", title: "Many medicines", question_for_doctor: "Can I have a review?" },
    ],
  };
  assert.equal(speech.plan(plan), "I found 2 medicines. Things to ask your doctor or pharmacist. Pain tablets and BP medicines. Ask: Is this fine for me?");
  assert.equal(speech.plan({ summary: "Nothing found.", flags: [] }), "Nothing found.");
  // In a bare sandbox there is no voice, so there is no button (the page then hides it)
  assert.equal(sandbox.Saathi.canSpeak(), false);
  assert.equal(sandbox.Saathi.readAloudButton(() => "x"), null);
}

console.log("phone logic ok");
