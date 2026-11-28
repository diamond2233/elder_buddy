/* Ask Saathi screen: type your medicines, get a DRAFT plan, a caregiver approves it.
   The AI only reads the words. The safety flags you see here come from a fixed rules table. */
Saathi.start("assistant", function (main, me) {
  const el = Saathi.el;
  const api = Saathi.api;
  const clear = Saathi.clear;
  const isCaregiver = me.role === "caregiver";
  const MAX_CHARS = 500;
  const WHO = { ai: "AI", rules: "Rules table", app: "The app" };  // who did each step

  // ---------- The page ----------
  const pendingBox = el("div", { class: "stack" });
  const statusBox = el("div", { role: "status" });
  const planBox = el("div", { class: "stack" });

  const goalInput = el("textarea", { id: "goal", maxLength: MAX_CHARS, "aria-describedby": "goal-hint goal-count" });
  const counter = el("p", { id: "goal-count", class: "counter", text: "0 / " + MAX_CHARS });
  goalInput.addEventListener("input", function () { counter.textContent = goalInput.value.length + " / " + MAX_CHARS; });
  const makeBtn = Saathi.button("Make a plan", "big", makePlan);

  clear(main);
  main.appendChild(el("div", { class: "stack" }, [
    el("h1", { text: "Ask Saathi" }),
    isCaregiver ? el("section", { class: "stack" }, [el("h2", { text: "Plans waiting for you" }), pendingBox]) : null,
    el("section", { class: "card" }, [
      el("label", { for: "goal", text: "Your medicines" }),
      el("p", { id: "goal-hint", class: "hint", text: "Tell me your medicines. You can tap the microphone on your keyboard to speak." }),
      goalInput,
      counter,
      el("div", { class: "spacer" }),
      makeBtn,
    ]),
    statusBox,
    planBox,
  ]));

  // ---------- Plans waiting (caregiver) ----------

  async function loadPending() {
    if (!isCaregiver) return;
    try {
      const plans = await api("/assistant/plans?status=pending");
      clear(pendingBox);
      if (!plans.length) {
        pendingBox.appendChild(el("div", { class: "card empty" }, [el("p", { text: "No plans waiting." })]));
        return;
      }
      plans.forEach(function (plan) {
        const goal = plan.goal.length > 120 ? plan.goal.slice(0, 120) + "..." : plan.goal;
        pendingBox.appendChild(el("article", { class: "card" }, [
          el("p", { text: goal }),
          el("p", { class: "muted small", text: new Date(plan.created_at).toLocaleString() }),
          Saathi.button("Open plan", "secondary", function () { showPlan(plan); }),
        ]));
      });
    } catch (e) {
      if (e.status === 401) return;
      clear(pendingBox);
      pendingBox.appendChild(Saathi.message(e.message, "error"));
    }
  }

  // ---------- Making a plan ----------

  async function makePlan() {
    const goal = goalInput.value.trim();
    clear(statusBox);
    if (!goal) {
      statusBox.appendChild(Saathi.message("Please tell me your medicines first.", "error"));
      return;
    }
    makeBtn.disabled = true;
    makeBtn.textContent = "Thinking...";
    clear(planBox);
    statusBox.appendChild(el("p", { class: "muted", text: "Thinking... this can take a few seconds." }));
    try {
      const plan = await api("/assistant/plan", { method: "POST", json: { goal: goal } });
      clear(statusBox);
      showPlan(plan);
      loadPending();
    } catch (e) {
      if (e.status === 401) return;
      clear(statusBox);
      statusBox.appendChild(Saathi.message(e.message, "error"));
    }
    makeBtn.disabled = false;
    makeBtn.textContent = "Make a plan";
  }

  // The answer to "what medicine should I take?": a kind message. No plan, no Approve button, nothing saved.
  function adviceView(answer) {
    return el("section", { class: "card stack" }, [
      el("h2", { text: "Please ask a doctor or pharmacist" }),
      el("p", { text: answer.message }),
      Saathi.readAloudButton(function () { return answer.message; }),
      el("p", { class: "muted small", text: answer.disclaimer }),
    ]);
  }

  function showPlan(plan) {
    clear(statusBox);
    clear(planBox);
    if (plan.kind === "advice") {
      planBox.appendChild(adviceView(plan));
      planBox.scrollIntoView();
      return;
    }
    planBox.appendChild(planView(plan));
    planBox.scrollIntoView();
  }

  // ---------- Showing a plan ----------

  function unique(list) { return list.filter(function (x, i) { return list.indexOf(x) === i; }); }

  // One line of "How I decided". A step is {by, what}. If a step arrives as plain text, or with a
  // different field, we still show it. A step with no text gives null, so its number is never drawn.
  function stepLine(step) {
    const isText = typeof step === "string";
    const raw = isText ? step : (step && (step.what || step.text || step.title));
    const sentence = typeof raw === "string" ? raw.trim() : "";
    if (!sentence) return null;
    const who = !isText && step.by ? WHO[step.by] || step.by : null;
    return el("li", {}, [who ? Saathi.badge(who, "plain") : null, who ? " " : null, sentence]);
  }

  function planView(plan) {
    const askFlags = plan.flags.filter(function (f) { return f.severity === "ask_doctor"; });
    const infoFlags = plan.flags.filter(function (f) { return f.severity !== "ask_doctor"; });
    const parts = [];

    // Summary
    parts.push(el("section", { class: "card stack" }, [
      el("h2", { text: "Your draft plan" }),
      el("p", { text: plan.summary }),
      el("p", { class: "muted small", text: plan.source === "ai"
        ? "Your words were read by AI. The safety checks below were made by a fixed rules table, not by AI."
        : "The AI was not available, so a simple reader was used. The safety checks below still ran." }),
      Saathi.readAloudButton(function () { return Saathi.speech.plan(plan); }),
    ]));

    // Things to ask the doctor
    if (askFlags.length) {
      parts.push(el("h2", { text: "Things to ask your doctor or pharmacist" }));
      askFlags.forEach(function (f) {
        parts.push(el("article", { class: "card card-flag" }, [
          el("h3", { text: f.title }),
          f.applies_to.length ? el("p", { class: "muted", text: "About: " + unique(f.applies_to).join(", ") }) : null,
          f.detail ? el("p", { text: f.detail }) : null,
          el("p", { text: f.why }),
          el("p", {}, [el("strong", { text: "Ask: " }), f.question_for_doctor]),
        ]));
      });
    } else {
      parts.push(el("p", { class: "note", text: "My simple checks found nothing to ask about. They only cover common medicines, so please still show this list to your doctor or pharmacist." }));
    }
    infoFlags.forEach(function (f) {
      parts.push(el("article", { class: "card" }, [
        el("h3", { text: "Good to know: " + f.title }),
        f.applies_to.length ? el("p", { class: "muted", text: "About: " + unique(f.applies_to).join(", ") }) : null,
        f.detail ? el("p", { text: f.detail }) : null,
        el("p", { text: f.why }),
      ]));
    });

    // The medicines I understood, with times and precautions
    parts.push(el("h2", { text: "Medicines I understood" }));
    if (!plan.items.length) {
      parts.push(el("div", { class: "card empty" }, [el("p", { text: "I could not find a medicine name. Please type the real names from the strip or prescription." })]));
    } else {
      // The "times are only suggestions" note matters only if some medicine has times
      if (plan.items.some(function (i) { return !i.as_needed; })) parts.push(el("p", { class: "note note-warn", text: plan.times_note }));
      plan.items.forEach(function (item) { parts.push(itemCard(item)); });
    }

    // Only when this plan names a medicine that is already on the list
    if (plan.already_listed && plan.already_listed.length) {
      parts.push(el("p", { class: "note" }, [
        el("strong", { text: "Already on your list: " }),
        plan.already_listed.join(", ") + ". These were checked together with this plan.",
      ]));
    }

    // How I decided (collapsed). Steps without text are left out, so there is never an empty line.
    const stepLines = (plan.steps || []).map(stepLine).filter(Boolean);
    if (stepLines.length) {
      parts.push(el("details", {}, [
        el("summary", { text: "How I decided" }),
        el("ol", {}, stepLines),
      ]));
    }

    parts.push(el("p", { class: "muted small", text: plan.disclaimer }));
    parts.push(decisionArea(plan));
    return el("div", { class: "stack" }, parts);
  }

  function itemCard(item) {
    const name = item.generic_name && item.generic_name.toLowerCase() !== item.name_as_said.toLowerCase()
      ? item.name_as_said + " (" + item.generic_name + ")" : item.name_as_said;
    return el("article", { class: "card" }, [
      el("h3", { text: name }),
      item.confirm_text ? el("p", { class: "note note-warn", text: item.confirm_text }) : null,
      !item.recognised ? el("p", { class: "note note-warn", text: "I do not know this medicine name, so I could not check it." }) : null,
      el("p", { text: item.dose_text ? "Dose: " + item.dose_text : "Dose: not given" }),
      item.purpose ? el("p", { text: "For: " + item.purpose }) : null,
      item.as_needed
        ? el("p", {}, [Saathi.badge("When needed", "ok"), " Only when needed. No reminders."])
        : el("p", {}, [el("strong", { text: "Suggested times: " }), item.times.map(Saathi.formatTime).join(", ")]),
      item.with_food ? el("div", { class: "row" }, [Saathi.badge("With food", "plain")]) : null,
      item.precautions.length ? el("ul", { class: "plain" }, item.precautions.map(function (p) { return el("li", { text: p }); })) : null,
    ]);
  }

  // ---------- Approve or reject (caregiver) ----------

  function decisionArea(plan) {
    if (plan.status !== "pending") {
      return el("p", { class: "note", text: "This plan was " + plan.status + "." });
    }
    if (!isCaregiver) {
      return el("p", { class: "note note-warn", text: "Your caregiver needs to approve this plan." });
    }

    const resultBox = el("div", { role: "status" });
    const approveBtn = Saathi.button("Approve", "big", approve);
    const rejectBtn = Saathi.button("Reject", "danger", reject);
    let ackBox = null;
    if (plan.needs_acknowledgement) {
      // Approve stays switched off until this box is ticked
      ackBox = el("input", { type: "checkbox", id: "ack" });
      approveBtn.disabled = true;
      ackBox.addEventListener("change", function () { approveBtn.disabled = !ackBox.checked; });
    }

    async function approve() {
      setBusy(true);
      try {
        const result = await api("/assistant/plans/" + plan.id + "/approve", { method: "POST", json: { acknowledged: ackBox ? ackBox.checked : false } });
        clear(planBox);
        planBox.appendChild(savedView(result));
        loadPending();
      } catch (e) {
        if (e.status === 401) return;
        clear(resultBox);
        resultBox.appendChild(Saathi.message(e.message, "error"));
        setBusy(false);
      }
    }

    async function reject() {
      setBusy(true);
      try {
        const result = await api("/assistant/plans/" + plan.id + "/reject", { method: "POST" });
        clear(planBox);
        planBox.appendChild(Saathi.message(result.message, "ok"));
        loadPending();
      } catch (e) {
        if (e.status === 401) return;
        clear(resultBox);
        resultBox.appendChild(Saathi.message(e.message, "error"));
        setBusy(false);
      }
    }

    function setBusy(busy) {
      rejectBtn.disabled = busy;
      approveBtn.disabled = busy || (ackBox ? !ackBox.checked : false);
    }

    return el("section", { class: "card" }, [
      el("h2", { text: "Your decision" }),
      el("p", { text: "Nothing is saved until you tap Approve." }),
      ackBox ? el("label", { class: "check" }, [ackBox, "I will ask my doctor or pharmacist about the flagged items"]) : null,
      el("div", { class: "stack" }, [approveBtn, rejectBtn]),
      resultBox,
    ]);
  }

  // After Approve: what was saved
  function savedView(result) {
    const lines = result.created.map(function (m) {
      return el("li", { text: m.name + (m.strength ? " " + m.strength : "") + " at " + m.times.map(Saathi.formatTime).join(", ") });
    });
    return el("section", { class: "card stack" }, [
      el("h2", { text: "Saved" }),
      el("p", { text: result.message }),
      lines.length ? el("ul", { class: "plain" }, lines) : null,
      result.skipped.length ? el("p", { class: "muted", text: "Already in your list: " + result.skipped.map(function (s) { return s.name; }).join(", ") }) : null,
      el("a", { class: "btn", href: "today.html", text: "See today's medicines" }),
    ]);
  }

  return loadPending();
});
