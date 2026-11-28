/* Today screen: the doses to take today, with big Taken / Skip buttons.
   It reloads itself every 60 seconds so "Missed" shows up without any button press. */
Saathi.start("today", function (main, me) {
  const el = Saathi.el;
  const api = Saathi.api;
  const clear = Saathi.clear;

  let loadedOnce = false;  // has the list been shown at least once?

  // ---------- The top card: greeting, date and "2 of 3 taken" ----------
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const dateText = new Date().toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });

  const progressText = el("p", { class: "big-time", text: "" });
  const progressFill = el("span");
  let todaysDoses = []; // the latest list, so "Read aloud" always reads fresh data
  const hello = el("section", { class: "card stack" }, [
    el("div", {}, [
      el("h1", { text: greeting + ", " + me.name }),
      el("p", { class: "muted", text: dateText }),
      progressText,
      el("div", { class: "progress", "aria-hidden": "true" }, [progressFill]),
    ]),
    Saathi.readAloudButton(function () { return Saathi.speech.today(todaysDoses); }),
  ]);

  const errorBox = el("div");
  const list = el("div", { class: "stack" });
  const neededBox = el("div", { class: "stack" });  // the "When needed" section, under the scheduled doses
  clear(main);
  main.appendChild(el("div", { class: "stack" }, [hello, errorBox, list, neededBox]));

  // ---------- Loading and drawing ----------

  let neededMeds = [];   // "only when needed" medicines
  let medicineCount = -1;  // how many medicines the family has (-1 = not known yet)
  const justSaved = {};  // medicine id -> when "I took one" was saved (shows "Saved" for a few seconds)

  async function load() {
    try {
      const doses = await api("/today");
      // The medicines list gives us the "When needed" ones. If it fails, keep what we had.
      try {
        const meds = await api("/medicines");
        medicineCount = meds.length;
        neededMeds = meds.filter(function (m) { return m.as_needed; });
      } catch (e2) { if (e2.status === 401) return; }
      clear(errorBox);
      draw(doses);
      drawNeeded();
      loadedOnce = true;
    } catch (e) {
      if (e.status === 401) return;
      if (!loadedOnce) clear(list);  // nothing to show yet, so remove the "Loading" line
      clear(errorBox);
      errorBox.appendChild(Saathi.message(e.message, "error"));  // later failures keep the old list on screen
    }
  }

  function draw(doses) {
    todaysDoses = doses;
    const taken = doses.filter(function (d) { return d.status === "taken"; }).length;
    progressText.textContent = doses.length ? taken + " of " + doses.length + " taken" : "Nothing to take today";
    progressFill.style.width = doses.length ? Math.round((100 * taken) / doses.length) + "%" : "0%";

    clear(list);
    if (!doses.length) {
      if (medicineCount === 0) {  // a brand new family: nothing added yet
        const isCaregiver = me.role === "caregiver";
        list.appendChild(el("div", { class: "card stack" }, [
          el("h2", { text: "No medicines yet" }),
          el("p", { text: isCaregiver ? "Add one or ask the Assistant." : "Your caregiver can add them." }),
          isCaregiver ? el("a", { class: "btn btn-big", href: "medicines.html", text: "Add a medicine" }) : null,
          isCaregiver ? el("a", { class: "btn btn-secondary", href: "assistant.html", text: "Ask Saathi" }) : null,
        ]));
      } else {
        list.appendChild(el("div", { class: "card empty" }, [
          el("p", { text: "No medicines are due today." }),
          el("p", { class: "small", text: "Your caregiver can add medicines on the Medicines page." }),
        ]));
      }
      return;
    }
    doses.forEach(function (dose) { list.appendChild(doseCard(dose)); });
  }

  // ---------- One card per dose ----------

  function doseCard(dose) {
    const done = dose.status === "taken" || dose.status === "skipped";
    const badges = [Saathi.statusBadge(dose.status)];
    if (dose.with_food) badges.unshift(Saathi.badge("With food", "plain"));

    const parts = [
      el("h3", { text: dose.medicine_name }),
      el("p", { class: "big-time", text: Saathi.formatTime(dose.time) }),
      dose.strength ? el("p", { class: "muted", text: dose.strength }) : null,
      el("div", { class: "row" }, badges),
    ];

    if (dose.status === "pending") {
      const takenBtn = Saathi.button("Taken", "big", function () { act(dose, "taken", buttons); }, { "aria-label": "Mark " + dose.medicine_name + " as taken" });
      const skipBtn = Saathi.button("Skip", "secondary", function () { act(dose, "skip", buttons); }, { "aria-label": "Skip " + dose.medicine_name });
      const buttons = [takenBtn, skipBtn];
      parts.push(el("div", { class: "stack" }, buttons));
    } else if (dose.status === "missed") {
      const nowBtn = Saathi.button("Take it now", "big", function () { act(dose, "taken", buttons); }, { "aria-label": "Take " + dose.medicine_name + " now" });
      const buttons = [nowBtn];
      parts.push(el("div", { class: "stack" }, buttons));
    }
    return el("article", { class: "card" + (done ? " card-done" : "") }, parts);
  }

  // ---------- "When needed": medicines with no schedule, and an "I took one" button ----------

  function drawNeeded() {
    clear(neededBox);
    if (!neededMeds.length) return;
    neededBox.appendChild(el("h2", { text: "When needed" }));
    neededMeds.forEach(function (med) {
      const saved = Date.now() - (justSaved[med.id] || 0) < 5000;
      const button = Saathi.button("I took one", "big", function () { tookOne(med, button); },
        { "aria-label": "I took one " + med.name });
      neededBox.appendChild(el("article", { class: "card stack" }, [
        el("div", {}, [
          el("h3", { text: med.name }),
          med.strength ? el("p", { class: "muted", text: med.strength }) : null,
          med.last_taken_at ? el("p", { class: "muted", text: Saathi.lastTakenText(med.last_taken_at) }) : null,
        ]),
        saved ? Saathi.message("Saved", "ok") : null,
        button,
      ]));
    });
  }

  async function tookOne(med, button) {
    button.disabled = true;  // stop double taps
    try {
      await api("/medicines/" + med.id + "/took-one", { method: "POST" });
      justSaved[med.id] = Date.now();
      setTimeout(drawNeeded, 5000);  // take the "Saved" note away again
    } catch (e) {
      if (e.status === 401) return;
      clear(errorBox);
      errorBox.appendChild(Saathi.message(e.message, "error"));
    }
    await load();
  }

  // "taken" or "skip": send it, then reload the list
  async function act(dose, what, buttons) {
    buttons.forEach(function (b) { b.disabled = true; });  // stop double taps
    try {
      await api("/doses/" + dose.id + "/" + what, { method: "POST" });
    } catch (e) {
      if (e.status === 401) return;
      clear(errorBox);
      errorBox.appendChild(Saathi.message(e.message, "error"));
    }
    await load();
  }

  // ---------- Keep it fresh ----------
  setInterval(load, 60000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });

  // First load: show a friendly waiting line
  list.appendChild(el("p", { class: "muted", role: "status", text: "Loading your medicines..." }));
  return load();
});
