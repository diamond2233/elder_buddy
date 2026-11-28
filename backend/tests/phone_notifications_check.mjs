// Checks that mobile/src/notifications.js can NEVER crash the app, even when expo-notifications fails
// (for example the channel error seen in Expo Go). Plain Node, with a fake expo-notifications.
// Run by tests/test_web.py (or by hand: node tests/phone_notifications_check.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

// Fake versions of the phone-only libraries. expo-notifications is steered by globalThis.__n.
const fake = (names) => names.map((n) => `export const ${n} = (...a) => globalThis.__n.${n}(...a);`).join("\n");
const STUBS = {
  react: "export default {};",
  "react-native": "export const Platform = { OS: 'android' }; export const Text = 1; export const View = 1;",
  "expo-constants": "export default { get executionEnvironment() { return globalThis.__env; } };",
  "expo-notifications": `
    export const AndroidImportance = { HIGH: 6 };
    export const SchedulableTriggerInputTypes = { DATE: 'date' };
    ${fake(["setNotificationHandler", "setNotificationChannelAsync", "getPermissionsAsync", "requestPermissionsAsync",
      "getAllScheduledNotificationsAsync", "cancelScheduledNotificationAsync", "scheduleNotificationAsync",
      "addNotificationResponseReceivedListener", "getLastNotificationResponseAsync", "clearLastNotificationResponseAsync"])}`,
  "./storage": "export const saveIntroDone = async () => {};",
  "./theme": "export const useApp = () => ({});",
  "./screens/LoginScreen": "export const BigButton = () => null;",
};
const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, next) {
  if (specifier in STUBS) return { url: "data:text/javascript," + encodeURIComponent(STUBS[specifier]), shortCircuit: true };
  return next(specifier, context);
}`;
register("data:text/javascript," + encodeURIComponent(hooks), import.meta.url);

// Take only the plain-JavaScript part of notifications.js (the last part is a JSX screen)
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
// (NOTIFICATIONS_SOURCE lets you point the check at another copy of the file, to see that it can fail)
const source = fs.readFileSync(process.env.NOTIFICATIONS_SOURCE || path.resolve(here, "../../mobile/src/notifications.js"), "utf8");
const logic = source.split("// ---------- The friendly screen")[0];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saathi-notif-"));
const file = path.join(dir, "notifications_under_test.mjs");
fs.writeFileSync(file, logic);

// A fresh copy of the module (its "channel made?" memory starts empty) and a fresh fake phone
let run = 0;
async function load({ env = "standalone", ...overrides } = {}) {
  const calls = { channel: [], scheduled: [], cancelled: [] };
  globalThis.__env = env;
  globalThis.__n = {
    setNotificationHandler: () => {},
    setNotificationChannelAsync: async (id, options) => { calls.channel.push({ id, options }); },
    getPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
    requestPermissionsAsync: async () => ({ granted: true }),
    getAllScheduledNotificationsAsync: async () => [{ identifier: "dose-1-a" }, { identifier: "nudge-1-a" }, { identifier: "someone-elses" }],
    cancelScheduledNotificationAsync: async (id) => { calls.cancelled.push(id); },
    scheduleNotificationAsync: async (request) => { calls.scheduled.push(request); return request.identifier; },
    addNotificationResponseReceivedListener: () => ({ remove() {} }),
    getLastNotificationResponseAsync: async () => null,
    clearLastNotificationResponseAsync: async () => {},
    ...overrides,
  };
  const module = await import(pathToFileURL(file).href + "?run=" + ++run);
  return { n: module, calls };
}

// Keep the warnings quiet, but count them (a problem must be LOGGED, not hidden)
let warnings = 0;
console.warn = () => { warnings++; };

const reminder = (id) => ({ id, date: new Date(Date.now() + 60000), title: "Time for X", body: "1 tablet." });
const channelError = () => { throw new Error("java.lang.NullPointerException: Attempt to invoke virtual method 'java.lang.Class java.lang.Object.getClass()' on a null object reference"); };

// 1. A normal phone: a minimal channel (name + importance ONLY, no null values) and reminders use it
{
  const { n, calls } = await load();
  await n.scheduleAll([reminder("dose-1-x")]);
  assert.deepEqual(calls.channel, [{ id: "doses", options: { name: "Dose reminders", importance: 6 } }]);
  assert.ok(Object.values(calls.channel[0].options).every((v) => v !== null && v !== undefined));
  assert.equal(calls.scheduled[0].trigger.channelId, "doses");
  assert.equal(calls.scheduled[0].trigger.type, "date");
}

// 2. Expo Go + the channel error: nothing throws, the permission question still works,
//    reminders still get scheduled on the DEFAULT channel (no channelId), and we stop retrying
{
  const { n, calls } = await load({ env: "storeClient", setNotificationChannelAsync: async () => channelError() });
  assert.equal(await n.askPermission(), true);
  await n.scheduleAll([reminder("dose-1-x"), reminder("nudge-1-x")]);
  assert.equal(calls.scheduled.length, 2);
  assert.ok(!("channelId" in calls.scheduled[0].trigger), "default channel: no channelId at all");
  assert.equal(await n.sendTestReminder(), true);
  assert.ok(warnings > 0, "the failure must be logged as a warning");
}
{
  let tries = 0;
  const { n } = await load({ env: "storeClient", setNotificationChannelAsync: async () => { tries++; channelError(); } });
  await n.ensureChannel(); await n.ensureChannel(); await n.askPermission();
  assert.equal(tries, 1, "in Expo Go we give up after one failure");
}

// 3. A real build with the same error: no crash, default channel used, and it tries again later
{
  let tries = 0;
  const { n, calls } = await load({ env: "standalone", setNotificationChannelAsync: async () => { tries++; channelError(); } });
  await n.scheduleAll([reminder("dose-1-x")]);
  assert.equal(calls.scheduled.length, 1);
  assert.ok(!("channelId" in calls.scheduled[0].trigger));
  await n.ensureChannel();
  assert.equal(tries, 2, "real builds keep trying to make the doses channel");
}

// 4. One reminder that cannot be scheduled does not stop the others
{
  let first = true;
  const { n, calls } = await load({ scheduleNotificationAsync: async (r) => { if (first) { first = false; throw new Error("boom"); } calls.scheduled.push(r); } });
  await n.scheduleAll([reminder("dose-1-a"), reminder("dose-1-b")]);
  assert.deepEqual(calls.scheduled.map((r) => r.identifier), ["dose-1-b"]);
}

// 5. Cancelling and counting never throw; only OUR reminders are touched
{
  const { n, calls } = await load();
  await n.cancelOurs();
  assert.deepEqual(calls.cancelled.sort(), ["dose-1-a", "nudge-1-a"]);
  assert.equal(await n.countReminders(), 1); // only "dose-" ones are counted
}
{
  const { n } = await load({ getAllScheduledNotificationsAsync: async () => { throw new Error("boom"); } });
  await n.cancelOurs();
  assert.equal(await n.countReminders(), 0);
}
{
  const { n, calls } = await load({ cancelScheduledNotificationAsync: async (id) => { if (id === "dose-1-a") throw new Error("boom"); calls2.push(id); } });
  var calls2 = [];
  await n.cancelOurs();
  assert.deepEqual(calls2, ["nudge-1-a"]); // the second one was still cancelled
}

// 6. Permission functions never throw
{
  const { n } = await load({ requestPermissionsAsync: async () => { throw new Error("boom"); }, getPermissionsAsync: async () => { throw new Error("boom"); } });
  assert.equal(await n.askPermission(), false);
  assert.deepEqual(await n.getPermission(), { granted: false, canAskAgain: false });
}

// 7. The test reminder says false (instead of crashing) when the phone refuses
{
  const { n } = await load({ scheduleNotificationAsync: async () => { throw new Error("boom"); } });
  assert.equal(await n.sendTestReminder(), false);
}
{
  const { n, calls } = await load();
  assert.equal(await n.sendTestReminder(), true);
  const request = calls.scheduled[0];
  assert.equal(request.identifier, "test-reminder");
  const seconds = (request.trigger.date.getTime() - Date.now()) / 1000;
  assert.ok(seconds > 8 && seconds <= 10, "arrives in about 10 seconds");
}

// 8. Tapping reminders: errors are swallowed
{
  const { n } = await load({ getLastNotificationResponseAsync: async () => { throw new Error("boom"); }, addNotificationResponseReceivedListener: () => { throw new Error("boom"); } });
  assert.equal(await n.openedByReminder(), false);
  assert.equal(typeof n.onReminderTap(() => {}), "function");
}

// 9. Even if setting the foreground handler fails, the module still loads
{
  const { n } = await load({ setNotificationHandler: () => { throw new Error("boom"); } });
  assert.equal(typeof n.scheduleAll, "function");
}

// 10. Alerts for the caregiver: shown right now, on our channel when it exists; never throws
{
  const { n, calls } = await load();
  assert.equal(await n.notifyNow("alert-missed-1", "Missed: Metformin 8:00 AM", "2 hours ago"), true);
  const request = calls.scheduled[0];
  assert.equal(request.identifier, "alert-missed-1");
  assert.deepEqual(request.trigger, { channelId: "doses" }, "shown immediately, on the doses channel");
  assert.equal(request.content.title, "Missed: Metformin 8:00 AM");
  assert.equal(request.content.body, "2 hours ago");
}
{
  const { n, calls } = await load({ env: "storeClient", setNotificationChannelAsync: async () => channelError() });
  assert.equal(await n.notifyNow("alert-refill-2", "Refill soon: Aspirin", "3 tablets left"), true);
  assert.equal(calls.scheduled[0].trigger, null, "no channel: shown immediately on the default channel");
}
{
  const { n } = await load({ scheduleNotificationAsync: async () => { throw new Error("boom"); } });
  assert.equal(await n.notifyNow("alert-x", "t", "b"), false);
}
{
  // cleaning up reminders never removes an alert
  const { n, calls } = await load({ getAllScheduledNotificationsAsync: async () => [{ identifier: "alert-missed-1" }, { identifier: "dose-1-a" }] });
  await n.cancelOurs();
  assert.deepEqual(calls.cancelled, ["dose-1-a"]);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log("notification safety ok");
