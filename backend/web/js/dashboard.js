/* Dashboard (caregiver): how the week is going, what was missed, what to refill,
   and how many AI plans are waiting. Each card loads on its own, so one problem
   does not hide the others. */
Saathi.start("dashboard", function (main, me) {
  const el = Saathi.el;
  const api = Saathi.api;
  const clear = Saathi.clear;

  // Elders do not have a dashboard: send them to Today
  if (me.role !== "caregiver") { Saathi.go("today", true); return; }

  // A card with a title and a body we can fill later
  function makeCard(title) {
    const body = el("div", {}, [el("p", { class: "muted", role: "status", text: "Loading..." })]);
    const card = el("section", { class: "card" }, [el("h2", { text: title }), body]);
    return { card: card, body: body };
  }

  const adherence = makeCard("This week");
  const today = makeCard("Missed today");
  const stock = makeCard("Time to refill");
  const waiting = makeCard("Waiting for you");

  // "Needs attention" is at the very top: one card per alert from GET /alerts
  const attention = { body: el("div", { class: "stack" }, [el("p", { class: "muted", role: "status", text: "Loading..." })]) };

  clear(main);
  main.appendChild(el("div", { class: "stack" }, [
    el("h1", { text: "Dashboard" }),
    el("section", { class: "stack" }, [el("h2", { text: "Needs attention" }), attention.body]),
    adherence.card, today.card, stock.card, waiting.card,
  ]));

  // Show a message inside a card if its data cannot be loaded
  function fail(box, e) {
    if (e.status === 401) return;
    clear(box.body);
    box.body.appendChild(Saathi.message(e.message, "error"));
  }

  // (a) Adherence over the last 7 days: a big percentage and 7 small bars
  async function loadAdherence() {
    try {
      const data = await api("/stats/adherence?days=7");
      const o = data.overall;
      clear(adherence.body);
      adherence.body.appendChild(el("p", { class: "big-number", text: o.percent === null ? "No data yet" : Math.round(o.percent) + "%" }));
      adherence.body.appendChild(el("p", { class: "muted", text: "of doses taken in the last 7 days" }));
      adherence.body.appendChild(el("p", { text: "Taken " + o.taken + " · Missed " + o.missed + " · Skipped " + o.skipped }));

      const bars = el("div", { class: "bars" }, data.days.map(function (d) {
        const parts = d.date.split("-").map(Number);
        const day = new Date(parts[0], parts[1] - 1, parts[2]);
        const label = d.percent === null ? "no doses" : Math.round(d.percent) + "% taken";
        const fill = el("div", { class: "bar-fill" });
        fill.style.height = (d.percent === null ? 0 : d.percent) + "%";
        return el("div", { class: "bar-col", role: "img", "aria-label": day.toLocaleDateString(undefined, { weekday: "long" }) + ": " + label }, [
          el("div", { class: "bar-track" }, [fill]),
          el("div", { class: "bar-day", text: day.toLocaleDateString(undefined, { weekday: "short" }) }),
          el("div", { class: "bar-value", text: d.percent === null ? "-" : Math.round(d.percent) + "%" }),
        ]);
      }));
      adherence.body.appendChild(bars);
    } catch (e) { fail(adherence, e); }
  }

  // (b) Doses that were missed today
  async function loadToday() {
    try {
      const doses = await api("/today");
      const missed = doses.filter(function (d) { return d.status === "missed"; });
      clear(today.body);
      if (!missed.length) {
        today.body.appendChild(el("p", { text: "No missed doses today." }));
        return;
      }
      today.body.appendChild(el("ul", { class: "plain" }, missed.map(function (d) {
        return el("li", {}, [Saathi.statusBadge("missed"), " " + d.medicine_name + (d.strength ? " " + d.strength : "") + " at " + Saathi.formatTime(d.time)]);
      })));
    } catch (e) { fail(today, e); }
  }

  // (c) Medicines running low
  async function loadStock() {
    try {
      const meds = await api("/medicines");
      const low = meds.filter(function (m) { return m.low_stock; });
      clear(stock.body);
      if (!meds.length) {  // a brand new family: nothing added yet
        stock.body.appendChild(el("div", { class: "stack" }, [
          el("p", { text: "No medicines yet. Add one or ask the Assistant." }),
          el("a", { class: "btn", href: "medicines.html", text: "Add a medicine" }),
          el("a", { class: "btn btn-secondary", href: "assistant.html", text: "Ask Saathi" }),
        ]));
        return;
      }
      if (!low.length) {
        stock.body.appendChild(el("p", { text: "Nothing to refill right now." }));
        return;
      }
      stock.body.appendChild(el("ul", { class: "plain" }, low.map(function (m) {
        return el("li", { text: m.name + ": " + m.stock + (m.stock === 1 ? " tablet left" : " tablets left") + " (refill at " + m.refill_threshold + ")" });
      })));
    } catch (e) { fail(stock, e); }
  }

  // (d) AI plans waiting for approval
  async function loadWaiting() {
    try {
      const plans = await api("/assistant/plans?status=pending");
      clear(waiting.body);
      waiting.body.appendChild(el("p", { text: plans.length === 0 ? "No plans waiting." : plans.length + (plans.length === 1 ? " plan is" : " plans are") + " waiting for you." }));
      if (plans.length) waiting.body.appendChild(el("a", { class: "btn", href: "assistant.html", text: "Open Ask Saathi" }));
    } catch (e) { fail(waiting, e); }
  }

  // (e) Needs attention: missed doses, medicines often missed, medicines running low
  const LABELS = { missed: ["Missed", "bad"], refill: ["Refill", "warn"], repeat: ["Often missed", "warn"] };

  async function loadAttention() {
    try {
      const alerts = await api("/alerts");
      clear(attention.body);
      if (!alerts.length) {
        attention.body.appendChild(el("div", { class: "card empty" }, [el("p", { text: "Nothing needs attention." })]));
        return;
      }
      alerts.forEach(function (alert) { attention.body.appendChild(alertCard(alert)); });
    } catch (e) { fail(attention, e); }
  }

  function alertCard(alert) {
    const label = LABELS[alert.type] || [alert.type, "plain"];
    const parts = [
      el("div", { class: "row" }, [Saathi.badge(label[0], label[1])]),
      el("h3", { text: alert.title }),
      el("p", { text: alert.detail }),
    ];
    if (alert.type === "missed") {
      const button = Saathi.button("Mark as taken", "big", function () { markTaken(alert, button); },
        { "aria-label": "Mark " + alert.title + " as taken" });
      parts.push(button);
    } else if (alert.type === "refill") {
      parts.push(Saathi.button("I refilled", "big", function () { openRefill(alert); },
        { "aria-label": "I refilled " + alert.title }));
    }  // "Often missed" has no button
    return el("article", { class: "card card-flag stack" }, parts);
  }

  async function markTaken(alert, button) {
    button.disabled = true;  // stop double taps
    try {
      await api("/doses/" + alert.doseId + "/taken", { method: "POST" });
    } catch (e) {
      if (e.status === 401) return;
      // 409 means it was already done (for example from another phone): just refresh
      if (e.status !== 409) { attention.body.insertBefore(Saathi.message(e.message, "error"), attention.body.firstChild); }
    }
    refreshAll();
  }

  // A simple full-screen sheet: "How many tablets did you add?"
  function openRefill(alert) {
    const before = document.activeElement;
    const amount = el("input", { id: "refill-amount", type: "number", min: "1", inputmode: "numeric" });
    const formError = el("div");
    const saveBtn = Saathi.button("Save", "big", save);
    const sheet = el("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": "I refilled" }, [
      el("div", { class: "wrap" }, [
        el("h1", { text: "I refilled" }),
        el("p", { class: "muted", text: alert.title.replace("Refill soon: ", "") }),
        el("div", { class: "field" }, [el("label", { for: "refill-amount", text: "How many tablets did you add?" }), amount]),
        formError,
        el("div", { class: "stack" }, [saveBtn, Saathi.button("Cancel", "secondary", close)]),
      ]),
    ]);
    function close() {
      document.removeEventListener("keydown", onKey);
      sheet.remove();
      if (before && before.focus) before.focus();
    }
    function onKey(event) { if (event.key === "Escape") close(); }
    document.addEventListener("keydown", onKey);

    async function save() {
      clear(formError);
      const tablets = parseInt(amount.value, 10);
      if (!(tablets >= 1)) { formError.appendChild(Saathi.message("Please type a number of 1 or more.", "error")); return; }
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";
      try {
        await api("/medicines/" + alert.medicineId + "/refill", { method: "POST", json: { tablets: tablets } });
        close();
        refreshAll();
      } catch (e) {
        if (e.status === 401) return;
        formError.appendChild(Saathi.message(e.message, "error"));
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
      }
    }
    document.body.appendChild(sheet);
    amount.focus();
  }

  // ---------- Keep the whole dashboard fresh ----------
  // Every 15 seconds while the page is visible, when it becomes visible again, and after any button.
  let refreshing = false;
  async function refreshAll() {
    if (refreshing) return;
    refreshing = true;
    try {
      await Promise.all([loadAttention(), loadAdherence(), loadToday(), loadStock(), loadWaiting()]);
    } finally {
      refreshing = false;
    }
  }
  setInterval(function () { if (!document.hidden) refreshAll(); }, 15000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refreshAll(); });

  return refreshAll();
});
