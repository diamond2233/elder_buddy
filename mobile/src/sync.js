// Fetch today's doses and the medicines, keep a saved copy, and (re)schedule the reminders.
import { getJson } from "./api";
import { REMINDER_DAYS, REMINDER_FOLLOWUP_MINUTES } from "./config";
import * as notifications from "./notifications";
import * as storage from "./storage";

const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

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
      for (const time of med.times) {
        if (key === todayKey && finished.has(med.name.toLowerCase() + "|" + time)) continue; // already done today
        const parts = time.split(":");
        const when = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(parts[0]), Number(parts[1]));
        const suffix = med.id + "-" + key + "-" + time; // same dose = same id, so it can be cancelled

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
let queue = Promise.resolve();
export function refreshAndSchedule(token) {
  const run = queue.then(() => refresh(token)).catch((error) => {
    console.warn("Saathi: reminder refresh failed:", error && error.message);
    return { ok: false, message: error && error.message };
  });
  queue = run;
  return run;
}
