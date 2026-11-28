// Runs the REAL stepLine function from backend/web/js/assistant.js (the "How I decided" lines) with
// stand-ins for the page, and feeds it normal and odd steps. A line must never be empty.
// Run by tests/test_assistant.py (or by hand: node tests/web_steps_check.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const source = fs.readFileSync(path.resolve(here, "../web/js/assistant.js"), "utf8");
const start = source.indexOf("  function stepLine(step) {");
assert.ok(start > 0, "stepLine not found in assistant.js");
const end = source.indexOf("\n  }\n", start) + 4;

// Stand-ins: el() makes {tag, children}; a badge is {badge: text}
const sandbox = {
  WHO: { ai: "AI", rules: "Rules table", app: "The app" },
  Saathi: { badge: (text) => ({ badge: text }) },
  el: (tag, props, children) => ({ tag, children: (children || []).filter((c) => c !== null) }),
  String,
};
vm.createContext(sandbox);
vm.runInContext(source.slice(start, end) + "\nthis.stepLine = stepLine;", sandbox);
const line = (step) => sandbox.stepLine(step).children.map((c) => (typeof c === "string" ? c : "[" + c.badge + "]")).join("").trim();

// Normal steps from the backend: {tool, by, what}
assert.equal(line({ tool: "rule_fired", by: "rules", what: "Rule R1: Pain-relief tablets. It is about: ibuprofen." }),
  "[Rules table] Rule R1: Pain-relief tablets. It is about: ibuprofen.");
assert.equal(line({ tool: "understand_goal", by: "ai", what: "The AI read what you typed." }), "[AI] The AI read what you typed.");
assert.equal(line({ tool: "wait_for_approval", by: "app", what: "Waiting." }), "[The app] Waiting.");

// Odd steps still show a sentence
assert.equal(line("A plain text step"), "A plain text step");                 // a step that is just text
assert.equal(line({ by: "ai", text: "Different field name" }), "[AI] Different field name");
assert.equal(line({ tool: "write_summary" }), "write_summary");                // no sentence: shows the step name
assert.equal(line({ by: "other", what: "Unknown helper" }), "[other] Unknown helper");

// And NEVER an empty line
for (const odd of ["", {}, { what: "" }, { by: "ai" }, { what: null, tool: "" }, { by: "rules", what: undefined }]) {
  const text = line(odd).replace(/\[[^\]]*\]/g, "").trim();
  assert.ok(text.length > 0, "empty line for " + JSON.stringify(odd));
}
console.log("step lines ok");
