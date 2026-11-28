// Fetch today's doses and the medicines, keep a saved copy, (re)schedule the reminders,
// and send the Taken / Skip actions that were saved while the phone was offline.
import { getJson, postJson } from "./api";
import { REMINDER_DAYS, REMINDER_FOLLOWUP_MINUTES } from "./config";
import * as notifications from "./notifications";
import * as storage from "./storage";

const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

// The same dose always gets the same id ("2-2026-11-28-08:00"), so its reminder can be found and cancelled
const reminderSuffix = (medicineId, key, time) => medicineId + "-" + key + "-" + time;

// The ids of the reminder and the follow-up of one dose today
export function doseReminderIds(medicineId, time, now = new Date()) {
  const suffix = reminderSuffix(medicineId, dayKey(now), time);
  return ["dose-" + suffix, "nudge-" + suffix];
}

// Work out which reminders should exist. Pure function: data in, list out (easy to test).
//   medicines: the active medicines from /medicines
//   doses:     today's doses from /today (we skip the ones already taken or skipped)
// Times are the phone's local time (the backend uses India time; the phone is in India too).
export function buildReminders({ medicines, doses, now = new Date(), days = REMINDER_DAYS, followUpMinutes = REMINDER_FOLLOWUP_MINUTES }) {
  // Today's finished doses, found by medicine name + time ("metformin|08:00")
  const finished = new Set(
    doses.filter((d) => d.status === "taken" || d.status === "skipped").map((d) => d.medicine_name.toLowerCase() + "|" + d.time)
  );
  const todayKey = dayKey(now);
  const reminders = [];

  for (let offset = 0; offset < days; offset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const key = dayKey(day);
    for (const med of medicines) {
      if (med.as_needed) continue; // "only when needed" medicines get no reminders
      for (const time of med.times) {
        if (key === todayKey && finished.has(med.name.toLowerCase() + "|" + time)) continue; // already done today
        const parts = time.split(":");
        const when = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(parts[0]), Number(parts[1]));
        const suffix = reminderSuffix(med.id, key, time);

        if (when > now) {
          const tablets = med.pills_per_dose + (med.pills_per_dose === 1 ? " tablet." : " tablets.");
          reminders.push({
            id: "dose-" + suffix,
            date: when,
            title: ("Time for " + med.name + " " + (med.strength || "")).trim(),
            body: tablets + (med.with_food ? " Take with food." : ""),
          });
        }
        // A gentle follow-up a little later
        const later = new Date(when.getTime() + followUpMinutes * 60 * 1000);
        if (later > now) {
          reminders.push({
            id: "nudge-" + suffix,
            date: later,
            title: "Did you take " + med.name + "?",
            body: "Open Saathi to mark it as taken.",
          });
        }
      }
    }
  }
  return reminders.sort((a, b) => a.date - b.date);
}

async function refresh(token) {
  // 1. Get fresh data. With no internet we stop here: the reminders already set keep working.
  let doses;
  let medicines;
  try {
    [doses, medicines] = await Promise.all([getJson("/today", token), getJson("/medicines", token)]);
  } catch (error) {
    return { ok: false, status: error.status, message: error.message };
  }

  // 2. Keep a saved copy with the time (offline mode will use it later)
  try {
    await storage.saveCache("today", doses);
    await storage.saveCache("medicines", medicines);
  } catch (error) {
    console.warn("Saathi: could not save the data copy:", error && error.message); // reminders can still be set
  }

  try {
    // 3. Reminders switched off: make sure none are left
    if (!(await storage.getRemindersEnabled())) {
      await notifications.cancelOurs();
      return { ok: true, scheduled: 0 };
    }
    // 4. Not allowed to show notifications: nothing to schedule
    if (!(await notifications.getPermission()).granted) return { ok: true, scheduled: 0, noPermission: true };

    // 5. Cancel our old reminders and set the new ones
    const reminders = buildReminders({ medicines, doses });
    await notifications.cancelOurs();
    await notifications.scheduleAll(reminders);
    return { ok: true, scheduled: reminders.filter((r) => r.id.startsWith("dose-")).length };
  } catch (error) {
    console.warn("Saathi: could not set the reminders:", error && error.message);
    return { ok: false, message: error && error.message };
  }
}

// Only one refresh runs at a time, so two quick calls cannot mix up the reminders.
// This never rejects: a problem is logged as a warning and the app keeps running.
let refreshChain = Promise.resolve();
export function refreshAndSchedule(token) {
  const run = refreshChain.then(() => refresh(token)).catch((error) => {
    console.warn("Saathi: reminder refresh failed:", error && error.message);
    return { ok: false, message: error && error.message };
  });
  refreshChain = run;
  return run;
}

// ---------- The action queue ----------
// Taken / Skip pressed while offline are saved on the phone, then sent when the connection is back.
// Each item: { doseId, action: "taken" | "skip", queuedAt }

// Changes to the saved queue happen one at a time, so two of them cannot overwrite each other
let queueChain = Promise.resolve();
function withQueueLock(task) {
  const run = queueChain.then(task);
  queueChain = run.catch(() => {});
  return run;
}

export function queueAction(doseId, action) {
  return withQueueLock(async () => {
    const items = await storage.getQueue();
    items.push({ doseId: doseId, action: action, queuedAt: new Date().toISOString() });
    await storage.saveQueue(items);
    return items.length;
  });
}

export async function queueLength() {
  return (await storage.getQueue()).length;
}

// What the offline screen does when Taken or Skip is pressed:
// 1. change the saved copy right away, 2. cancel that dose's reminder and follow-up, 3. add it to the queue
export async function recordOfflineAction(dose, action, now = new Date()) {
  const status = action === "skip" ? "skipped" : "taken";
  await queueAction(dose.id, action); // the most important step goes first
  try {
    await storage.updateCache("today", (doses) => doses.map((d) => (d.id === dose.id ? { ...d, status: status } : d)));
    const medicines = await storage.getCache("medicines");
    const med = medicines && medicines.data.find((m) => m.name.toLowerCase() === dose.medicine_name.toLowerCase());
    if (med) {
      await notifications.cancelReminders(doseReminderIds(med.id, dose.time, now));
      if (status === "taken") {
        // the server uses up tablets when a dose is taken, so do the same in the saved copy
        await storage.updateCache("medicines", (list) =>
          list.map((m) => {
            if (m.id !== med.id) return m;
            const stock = Math.max(0, m.stock - m.pills_per_dose);
            return { ...m, stock: stock, low_stock: stock <= m.refill_threshold };
          })
        );
      }
    }
  } catch (error) {
    console.warn("Saathi: could not update the saved copy:", error && error.message); // the action is queued anyway
  }
}

const keyOf = (item) => item.doseId + "|" + item.action + "|" + item.queuedAt;

// Send the queued actions, in order. Returns { sent, dropped, handled, remaining, stoppedBy }.
//   200  sent: removed from the queue
//   409  the server already has it: removed
//   404  the dose no longer exists: dropped
//   anything else (no internet, 401, server error): stop here and keep this one and all after it
let flushing = null;
export function flushQueue(token) {
  if (flushing) return flushing; // never two at once: a second call just shares the first
  flushing = doFlush(token).finally(() => {
    flushing = null;
  });
  return flushing;
}

async function doFlush(token) {
  const items = await storage.getQueue();
  const result = { sent: 0, dropped: 0, handled: 0, remaining: items.length, stoppedBy: null };
  const finished = new Set();

  for (const item of items) {
    const path = "/doses/" + item.doseId + (item.action === "skip" ? "/skip" : "/taken");
    try {
      await postJson(path, token);
      result.sent++;
      finished.add(keyOf(item));
    } catch (error) {
      if (error.status === 409) {
        finished.add(keyOf(item));
      } else if (error.status === 404) {
        result.dropped++;
        finished.add(keyOf(item));
      } else {
        result.stoppedBy = error.status || 0; // 0 = no connection
        break;
      }
    }
  }
  result.handled = finished.size;

  // Remove only what was handled. Actions added while we were sending stay in the queue.
  await withQueueLock(async () => {
    const now = await storage.getQueue();
    const rest = now.filter((item) => !finished.has(keyOf(item)));
    await storage.saveQueue(rest);
    result.remaining = rest.length;
  });
  return result;
}

// Send the queue, and if that went fine, refresh the data and the reminders.
// Used when the connection comes back, when the app comes to the front, and after login.
export async function syncQueue(token) {
  const result = await flushQueue(token);
  if (result.stoppedBy === null && result.handled > 0) await refreshAndSchedule(token);
  return result;
}
