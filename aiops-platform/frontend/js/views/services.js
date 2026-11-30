/* Services: one tile per service, a change/incident comparison, and a drawer
   with 7 days of golden signals. */

const SVC_RANK = { Down: 0, Degraded: 1, Investigating: 2, Maintenance: 3, Healthy: 5 };
const SVC_KNOWN = new Set(["Healthy", "Degraded", "Down", "Investigating", "Maintenance"]);

App.serviceCard = (s) => {
  const d = App.data;
  const now = App.nowMs();
  const agent = d.agents.find((a) => a.id === s.agent) || { name: s.agent };
  const inc = d.incidents.filter((i) => i.status !== "Resolved" && i.services.includes(s.id));
  const last = d.incidents.filter((i) => i.services.includes(s.id) && i.status === "Resolved").sort((a, b) => App.ms(b.resolved) - App.ms(a.resolved))[0];
  const st = App.chipKind(s.status);
  const H = App.health;
  const av = H.avail(s);
  const p95 = H.p95(s);
  const er = H.err(s);
  const model = H.model(s);
  // Marks on the 24 h p95 line come from incidents on this service, not from the line's shape.
  const n = s.spark.p95.length;
  const t0 = now - (n - 1) * 15 * 60e3;
  const at = (t) => Math.round((App.ms(t) - t0) / (15 * 60e3));
  const marks = [];
  for (const i of d.incidents.filter((x) => x.services.includes(s.id))) {
    const k = at(i.detected);
    if (k >= 0 && k < n) marks.push({ i: k, tone: { SEV1: "danger", SEV2: "danger" }[i.severity] || "warn", label: `${i.id} detected, ${i.severity}` });
    if (i.resolved) { const r = at(i.resolved); if (r >= 0 && r < n) marks.push({ i: r, tone: "ok", label: `${i.id} recovered` }); }
  }
  const spark = App.chart("spark", {
    values: s.spark.p95, height: 34, name: "p95 latency", fmt: (v) => `${App.fmt.int(v)} ms`, marks,
    threshold: s.slo_p95_ms, thresholdLabel: "Latency SLO",
    labels: s.spark.p95.map((_, i) => `${App.fmt.time(new Date(t0 + i * 15 * 60e3).toISOString())} UTC`),
  });
  const metric = (label, value, h, sub, tip) => `<div ${App.tip(tip)}><dt>${label}</dt><dd>${h ? App.glyph(h.glyph) : ""}<span class="${!h || h.tone === "ok" ? "" : `t-${h.tone}`}">${value}</span><span class="sub">${sub}</span></dd></div>`;
  const strip = inc.length
    ? inc.map((i) => `<button type="button" class="svc-inc tone-${App.sevTone(i.severity) || "danger"}" data-action="open-incident" data-id="${i.id}" ${App.tip(App.tt({ head: `${i.id}, ${i.severity}`, title: i.title, list: [["Status", i.status], ["Cause", i.cause], ["Next step", i.fix]], foot: "Select to open the incident" }))}>
        ${App.glyph(App.sevGlyph(i.severity))}<span class="svc-inc-main"><b>${App.esc(i.id)}</b> ${App.esc(i.title)}</span>
        <span class="svc-inc-meta">${App.esc(i.severity)}, ${App.esc(i.status.toLowerCase())}, ${App.esc(agent.name)}</span></button>`).join("")
    : `<div class="svc-quiet">${App.glyph("ok")}<span class="svc-inc-main">No open incidents</span><span class="svc-inc-meta">${last ? `Last: ${App.ref(last.id)}, resolved ${App.fmt.date(last.resolved)}` : "None in 30 days"}</span></div>`;
  const tr = App.trouble(s);
  return `<article class="tile svc-card accent state-${st}${tr ? ` trouble tone-${tr}` : ""}" style="${tr ? App.troublePalette(tr) : App.svcPalette(s.id)}" role="button" tabindex="0" data-action="open-service" data-id="${s.id}" aria-label="${App.esc(s.name)}, ${App.esc(s.status)}">${tr ? `<span class="pin">${App.icon("pin")}Needs attention</span>` : ""}
    <div class="tile-top"><div><div class="tile-title svc-name"><i class="acc-dot" aria-hidden="true"></i>${App.esc(s.name)}</div><div class="tile-sub" title="${App.esc(s.kind)}, ${App.esc(s.stack)}">${App.esc(s.kind)}, ${App.esc(s.stack)}</div></div>${App.chip(SVC_KNOWN.has(s.status) ? s.status : "Unknown")}</div>
    ${strip}
    <div class="svc-spark"><span class="svc-spark-label">p95, last 24 h</span>${spark}</div>
    <dl class="tile-stats svc-stats">
      ${metric("Availability", `${App.fmt.num(s.availability_7d, 2)}%`, av, `≥${s.slo_availability}%`, App.tt({ title: "Availability, 7 days", rows: [{ key: null, label: "Measured", value: `${App.fmt.num(s.availability_7d, 3)}%` }, { key: null, label: "Objective", value: `${s.slo_availability}%` }, { key: null, label: "Error budget left", value: App.fmt.pct(Math.max(0, av.left)) }], foot: `${av.label}. At risk below 25% budget left.` }))}
      ${metric("p95 now", `${App.fmt.int(s.now.p95)} ms`, p95, `≤${App.fmt.int(s.slo_p95_ms)} ms`, App.tt({ title: "p95 latency now", rows: [{ key: null, label: "Now", value: `${App.fmt.int(s.now.p95)} ms` }, { key: null, label: "Objective", value: `under ${App.fmt.int(s.slo_p95_ms)} ms` }], foot: `${p95.label}. Near target above 80%.` }))}
      ${metric("Errors now", `${s.now.err.toFixed(3)}%`, er, `≤${+er.limit.toFixed(2)}%`, App.tt({ title: "Error rate now", rows: [{ key: null, label: "Now", value: `${s.now.err.toFixed(3)}%` }, { key: null, label: "Budget", value: `${er.limit.toFixed(2)}%` }], foot: `${er.label}. Near budget above 80%.` }))}
      ${model
        ? metric("Model quality", model.label, model, "", App.tt({ title: "Model quality, judged apart from infrastructure", list: model.checks.map((c) => [c.metric, `${c.observed} against ${c.op} ${c.value} (${c.status})`]), foot: "Availability and latency can be fine while the model drifts." }))
        : metric("Traffic now", `${s.now.rps.toFixed(1)}`, null, "req/s", App.tt({ title: "Requests per second now", text: "Traffic has no objective of its own; it explains the other signals." }))}
    </dl>
    <div class="tile-foot"><span class="agent-ref">${App.icon("agents")}${App.esc(agent.name)}</span><span>${App.esc(s.owner)} team</span></div>
  </article>`;
};

App.views.services = {
  state: { filter: "all", sort: false, period: "30", hidden: [] },
  glance(root) {
    const d = App.data;
    const now = App.nowMs();
    const days = +this.state.period;
    const svcs = d.services.filter((x) => !this.state.hidden.includes(x.id));
    const keys = Array.from({ length: days }, (_, k) => new Date(now - (days - 1 - k) * 864e5).toISOString().slice(0, 10));
    const inDay = (iso, key) => iso && iso.slice(0, 10) === key;
    const cell = (sid, key) => d.incidents.filter((i) => i.services.includes(sid) && inDay(i.started, key));
    const heat = App.chart("heat", {
      label: "Incidents per service per day", maxCell: 30, stretch: true, rowColors: svcs.map((x) => `var(--svc${d.services.indexOf(x) + 1}-a)`), rows: svcs.map((x) => x.name), cols: keys.map((k) => (days > 7 ? String(+k.slice(8)) : App.fmt.dmy(`${k}T12:00:00Z`))), labelW: 130,
      values: svcs.map((x) => keys.map((k) => cell(x.id, k).length)),
      tip: (i, j) => { const l = cell(svcs[i].id, keys[j]); return App.tt({ head: `${svcs[i].name}, ${App.fmt.dmy(`${keys[j]}T12:00:00Z`)}`, title: l.length ? `${l.length} ${l.length === 1 ? "incident" : "incidents"} started` : "No incidents", list: l.map((x) => [`${App.fmt.time(x.started)} ${x.id}`, `${x.severity}, ${x.title}`]) }); },
    });
    const budget = App.chart("hbars", {
      label: "Error budget used, 7 days", labelW: 130, max: 120, valueName: "Budget used", fmt: (v) => `${v.toFixed(0)}%`, threshold: { value: 100, label: "All used" },
      rows: svcs.map((x) => { const used = Math.min(120, ((100 - x.availability_7d) / (100 - x.slo_availability)) * 100); return { label: x.name, value: used, tone: used >= 100 ? "danger" : used >= 75 ? "warn" : "ok", sub: `Availability ${App.fmt.num(x.availability_7d, 2)}% against ${x.slo_availability}%`, onClick: () => App.openService(x.id) }; }),
    });
    const lat = App.chart("hbars", {
      label: "p95 now as a share of its objective", labelW: 130, max: 130, valueName: "Of objective", fmt: (v) => `${v.toFixed(0)}%`, threshold: { value: 100, label: "Objective" },
      rows: svcs.map((x) => { const r = (x.now.p95 / x.slo_p95_ms) * 100; return { label: x.name, value: Math.min(130, r), tone: r >= 100 ? "danger" : r >= 80 ? "warn" : "ok", sub: `${App.fmt.int(x.now.p95)} ms now, objective ${App.fmt.int(x.slo_p95_ms)} ms`, onClick: () => App.openService(x.id) }; }),
    });
    const cmp = App.chart("pairs", {
      label: `Changes and incidents per service, ${days} days`, labelW: 130,
      series: [{ name: "Changes", tone: "s1" }, { name: "Incidents", tone: "warn" }],
      rows: svcs.map((x) => ({ label: x.name, values: [d.changes.filter((c) => c.service === x.id && App.ms(c.time) >= now - days * 864e5).length, d.incidents.filter((i) => i.services.includes(x.id) && App.ms(i.started) >= now - days * 864e5).length] })),
      tip: (i) => App.tt({ title: svcs[i].name }),
      onClick: (i) => App.openService(svcs[i].id),
    });
    const body = App.$("#gl-body", root);
    body.innerHTML = svcs.length ? `<div class="gl-heat"><div class="chart-caption"><span><b>Incidents per day</b>, darker is more</span></div>${heat}</div>
      <div class="grid gl-row"><div class="c-4"><div class="chart-caption"><span><b>Error budget used</b>, 7 days</span></div>${budget}</div><div class="c-4"><div class="chart-caption"><span><b>Latency now</b>, share of objective</span></div>${lat}</div><div class="c-4"><div class="chart-caption"><span><b>Changes and incidents</b>, ${days} days</span></div>${cmp}<div class="chart-foot">${App.legend([{ kind: "bar", tone: "s1", label: "Changes" }, { kind: "bar", tone: "warn", label: "Incidents" }])}</div></div></div>`
      : '<p class="empty-note">Select at least one service.</p>';
    App.mountCharts(body);
    const sub = App.$("#gl-sub", root);
    if (sub) sub.textContent = `${svcs.length} of ${d.services.length} services, ${App.fmt.dmy(`${keys[0]}T12:00:00Z`)} → ${App.fmt.dmy(`${keys[keys.length - 1]}T12:00:00Z`)}`;
  },
  list() {
    const { filter, sort } = this.state;
    let list = App.servicesByTrouble();
    if (filter === "attention") list = list.filter((s) => s.status !== "Healthy");
    if (filter === "healthy") list = list.filter((s) => s.status === "Healthy");
    if (sort) list.sort((a, b) => (SVC_RANK[a.status] ?? 4) - (SVC_RANK[b.status] ?? 4));
    return list;
  },
  tiles() {
    const list = this.list();
    return list.length ? list.map((s) => `<div class="c-4 keep">${App.serviceCard(s)}</div>`).join("") : '<div class="c-12"><p class="empty-note">No services match this filter.</p></div>';
  },
  render() {
    const d = App.data;
    const by = (st) => d.services.filter((s) => s.status === st).length;
    const unknown = d.services.filter((s) => !SVC_KNOWN.has(s.status)).length;
    const attention = d.services.filter((s) => s.status !== "Healthy").length;
    const sum = [
      ["Healthy", by("Healthy"), "ok"], ["Degraded", by("Degraded"), "warning"], ["Critical", by("Down"), "critical"],
      ...(by("Investigating") ? [["Investigating", by("Investigating"), "info"]] : []), ...(unknown ? [["Unknown", unknown, "unknown"]] : []),
    ];
    const summary = `<p class="svc-summary" aria-label="Service health summary">
      ${sum.map(([l, n, g]) => `<span class="svc-count ${n ? "" : "zero"}">${App.glyph(g)}<b>${n}</b> ${l.toLowerCase()}</span>`).join("")}
    </p>`;
    const controls = `${App.seg("svc-filter", [["all", "All"], ["attention", `Needs attention${attention ? ` (${attention})` : ""}`], ["healthy", "Healthy"]], this.state.filter, "sm")}
      <button class="btn sm ${this.state.sort ? "on" : ""}" data-action="svc-sort" aria-pressed="${this.state.sort}">${App.icon("funnel")}Severity first</button>`;

    const glance = `<section class="panel glance">
      <div class="panel-head"><div><h2 class="panel-title">All services at a glance</h2><p class="panel-sub" id="gl-sub"></p></div>
        <div class="panel-actions">${App.switch2("gl-period", [["7", "7 days"], ["30", "30 days"]], this.state.period)}</div></div>
      <div class="gl-chips" role="group" aria-label="Services to show">${d.services.map((x, i) => `<button type="button" class="gl-chip" data-glsvc="${x.id}" aria-pressed="${!this.state.hidden.includes(x.id)}"><i style="background:var(--svc${i + 1}-a)"></i>${App.esc(x.name)}</button>`).join("")}</div>
      <div id="gl-body"></div></section>`;
    return `<div class="page-head svc-head"><div><h1 class="page-title">Services</h1><p class="page-desc">Independent local ports scraped every ${Math.round((d.meta && d.meta.scrape_interval_sec) || 15)} seconds (:8001–:8003). Each service has a LangGraph domain agent that watches its golden signals and daily log summaries.</p>${summary}</div><div class="page-actions">${controls}</div></div>
      ${glance}
      <div class="grid svc-grid">${this.tiles()}</div>
`;
  },
  mount(page) {
    this.glance(page);
    page.addEventListener("segchange", (e) => { if (e.target.closest("[data-seg]").dataset.seg === "gl-period") { this.state.period = e.detail; this.glance(page); } });
    App.$$("[data-glsvc]", page).forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.glsvc;
      const h = this.state.hidden;
      if (h.includes(id)) h.splice(h.indexOf(id), 1); else h.push(id);
      b.setAttribute("aria-pressed", String(!h.includes(id)));
      this.glance(page);
    }));
    const grid = App.$(".svc-grid", page);
    const redraw = () => { grid.innerHTML = this.tiles(); App.mountCharts(grid); };
    App.$(".svc-head", page).addEventListener("segchange", (e) => {
      if (!e.target.closest('[data-seg="svc-filter"]')) return;
      this.state.filter = e.detail;
      redraw();
    });
    this.redraw = redraw;
  },
  toggleSort(el) {
    this.state.sort = !this.state.sort;
    el.classList.toggle("on", this.state.sort);
    el.setAttribute("aria-pressed", String(this.state.sort));
    if (this.redraw) this.redraw();
  },
};
App.on("svc-sort", (el) => App.views.services.toggleSort(el));

App.openService = (id) => { if (App.data.services.some((x) => x.id === id)) location.hash = `#/service/${id}`; };

/* ------------------------------------------------------------ one service, one page
   Header and live values, then 7 days of signals, then its deployments,
   changes and incidents. Each row opens downward in place. */
const xrow = ({ t, glyph, id, title, sub, right, body, open }) => `<details class="xrow"${open ? " open" : ""}><summary>
    ${App.dateBig(t)}<span class="xr-g">${App.glyph(glyph)}</span>
    <span class="xr-main"><span class="xr-title"><span class="id">${App.esc(id)}</span> ${App.esc(title)}</span>${sub ? `<span class="xr-sub">${sub}</span>` : ""}</span>
    <span class="xr-right">${right || ""}</span><span class="xr-chev" aria-hidden="true">${App.icon("next")}</span></summary>
    <div class="xr-body">${body}</div></details>`;

App.deployRow = (x) => {
  const c = App.change(x.change_id) || { note: { front_matter: {} } };
  const failed = x.checks.filter((k) => k.status !== "ok").length;
  return xrow({
    t: x.started, glyph: x.verdict === "Regressed" ? "critical" : "ok", id: x.id, title: `${x.from} → ${x.to} · ${x.title}`,
    sub: `${App.esc(x.strategy)} · ${App.esc(x.author)}, approved by ${App.esc(x.approver)} · pipeline ${App.esc(x.pipeline)}`,
    right: `${App.chip(x.verdict)}${failed ? `<span class="xr-fail">${failed} check${failed === 1 ? "" : "s"} failed</span>` : ""}`,
    body: `${c.note.front_matter.why ? `<p class="xr-why">${App.esc(c.note.front_matter.why)}</p>` : ""}
      <div class="xr-grid">${[["Change", `${App.ref(x.change_id)} ${App.esc(c.title || "")}`], ["Version", `${App.esc(x.from)} → ${App.esc(x.to)}`], ["Duration", App.fmt.mins(x.duration_min)], ["Lead time", `${App.fmt.num(x.lead_time_h, 1)} h from merge`], ["Lines changed", c.lines != null ? App.fmt.int(c.lines) : "–"], ["Risk", c.risk != null ? c.risk.toFixed(2) : "–"], ["Result", `${App.esc(x.verdict)}, ${App.esc(x.action.toLowerCase())}`], ["Incident", x.incident ? App.ref(x.incident) : "None"]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
      <table class="t compact xr-checks"><thead><tr><th>Check</th><th>Limit</th><th>Observed</th><th>Result</th></tr></thead><tbody>${x.checks.map((k) => `<tr><td>${App.esc(k.name)}</td><td>${App.esc(k.limit)}</td><td class="num">${App.esc(k.observed)}</td><td>${App.chip(k.status)}</td></tr>`).join("")}</tbody></table>
      ${c.rollback ? `<div class="xr-cmd"><span>Rollback</span>${App.cmd(c.rollback)}</div>` : ""}
      <button class="btn sm" data-action="open-deployment" data-id="${x.id}">Open the full deployment page${App.icon("next")}</button>`,
  });
};
App.changeRow = (c) => {
  const inc = c.incident ? App.incident(c.incident) : null;
  const ranked = inc && inc.ranked ? inc.ranked.find((r) => r.id === c.id) : null;
  return xrow({
    t: c.time, glyph: c.incident ? "warning" : "info", id: c.id, title: c.title,
    sub: `${App.esc(App.cap(c.type))} · ${c.from ? `${App.esc(c.from)} → ${App.esc(c.to)} · ` : ""}${App.esc(c.author)} via ${App.esc(c.source)}`,
    right: App.chip(c.outcome),
    body: `${c.note.front_matter.why ? `<p class="xr-why">${App.esc(c.note.front_matter.why)}</p>` : ""}
      <div class="xr-grid">${[["Type", App.esc(App.cap(c.type))], ["From → to", c.from ? `${App.esc(c.from)} → ${App.esc(c.to)}` : "–"], ["Lines changed", App.fmt.int(c.lines)], ["Risk", c.risk.toFixed(2)], ["Outcome", App.esc(c.outcome)], ["Incident", inc ? App.ref(inc.id) : "None"], ["Blame score", ranked ? `${ranked.total.toFixed(2)} (limit ${App.data.meta.no_change_threshold})` : "Not a suspect"], ["Note", c.note.complete ? "CHANGE.md complete" : `Missing ${c.note.missing.join(", ")}`]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
      ${c.rollback ? `<div class="xr-cmd"><span>Rollback</span>${App.cmd(c.rollback)}</div>` : ""}
      <button class="btn sm" data-action="open-change" data-id="${c.id}">Open the full change page${App.icon("next")}</button>`,
  });
};
App.incidentRow = (i) => xrow({
  t: i.started, glyph: i.status === "Resolved" ? "ok" : App.sevGlyph(i.severity), id: i.id, title: i.title,
  sub: `${App.esc(i.severity)} · ${App.esc(i.cause_type)} · ${i.services.map((x) => App.esc(App.serviceName(x))).join(", ")}`,
  right: `${App.chip(i.status)}${i.mttr_min != null ? `<span class="xr-fail ok">${App.fmt.mins(i.mttr_min)}</span>` : ""}`,
  body: `<p class="xr-why">${App.esc(i.cause)}</p>
    <div class="xr-grid">${[["Started", App.fmt.full(i.started)], ["Detected", i.detected ? App.fmt.full(i.detected) : "–"], ["Resolved", i.resolved ? App.fmt.full(i.resolved) : "Open"], ["Time to restore", i.mttr_min != null ? App.fmt.mins(i.mttr_min) : "–"], ["Change blamed", i.change_id ? App.ref(i.change_id) : "None"], ["Alerts grouped", i.alerts], ["Handled by", App.esc(i.handled_by)], ["Fix", App.esc(i.fix)]].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
    <button class="btn sm" data-action="open-incident" data-id="${i.id}">Open the full incident page${App.icon("next")}</button>`,
});

/* A short written summary of how a service is doing, with dates: built from
   the same records the page shows (incidents, changes, telemetry peaks). */
App.svcSummary = (s) => {
  const d = App.data;
  const tel = d.telemetry;
  const v = tel.services[s.id];
  const at = (i) => new Date(App.ms(tel.start) + i * tel.step_min * 60e3).toISOString();
  const when = (iso) => `<b>${App.fmt.dmy(iso)}</b> ${App.fmt.time(iso)}`;
  const inc = d.incidents.filter((i) => i.services.includes(s.id)).sort((a, b) => App.ms(b.started) - App.ms(a.started));
  const openI = inc.filter((i) => i.status !== "Resolved");
  const chg = d.changes.filter((c) => c.service === s.id);
  const bad = chg.filter((c) => c.outcome !== "Verified").sort((a, b) => App.ms(b.time) - App.ms(a.time));
  // Peaks: the highest error-rate and latency points in 7 days, each a separate episode.
  const peaks = (arr, limit, n) => {
    const idx = arr.map((x, i) => [x, i]).filter(([x]) => x > limit).sort((a, b) => b[0] - a[0]);
    const out = [];
    for (const [x, i] of idx) { if (out.every((o) => Math.abs(o.i - i) > 8)) out.push({ x, i }); if (out.length >= n) break; }
    return out;
  };
  const errPk = peaks(v.err, 1, 2);
  const latPk = peaks(v.p95, s.slo_p95_ms, 2);
  const cpuPk = peaks(v.cpu, 85, 1);
  const L = [];
  L.push(openI.length
    ? `<li class="t-warn">Now: ${openI.map((i) => `${App.ref(i.id)} ${App.esc(i.title)} (${App.esc(i.severity)}, ${App.esc(i.status.toLowerCase())} since ${when(i.started)})`).join("; ")}.</li>`
    : `<li>Now: healthy. p95 ${App.fmt.int(s.now.p95)} ms against a ${App.fmt.int(s.slo_p95_ms)} ms objective, errors ${s.now.err.toFixed(2)}%.</li>`);
  L.push(`<li>Availability over 7 days ${App.fmt.num(s.availability_7d, 2)}%, ${s.availability_7d >= s.slo_availability ? "within" : "below"} the ${s.slo_availability}% objective.</li>`);
  if (errPk.length) L.push(`<li>Errors observed: ${errPk.map((p) => `${p.x.toFixed(1)}% on ${when(at(p.i))}`).join(", ")}.</li>`);
  if (latPk.length) L.push(`<li>Latency above objective: ${latPk.map((p) => `${App.fmt.int(p.x)} ms on ${when(at(p.i))}`).join(", ")}.</li>`);
  if (cpuPk.length) L.push(`<li>${App.computeLabel(s)} reached ${cpuPk[0].x.toFixed(0)}% on ${when(at(cpuPk[0].i))}.</li>`);
  const recur = inc.filter((i) => i.cause_type === "Recurring");
  L.push(`<li>${inc.length} incidents in 30 days${inc[0] ? `, latest ${App.ref(inc[0].id)} on ${when(inc[0].started)}` : ""}${recur.length ? `; ${recur.length} recurring (nightly re-index)` : ""}.</li>`);
  L.push(`<li>${chg.length} changes${bad.length ? `, ${bad.length} undone or fixed: ${bad.slice(0, 2).map((c) => `${App.ref(c.id)} on ${when(c.time)} (${App.esc(c.outcome.toLowerCase())})`).join(", ")}` : ", all verified"}.</li>`);
  const agent = d.agents.find((a) => a.id === s.agent) || { name: s.agent };
  return `<ul class="ai-sum">${L.join("")}</ul><p class="ai-foot">${App.icon("agents")}Summary by ${App.esc(agent.name)} from data up to ${App.fmt.dmy(d.meta.now)} ${App.fmt.time(d.meta.now)} UTC</p>`;
};

/* Deployments, changes and incidents of one service: one component with a
   switch, the last 30 days on a timeline, and the list five at a time. */
App.activity = {
  kind: "deployments",
  html(id) {
    const d = App.data;
    const n = { deployments: d.deployments.filter((x) => x.service === id).length, changes: d.changes.filter((c) => c.service === id).length, incidents: d.incidents.filter((i) => i.services.includes(id)).length };
    if (!n[this.kind]) this.kind = ["deployments", "changes", "incidents"].find((k) => n[k]) || this.kind;
    return `<section class="panel act-panel" data-svc="${id}">
      <div class="panel-head">${App.switch2("act-switch", [["deployments", `Deployments <span class="sw-n">${n.deployments}</span>`], ["changes", `Changes <span class="sw-n">${n.changes}</span>`], ["incidents", `Incidents <span class="sw-n">${n.incidents}</span>`]], this.kind)}
        <div class="panel-actions"><span class="act-range">Last 30 days</span><span id="act-ctrl"></span></div></div>
      <div id="act-strip"></div><div id="act-list"></div></section>`;
  },
  draw(root, id) {
    const d = App.data;
    const now = App.nowMs();
    const x0 = now - d.meta.history_days * 864e5;
    const by = (k) => (a, b) => App.ms(b[k]) - App.ms(a[k]);
    const kind = this.kind;
    const bands = d.incidents.filter((i) => i.services.includes(id)).map((i) => ({ x0: App.ms(i.started), x1: i.resolved ? App.ms(i.resolved) : now, tone: App.sevTone(i.severity) }));
    let items;
    let strip;
    if (kind === "deployments") {
      items = d.deployments.filter((x) => x.service === id).sort(by("started"));
      strip = { lanes: [{ id: "ok", label: "Promoted" }, { id: "bad", label: "Regressed" }], bands, points: items.map((x) => ({ lane: x.verdict === "Regressed" ? "bad" : "ok", x: App.ms(x.started), kind: x.verdict === "Regressed" ? "danger" : "ok", r: 6, label: x.id, tip: App.tt({ head: `${App.fmt.dmy(x.started)} ${App.fmt.time(x.started)} UTC`, title: `${x.id} ${x.from} → ${x.to}`, rows: [{ key: null, label: "Strategy", value: x.strategy }, { key: null, label: "Verdict", value: x.verdict }, { key: null, label: "By", value: x.author }], foot: "Click to open" }), onClick: () => App.openDeployment(x.id) })) };
      App.pager(App.$("#act-list", root), App.$("#act-ctrl", root), { items, timeOf: (x) => x.started, render: App.deployRow, noun: "deployments" });
    } else if (kind === "changes") {
      items = d.changes.filter((c) => c.service === id).sort(by("time"));
      const types = [...new Set(items.map((c) => c.type))];
      strip = { lanes: types.map((t) => ({ id: t, label: App.cap(t) })), bands, points: items.map((c) => ({ lane: c.type, x: App.ms(c.time), kind: c.incident ? "danger" : c.outcome === "Verified" ? "ok" : "ring warn", r: 6, label: c.id, tip: App.tt({ head: `${App.fmt.dmy(c.time)} ${App.fmt.time(c.time)} UTC`, title: `${c.id} ${c.title}`, rows: [{ key: null, label: "Outcome", value: c.outcome }, { key: null, label: "By", value: c.author }].concat(c.incident ? [{ key: null, label: "Incident", value: c.incident }] : []), foot: "Click to open" }), onClick: () => App.openChange(c.id) })) };
      App.pager(App.$("#act-list", root), App.$("#act-ctrl", root), { items, timeOf: (c) => c.time, render: App.changeRow, noun: "changes" });
    } else {
      items = d.incidents.filter((i) => i.services.includes(id)).sort(by("started"));
      const sevs = ["SEV1", "SEV2", "SEV3", "SEV4"].filter((v) => items.some((i) => i.severity === v));
      strip = { lanes: sevs.map((v) => ({ id: v, label: v })), bands: [], points: items.map((i) => ({ lane: i.severity, x: App.ms(i.started), kind: i.status === "Resolved" ? (App.sevTone(i.severity) === "" ? "danger" : App.sevTone(i.severity) === "muted" ? "gray" : App.sevTone(i.severity)) : "danger", r: 7, label: i.id, tip: App.tt({ head: `${App.fmt.dmy(i.started)} ${App.fmt.time(i.started)} UTC`, title: `${i.id} ${i.title}`, rows: [{ key: null, label: "Status", value: i.status }, { key: null, label: "Restored in", value: i.mttr_min != null ? App.fmt.mins(i.mttr_min) : "Open" }], foot: "Click to open" }), onClick: () => App.openIncident(i.id) })) };
      App.pager(App.$("#act-list", root), App.$("#act-ctrl", root), { items, timeOf: (i) => i.started, render: App.incidentRow, noun: "incidents" });
    }
    const box = App.$("#act-strip", root);
    box.innerHTML = App.chart("strip", { label: `${App.cap(kind)}, last 30 days`, x0, x1: now, labelW: 86, laneH: 32, ...strip });
    App.mountCharts(box);
  },
};

App.views.service = {
  _logSummaryHtml(sum) {
    if (!sum || !sum.total) {
      return '<p class="empty-note">No log entries recorded in today\'s daily file yet.</p>';
    }
    const span = sum.first_ts && sum.last_ts
      ? `${App.fmt.time(sum.first_ts)} → ${App.fmt.time(sum.last_ts)} UTC`
      : sum.date;
    const infoPct = ((sum.info / sum.total) * 100).toFixed(1);
    const band = `<div class="mini-band log-sum-band">
      <div><span>Total log entries</span><b>${App.fmt.int(sum.total)}</b><span class="sub">${App.esc(span)}</span></div>
      <div><span>Info</span><b>${App.fmt.int(sum.info)}</b><span class="sub">${infoPct}% of volume</span></div>
      <div><span>Warnings</span><b class="${sum.warn ? "t-warn" : ""}">${App.fmt.int(sum.warn)}</b><span class="sub">${sum.warn_pct}% of volume</span></div>
      <div><span>Errors</span><b class="${sum.error ? "t-danger" : ""}">${App.fmt.int(sum.error)}</b><span class="sub">${sum.error_pct}% of volume</span></div>
    </div>`;

    const buckets = sum.buckets || [];
    const volChart = buckets.length ? App.chart("bars", {
      label: "Log volume over time by severity",
      height: 170,
      stacked: true,
      categories: buckets.map((b) => b.label),
      yFmt: (v) => App.fmt.int(v),
      series: [
        { name: "Info", tone: "s1", values: buckets.map((b) => b.info) },
        { name: "Warning", tone: "warn", values: buckets.map((b) => b.warn) },
        { name: "Error", tone: "danger", values: buckets.map((b) => b.error) },
      ],
      tip: (i) => {
        const b = buckets[i];
        return App.tt({
          head: b.from === b.to ? `${b.from} UTC` : `${b.from} – ${b.to} UTC`,
          title: `${App.fmt.int(b.total)} log entries`,
          rows: [
            { key: App.legendKey("s1"), label: "Info", value: App.fmt.int(b.info) },
            { key: App.legendKey("warn"), label: "Warning", value: App.fmt.int(b.warn) },
            { key: App.legendKey("danger"), label: "Error", value: App.fmt.int(b.error) },
          ],
          text: b.top_event ? `Top event: ${b.top_event}` : undefined,
        });
      },
    }) : '<p class="empty-note">Not enough time buckets yet.</p>';

    const events = sum.events || [];
    const shortLbl = (txt) => (txt.length > 22 ? `${txt.slice(0, 21)}…` : txt);
    const toneOf = (lvl) => (lvl === "ERROR" ? "danger" : lvl === "WARN" ? "warn" : "s1");
    const evChart = events.length ? App.chart("hbars", {
      label: "Log entries by event type",
      labelW: 162,
      rowH: 30,
      valueName: "Entries",
      fmt: (v) => App.fmt.int(v),
      rows: events.slice(0, 8).map((ev) => ({
        label: shortLbl(ev.label || ev.event),
        value: ev.count,
        tone: toneOf(ev.level),
        tip: App.tt({
          head: `${ev.event} · ${ev.level}`,
          title: ev.label || ev.event,
          rows: [
            { key: App.legendKey(toneOf(ev.level)), label: "Entries", value: `${App.fmt.int(ev.count)} (${ev.share_pct}%)` },
            ...(ev.avg_ms != null ? [{ key: null, label: "Avg latency", value: `${ev.avg_ms} ms (max ${ev.max_ms} ms)` }] : []),
            ...(ev.last_ts ? [{ key: null, label: "Last seen", value: `${App.fmt.time(ev.last_ts)} UTC` }] : []),
          ],
          text: ev.detail || undefined,
        }),
      })),
    }) : '<p class="empty-note">No distinct events recorded yet.</p>';

    const detailsTable = App.table({
      compact: true,
      caption: "Aggregated log events and representative details",
      columns: [
        { label: "Log event" },
        { label: "Level" },
        { label: "Count", num: true },
        { label: "Share", num: true },
        { label: "Avg latency", num: true },
        { label: "Details" },
        { label: "Last seen", num: true },
      ],
      rows: events.map((ev) => ({
        cells: [
          `<span class="strong">${App.esc(ev.label || ev.event)}</span><span class="log-ev-code mono">${App.esc(ev.event)}</span>`,
          App.chip(ev.level),
          App.fmt.int(ev.count),
          `${ev.share_pct}%`,
          ev.avg_ms != null ? `${ev.avg_ms} ms` : null,
          `<span class="ev-text">${App.esc(ev.detail || "–")}</span>`,
          ev.last_ts ? `<span class="mono small muted">${App.fmt.time(ev.last_ts)}</span>` : null,
        ],
      })),
    });

    return `${band}
      <div class="grid log-sum-grid">
        <div class="c-7">
          <div class="chart-caption"><span><b>Log volume over time</b> by severity</span><span>${buckets.length} time windows</span></div>
          ${volChart}
          <div class="chart-foot">${App.legend([{ kind: "bar", tone: "s1", label: "Info" }, { kind: "bar", tone: "warn", label: "Warning" }, { kind: "bar", tone: "danger", label: "Error" }])}</div>
        </div>
        <div class="c-5">
          <div class="chart-caption"><span><b>Log breakdown</b> by event</span><span>Top ${Math.min(8, events.length)} types</span></div>
          ${evChart}
        </div>
      </div>
      <div class="log-sum-table">
        <div class="chart-caption"><span><b>Log details</b>, grouped by event type</span><span>${events.length} unique events</span></div>
        ${detailsTable}
      </div>`;
  },
  async _refreshLogSummary(id, root) {
    try {
      const sum = await App.live.api(`/api/logs/${encodeURIComponent(id)}/summary`);
      const svc = App.data && App.data.services.find((x) => x.id === id);
      if (svc) svc.log_summary = sum;
      const slot = App.$("#svc-log-slot", root || document);
      if (slot) App.fill(slot, this._logSummaryHtml(sum));
    } catch { /* ignore */ }
  },
  render({ id }) {
    const d = App.data;
    const s = d.services.find((x) => x.id === id);
    const tel = d.telemetry;
    const v = tel.services[id];
    const xs = (v.ts && v.ts.length) ? v.ts.map(App.ms) : v.rps.map((_, i) => App.ms(tel.start) + i * tel.step_min * 60e3);
    const bands = xs.length >= 2 ? App.incidentBands(xs[0], xs[xs.length - 1], (i) => i.services.includes(id)) : [];
    const markers = xs.length >= 2 ? App.deployMarkers(xs[0], xs[xs.length - 1], id) : [];
    const agent = d.agents.find((a) => a.id === s.agent) || { name: s.agent, id: s.agent };
    const incidents = d.incidents.filter((i) => i.services.includes(id));
    const openI = incidents.filter((i) => i.status !== "Resolved");
    const changes = d.changes.filter((c) => c.service === id);
    const deps = d.deployments.filter((x) => x.service === id);
    const common = { x: xs, ai: xs.length >= 2 ? App.aiPoints(xs[0], xs[xs.length - 1], (i) => i.services.includes(id)) : [], bands, markers, markerLines: false, group: `svc-${id}`, height: 84, padL: 44, yTicks: 3 };
    const mh = App.health.model(s);
    const cpu = App.computeLabel(s);
    const tr = App.trouble(s);
    const now = [["Requests/s", s.now.rps.toFixed(1)], ["Errors", `${s.now.err.toFixed(3)}%`], ["p95", `${App.fmt.int(s.now.p95)} ms`], [cpu, `${s.now.cpu.toFixed(0)}%`], ["Memory", `${s.now.mem.toFixed(0)}%`], ["Avail. 7d", `${App.fmt.num(s.availability_7d, 2)}%`]];
    const overview = `<div class="sph-ov" hidden>${App.kv([
        ["Kind", `${App.esc(s.kind)}, tier ${s.tier}`], ["Stack", App.esc(s.stack)], ["Live endpoint", `<a class="link mono" href="${App.esc(s.url)}/metrics" target="_blank">${App.esc(s.url)}/metrics</a>`], ["Version", `v${App.esc(s.version || "-")}`], ["Owner", `${App.esc(s.owner)} team`],
        ["Watched by", `<a class="link" href="#" data-action="open-agent" data-id="${agent.id}">${App.esc(agent.name)}</a>`],
        ["Availability SLO", `${s.slo_availability}% (7 days: ${App.fmt.num(s.availability_7d, 2)}%)`],
        ["Latency SLO", `p95 under ${App.fmt.int(s.slo_p95_ms)} ms (now ${App.fmt.int(s.now.p95)} ms)`],
        ["Depends on", s.providers.map((p) => `<a class="link" href="#/service/${p}">${App.esc(App.serviceName(p))}</a>`).join(", ") || "Nothing"],
        ["Used by", s.consumers.map((p) => `<a class="link" href="#/service/${p}">${App.esc(App.serviceName(p))}</a>`).join(", ") || "End users"],
        ["30 days", `${changes.length} changes, ${deps.length} deployments, ${incidents.length} incidents`],
      ])}
      ${mh ? `<div class="svc-split"><div><span>Infrastructure</span><b class="t-${App.health.infra(s).tone}">${App.glyph(App.health.infra(s).glyph)}${App.health.infra(s).label}</b></div><div><span>Model quality</span><b class="t-${mh.tone}">${App.glyph(mh.glyph)}${mh.label}</b></div></div>` : ""}
      <div class="cmd-list">${[`/${s.id === "web-frontend" ? "frontend" : s.id === "backend-api" ? "backend" : "mlops"} cpu updates last 1 hr`, `/${s.id === "web-frontend" ? "frontend" : s.id === "backend-api" ? "backend" : "mlops"} last 2 days report`].map((c) => App.cmd(c)).join("")}</div></div>`;
    const logSum = s.log_summary || { total: 0, buckets: [], events: [], file: `logs/${id}/YYYY-MM-DD.jsonl` };
    const logDataBtn = (logSum.buckets && logSum.buckets.length)
      ? App.dataButton(`${s.name} log summary`, ["Window (UTC)", "Info", "Warning", "Error", "Total", "Top event"], logSum.buckets.map((b) => [b.from === b.to ? b.from : `${b.from}–${b.to}`, b.info, b.warn, b.error, b.total, b.top_event || "–"]))
      : "";
    const logsPanel = App.panel({
      title: "Log summary",
      sub: `Aggregated from ${logSum.file || `logs/${id}/YYYY-MM-DD.jsonl`} · summary charts and event details (raw logs stay on disk).`,
      actions: `${logDataBtn}<button type="button" class="btn sm" id="svc-log-refresh">Refresh</button>`,
      body: `<div id="svc-log-slot">${this._logSummaryHtml(logSum)}</div>`,
    });
    const liveAppUrl = s.url ? s.url.replace("127.0.0.1", location.hostname || "127.0.0.1") : "";
    const liveAppBtn = s.id === "web-frontend" && liveAppUrl
      ? `<a class="btn sm" href="${App.esc(liveAppUrl)}/" target="_blank" rel="noopener">Open Live Camera</a>`
      : "";
    return `<div class="grid svc-top">
        <div class="c-3"><header class="svc-page-head accent${tr ? ` trouble tone-${tr}` : ""}" style="${App.svcPalette(id)}">
          <div class="sph-top"><i class="acc-dot" aria-hidden="true"></i>${App.chip(s.status)}</div>
          <h1>${App.esc(s.name)}</h1>
          <p class="sph-meta"><span class="mono">:${s.port}</span> · ${App.esc(s.stack)}<br>v${App.esc(s.version || "-")} · <a class="link" href="#" data-action="open-agent" data-id="${agent.id}">${App.esc(agent.name)}</a></p>
          ${openI.map((i) => `<button class="svc-inc-pill" data-action="open-incident" data-id="${i.id}">${App.glyph(App.sevGlyph(i.severity))}<span><b>${i.id}</b> ${App.esc(i.title)}</span></button>`).join("")}
          <div class="sph-now">${now.map(([k, x]) => `<div><span>${k}</span><b>${x}</b></div>`).join("")}</div>
          <button type="button" class="sph-ov-btn" aria-expanded="false">${App.icon("info")}<span>Overview</span><span class="sph-chev">${App.icon("next")}</span></button>
          ${overview}
        </header></div>
        <div class="c-9">${App.activity.html(id)}</div>
      </div>
      <div class="grid top-align">
        <div class="c-4">${App.panel({ cls: "ai-panel", title: "AI summary", sub: "How this service has been doing, with dates", body: App.svcSummary(s) })}${mh ? App.panel({ title: "Model checks", sub: `Champion ${d.models.champion}, checked ${App.fmt.dmy(d.meta.now)} ${App.fmt.time(d.meta.now)} UTC`, body: `<ul class="model-checks">${mh.checks.map((c) => `<li>${App.glyph(c.status === "breach" ? "critical" : "warning")}<span><b>${App.esc(c.metric)}</b> ${c.observed} against ${App.esc(c.op)} ${c.value}. <span class="muted">${App.esc(c.action)}</span></span></li>`).join("")}</ul><a class="link small" href="#/models">Open Models</a>` }) : ""}</div>
        <div class="c-8">${App.panel({ title: "Live signals", sub: `Scraped every ${Math.round((d.meta && d.meta.scrape_interval_sec) || 15)}s from ${s.url}/metrics`, actions: `${liveAppBtn}<button type="button" class="btn sm" data-action="export-pdf" data-svc="${App.esc(id)}">View PDF</button>`, body: `<div class="chart-stack small">
          <div class="chart-caption"><span><b>Requests</b> per second</span></div>${App.chart("line", { ...common, label: "Requests per second", series: [{ name: "Requests/s", tone: "s1", values: v.rps, area: true, fmt: (x) => `${x.toFixed(1)} rps` }] })}
          <div class="chart-caption"><span><b>Error rate</b></span></div>${App.chart("line", { ...common, label: "Error rate", series: [{ name: "Errors", tone: "danger", values: v.err, fmt: (x) => `${x.toFixed(3)}%` }], yFmt: (x) => `${x}%` })}
          <div class="chart-caption"><span><b>p95 latency</b></span><span>SLO ${App.fmt.int(s.slo_p95_ms)} ms</span></div>${App.chart("line", { ...common, label: "p95 latency", series: [{ name: "p95", tone: "warn", values: v.p95, fmt: (x) => `${App.fmt.int(x)} ms` }], thresholds: [{ y: s.slo_p95_ms }] })}
          <div class="chart-caption"><span><b>${cpu}</b> and <b>memory</b>, share of limit</span></div>${App.chart("line", { ...common, label: `${cpu} and memory`, series: [{ name: cpu, values: v.cpu, fmt: (x) => `${x.toFixed(0)}%` }, { name: "Memory", values: v.mem, tone: "s3", fmt: (x) => `${x.toFixed(0)}%` }], yMin: 0, yMax: 100, yFmt: (x) => `${x}%` })}
        </div><div class="chart-foot">${App.legend([{ kind: "line", tone: "s1", label: `Requests, ${cpu}` }, { kind: "line", tone: "danger", label: "Errors" }, { kind: "line", tone: "warn", label: "Latency" }, { kind: "line", tone: "s3", label: "Memory" }, { kind: "band", label: "Incident" }, { kind: "dot", ring: true, tone: "info", label: "Deployment" }])}</div>` })}</div>
      </div>
      <div class="grid"><div class="c-12">${logsPanel}</div></div>`;
  },
  mount(root, { id }) {
    App.activity.draw(root, id);
    root.addEventListener("segchange", (e) => {
      const seg = e.target.closest("[data-seg]").dataset.seg;
      if (seg === "act-switch") { App.activity.kind = e.detail; App.activity.draw(root, id); }
    });
    const rb = App.$("#svc-log-refresh", root);
    if (rb) rb.addEventListener("click", () => this._refreshLogSummary(id, root));
    const ob = App.$(".sph-ov-btn", root);
    const ov = App.$(".sph-ov", root);
    if (ob && ov) ob.addEventListener("click", () => { ov.hidden = !ov.hidden; ob.setAttribute("aria-expanded", String(!ov.hidden)); ob.classList.toggle("on", !ov.hidden); });
  },
};
