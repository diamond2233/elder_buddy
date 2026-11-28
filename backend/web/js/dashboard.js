/* Dashboard (caregiver): how the week is going, what was missed, what to refill,
   and how many AI plans are waiting. Each card loads on its own, so one problem
   does not hide the others. */
Saathi.start("dashboard", function (main, me) {
  const el = Saathi.el;
  const api = Saathi.api;
  const clear = Saathi.clear;

  // Elders do not have a dashboard: send them to Today
  if (me.role !== "caregiver") { location.replace("today.html"); return; }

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

  clear(main);
  main.appendChild(el("div", { class: "stack" }, [
    el("h1", { text: "Dashboard" }),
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

  return Promise.all([loadAdherence(), loadToday(), loadStock(), loadWaiting()]);
});
