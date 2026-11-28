// Checks the phone's reminder logic (mobile/src/sync.js, buildReminders) in plain Node.
// The phone-only libraries are replaced by empty stand-ins, because only the date logic is tested here.
// Run by tests/test_web.py (or by hand: node tests/phone_logic_check.mjs).
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const hooks = `
export async function resolve(specifier, context, next) {
  if (["./api", "./notifications", "./storage"].includes(specifier)) {
    return { url: "data:text/javascript,export const getJson = () => {};", shortCircuit: true };
  }
  // The phone code writes imports without ".js" (Metro allows it, Node does not)
  if (specifier.startsWith("./") && !/\\.\\w+$/.test(specifier)) return next(specifier + ".js", context);
  return next(specifier, context);
}`;
register("data:text/javascript," + encodeURIComponent(hooks), import.meta.url);

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const syncUrl = pathToFileURL(path.resolve(here, "../../mobile/src/sync.js")).href;
const { buildReminders } = await import(syncUrl);

const medicines = [
  { id: 1, name: "Amlodipine", strength: "5 mg", pills_per_dose: 1, with_food: false, times: ["08:00"] },
  { id: 2, name: "Metformin", strength: "500 mg", pills_per_dose: 2, with_food: true, times: ["08:00", "20:00"] },
];
const dose = (name, time, status) => ({ id: 1, medicine_name: name, strength: "", time, with_food: false, status });
const ids = (list) => list.map((r) => r.id);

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

console.log("phone logic ok");
