/* Medicines screen: search, filter, and (for caregivers) add / edit / delete.
   Elders only see the list. */
Saathi.start("medicines", function (main, me) {
  const el = Saathi.el;
  const api = Saathi.api;
  const clear = Saathi.clear;
  const isCaregiver = me.role === "caregiver";

  let meds = [];        // the list from the server
  let filter = "all";   // "all", "low" or "food"
  let query = "";       // the search words
  let searchTimer = null;

  // ---------- The top of the page ----------
  const errorBox = el("div");
  const list = el("div", { class: "stack" });

  const searchInput = el("input", { id: "search", type: "search", placeholder: "Name or what it is for" });
  searchInput.addEventListener("input", function () {
    clearTimeout(searchTimer);  // wait until the typing pauses
    searchTimer = setTimeout(function () { query = searchInput.value.trim(); loadMeds(); }, 300);
  });

  const chipDefs = [["all", "All"], ["low", "Low stock"], ["food", "With food"]];
  const chips = el("div", { class: "chips", role: "group", "aria-label": "Show" }, chipDefs.map(function (def) {
    return el("button", {
      type: "button", class: "chip", text: def[1], "data-filter": def[0],
      "aria-pressed": def[0] === filter ? "true" : "false",
      onclick: function () { filter = def[0]; updateChips(); draw(); },
    });
  }));

  function updateChips() {
    Array.prototype.forEach.call(chips.children, function (chip) {
      chip.setAttribute("aria-pressed", chip.getAttribute("data-filter") === filter ? "true" : "false");
    });
  }

  clear(main);
  main.appendChild(el("div", { class: "stack" }, [
    el("h1", { text: "Medicines" }),
    isCaregiver ? Saathi.button("Add medicine", "big", function () { openForm(null); }) : null,
    el("div", { class: "field" }, [el("label", { for: "search", text: "Search" }), searchInput]),
    chips,
    errorBox,
    list,
  ]));

  // ---------- Loading and drawing ----------

  async function loadMeds() {
    try {
      meds = await api("/medicines" + (query ? "?q=" + encodeURIComponent(query) : ""));
      clear(errorBox);
      draw();
    } catch (e) {
      if (e.status === 401) return;
      clear(errorBox);
      errorBox.appendChild(Saathi.message(e.message, "error"));
    }
  }

  function draw() {
    clear(list);
    const shown = meds.filter(function (m) {
      if (filter === "low") return m.low_stock;
      if (filter === "food") return m.with_food;
      return true;
    });
    if (!shown.length) {
      const nothingAtAll = !meds.length && !query;
      list.appendChild(el("div", { class: "card empty" }, [
        el("p", { text: nothingAtAll ? "No medicines yet" : "No medicines found" }),
        el("p", { class: "small", text: nothingAtAll
          ? (isCaregiver ? "Tap Add medicine, or use Ask Saathi to make a plan." : "Your caregiver will add them here.")
          : "Try other words or another filter." }),
      ]));
      return;
    }
    shown.forEach(function (m) { list.appendChild(medicineCard(m)); });
  }

  function medicineCard(m) {
    const badges = [];
    if (m.low_stock) badges.push(Saathi.badge("! Low stock", "warn"));
    if (m.with_food) badges.push(Saathi.badge("With food", "plain"));
    // "Only when needed" medicines show a badge (and when one was last taken) instead of times
    if (m.as_needed) badges.unshift(Saathi.badge("When needed", "ok"));
    const timesText = m.times.length ? m.times.map(Saathi.formatTime).join(", ") : "No times set";
    const left = m.stock + (m.stock === 1 ? " tablet left" : " tablets left");

    const actionBox = el("div", { class: "stack" });
    const card = el("article", { class: "card" }, [
      el("h3", { text: m.name }),
      m.strength || m.purpose ? el("p", { text: [m.strength, m.purpose].filter(Boolean).join(" · ") }) : null,
      m.as_needed
        ? (m.last_taken_at ? el("p", { class: "muted", text: Saathi.lastTakenText(m.last_taken_at) }) : null)
        : el("p", { class: "muted", text: "Times: " + timesText }),
      el("p", { text: left }),
      badges.length ? el("div", { class: "row" }, badges) : null,
      isCaregiver ? actionBox : null,
    ]);

    // Edit and Delete (caregiver only). Delete asks "Are you sure?" first.
    function showActions() {
      clear(actionBox);
      actionBox.appendChild(Saathi.button("Edit", "secondary", function () { openForm(m); }, { "aria-label": "Edit " + m.name }));
      actionBox.appendChild(Saathi.button("Delete", "danger", showSure, { "aria-label": "Delete " + m.name }));
    }
    function showSure() {
      clear(actionBox);
      actionBox.appendChild(Saathi.message("Are you sure you want to delete " + m.name + "?", "warn"));
      actionBox.appendChild(Saathi.button("Yes, delete", "danger", function () { remove(m, actionBox); }));
      actionBox.appendChild(Saathi.button("No, keep it", "secondary", showActions));
    }
    if (isCaregiver) showActions();
    return card;
  }

  async function remove(m, actionBox) {
    try {
      await api("/medicines/" + m.id, { method: "DELETE" });
      await loadMeds();
    } catch (e) {
      if (e.status === 401) return;
      clear(actionBox);
      actionBox.appendChild(Saathi.message(e.message, "error"));
    }
  }

  // ---------- The add / edit form (full-screen sheet) ----------

  function openForm(med) {
    const before = document.activeElement;
    let times = med ? med.times.slice() : [];

    function field(id, labelText, input, hint) {
      return el("div", { class: "field" }, [el("label", { for: id, text: labelText }), input, hint ? el("p", { class: "hint", text: hint }) : null]);
    }
    const nameIn = el("input", { id: "f-name", type: "text", value: med ? med.name : "", autocomplete: "off" });
    const strengthIn = el("input", { id: "f-strength", type: "text", value: med ? med.strength : "", autocomplete: "off" });
    const purposeIn = el("input", { id: "f-purpose", type: "text", value: med ? med.purpose : "", autocomplete: "off" });
    const pillsIn = el("input", { id: "f-pills", type: "number", min: "1", inputmode: "numeric", value: med ? med.pills_per_dose : 1 });
    const stockIn = el("input", { id: "f-stock", type: "number", min: "0", inputmode: "numeric", value: med ? med.stock : 0 });
    const refillIn = el("input", { id: "f-refill", type: "number", min: "0", inputmode: "numeric", value: med ? med.refill_threshold : 5 });
    const foodIn = el("input", { type: "checkbox", checked: med ? med.with_food : false });
    const neededIn = el("input", { type: "checkbox", checked: med ? med.as_needed : false });
    const timeIn = el("input", { id: "f-time", type: "time", value: "08:00" });

    // The list of times: each one can be removed, new ones are added below
    const timeList = el("ul", { class: "plain" });
    function drawTimes() {
      clear(timeList);
      if (!times.length) timeList.appendChild(el("li", { class: "muted", text: "No times yet." }));
      times.forEach(function (t) {
        timeList.appendChild(el("li", {}, [
          el("div", { class: "row" }, [
            el("strong", { text: Saathi.formatTime(t) }),
            el("button", { type: "button", class: "linkbtn", text: "Remove", "aria-label": "Remove " + Saathi.formatTime(t),
              onclick: function () { times = times.filter(function (x) { return x !== t; }); drawTimes(); } }),
          ]),
        ]));
      });
    }
    drawTimes();
    const addTime = Saathi.button("Add this time", "secondary", function () {
      if (timeIn.value && times.indexOf(timeIn.value) === -1) { times.push(timeIn.value); times.sort(); drawTimes(); }
    });

    // The times part of the form. It is hidden when "Only when needed" is ticked.
    const timesBox = el("div", {}, [
      el("h2", { text: "Times each day" }),
      timeList,
      field("f-time", "Pick a time", timeIn),
      addTime,
    ]);
    function showTimesBox() { timesBox.hidden = neededIn.checked; }
    neededIn.addEventListener("change", showTimesBox);
    showTimesBox();

    const formError = el("div");
    const saveBtn = Saathi.button("Save", "big", save);
    const cancelBtn = Saathi.button("Cancel", "secondary", close);

    const sheet = el("div", { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": med ? "Edit medicine" : "Add medicine" }, [
      el("div", { class: "wrap" }, [
        el("h1", { text: med ? "Edit medicine" : "Add medicine" }),
        field("f-name", "Medicine name", nameIn),
        field("f-strength", "Strength", strengthIn, "For example 500 mg. Copy it from the strip."),
        field("f-purpose", "What it is for", purposeIn, "For example Blood pressure."),
        field("f-pills", "Tablets per dose", pillsIn),
        field("f-stock", "Tablets in stock", stockIn),
        field("f-refill", "Tell me to refill when this many are left", refillIn),
        el("label", { class: "check" }, [foodIn, "Take with food"]),
        el("label", { class: "check" }, [neededIn, "Only when needed (no reminders)"]),
        timesBox,
        el("div", { class: "spacer" }),
        formError,
        el("div", { class: "stack" }, [saveBtn, cancelBtn]),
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
      const body = {
        name: nameIn.value.trim(), strength: strengthIn.value.trim(), purpose: purposeIn.value.trim(),
        pills_per_dose: parseInt(pillsIn.value, 10), stock: parseInt(stockIn.value, 10),
        refill_threshold: parseInt(refillIn.value, 10), with_food: foodIn.checked,
        as_needed: neededIn.checked, times: neededIn.checked ? [] : times,  // "only when needed" has no times
      };
      let problem = "";
      if (!body.name) problem = "Please type the medicine name.";
      else if (!(body.pills_per_dose >= 1)) problem = "Tablets per dose must be 1 or more.";
      else if (!(body.stock >= 0) || !(body.refill_threshold >= 0)) problem = "Please type a number for the tablets.";
      else if (!neededIn.checked && !times.length) problem = "Please add at least one time.";
      if (problem) { formError.appendChild(Saathi.message(problem, "error")); return; }

      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";
      try {
        if (med) await api("/medicines/" + med.id, { method: "PATCH", json: body });
        else await api("/medicines", { method: "POST", json: body });
        close();
        await loadMeds();
      } catch (e) {
        if (e.status === 401) return;
        formError.appendChild(Saathi.message(e.message, "error"));
        saveBtn.disabled = false;
        saveBtn.textContent = "Save";
      }
    }

    document.body.appendChild(sheet);
    nameIn.focus();
  }

  return loadMeds();
});
