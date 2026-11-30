/* Helpers shared by the views. */

App.ms = (iso) => new Date(iso).getTime();
App.nowMs = () => App.ms(App.data.meta.now);

App.byId = (list, id) => list.find((x) => x.id === id);
App.incident = (id) => App.byId(App.data.incidents, id);
App.change = (id) => App.byId(App.data.changes, id);
App.deployment = (id) => App.byId(App.data.deployments, id);
App.allTests = () => App.data.test_suites.flatMap((s) => s.tests.map((t) => ({ ...t, suite: s.id, suiteName: s.name })));

/* Generic table. columns: [{label, num, cls, time}], rows: [{cells, action, id, cls, label}].
   A column marked time (when it happened) is always moved to the front. */
App.table = ({ columns, rows, compact, empty, caption }) => {
  if (!rows.length) return `<div class="empty-state">${App.esc(empty || "Nothing to show.")}</div>`;
  const ti = columns.findIndex((c) => c.time);
  if (ti >= 0) {
    const order = [ti, ...columns.map((_, i) => i).filter((i) => i !== ti)];
    columns = order.map((i) => ({ ...columns[i], cls: `${columns[i].cls || ""}${i === ti ? " time-col" : ""}`.trim() }));
    rows = rows.map((r) => ({ ...r, cells: order.map((i) => r.cells[i]) }));
  }
  return `<div class="table-wrap"><table class="t ${compact ? "compact" : ""}">${caption ? `<caption class="sr-only">${App.esc(caption)}</caption>` : ""}
    <thead><tr>${columns.map((c) => `<th class="${c.num ? "num" : ""} ${c.cls || ""}" scope="col">${App.esc(c.label)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((r) => `<tr class="${r.action ? "row-link" : ""} ${r.cls || ""}" ${r.action ? `tabindex="0" data-action="${r.action}" data-id="${App.esc(r.id)}" aria-label="${App.esc(r.label || r.id)}"` : ""}>
      ${r.cells.map((c, i) => `<td class="${columns[i].num ? "num" : ""} ${columns[i].cls || ""}">${c == null ? '<span class="faint">–</span>' : c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
};

/* Incident bands for any time-series chart over [t0, t1]. */
App.incidentBands = (t0, t1, filter) => App.data.incidents
  .filter((i) => (!filter || filter(i)))
  .map((i) => ({ i, x0: App.ms(i.started), x1: i.resolved ? App.ms(i.resolved) : App.nowMs() }))
  .filter((b) => b.x1 >= t0 && b.x0 <= t1)
  .map(({ i, x0, x1 }) => ({ x0, x1, label: i.id, tone: App.sevTone(i.severity), tip: {
    kind: `Incident, ${i.severity}, ${i.status.toLowerCase()}`, glyph: i.status === "Resolved" ? "ok" : App.sevGlyph(i.severity), text: `${i.id} ${i.title}`,
    meta: `${i.services.map(App.serviceName).join(", ")}. ${App.fmt.stamp(i.started)}${i.resolved ? ` to ${App.fmt.time(i.resolved)} UTC` : " UTC, still open"}`,
  } }));

/* Each service keeps one identity colour everywhere (cards, tags). */
App.svcAccent = (id) => {
  const i = App.data.services.findIndex((s) => s.id === id);
  return `--acc-${i < 0 ? 7 : (i % 6) + 1}`;
};

App.svcPalette = (id) => {
  const i = (Math.max(0, App.data.services.findIndex((s) => s.id === id)) % 6) + 1;
  return `--pa: var(--svc${i}-a); --pb: var(--svc${i}-b)`;
};

/* Severity to semantic tone: SEV1 red, SEV2 orange, SEV3 amber, SEV4 gray. */
App.sevTone = (sev) => ({ SEV1: "", SEV2: "high", SEV3: "warn", SEV4: "muted" }[sev] || "");
App.sevGlyph = (sev) => ({ SEV1: "critical", SEV2: "high", SEV3: "warning", SEV4: "unknown" }[sev] || "unknown");

App.deployMarkers = (t0, t1, service) => App.data.deployments
  .filter((d) => (!service || d.service === service))
  .map((d) => ({ d, x: App.ms(d.started) }))
  .filter((m) => m.x >= t0 && m.x <= t1)
  .map(({ d, x }) => ({ x, solid: d.verdict === "Regressed", tip: {
    kind: `Deployment, ${d.verdict.toLowerCase()}`, glyph: d.verdict === "Regressed" ? "critical" : "info", text: `${d.id} ${App.serviceName(d.service)} ${d.from} to ${d.to}`,
    meta: `${App.serviceName(d.service)}. ${App.fmt.stamp(d.started)} UTC, ${d.strategy}`,
  } }));

App.statusKind = (s) => ({ Healthy: "ok", Degraded: "warning", Down: "critical", Investigating: "info", Maintenance: "brand" }[s] || "unknown");

App.shortClass = {
  tench: "Tench", "English springer": "Spring", "cassette player": "Tape", "chain saw": "Saw", church: "Church",
  "French horn": "Horn", "garbage truck": "Truck", "gas pump": "Pump", "golf ball": "Golf", parachute: "Chute",
};
App.cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

App.ruleText = (t) => `${t.op === ">=" ? "≥" : t.op === "<=" ? "≤" : t.op} ${t.unit === "%" ? `${t.value}%` : t.unit === "ms" ? `${t.value} ms` : t.value}`;
App.obsText = (t) => (t.unit === "%" ? `${Number(t.observed).toFixed(1)}%` : t.unit === "ms" ? `${Math.round(t.observed)} ms` : Number(t.observed).toFixed(3));

App.minibar = (v, max = 1, text) => `<span class="minibar"><span class="track"><span class="fill" style="width:${Math.max(2, Math.min(100, (v / max) * 100))}%"></span></span><span class="num">${App.esc(text != null ? text : v)}</span></span>`;

App.kv = (pairs) => `<dl class="kv">${pairs.filter((p) => p && p[1] != null && p[1] !== "").map(([k, v]) => `<div class="kv-i"><dt>${App.esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;

/* Small in-page tab strip (not an overlay). */
App.pageTabs = (name, tabs, active) => `<div class="tabs page-tabs" role="tablist" data-tabs="${name}">${tabs.map(([id, label]) => `<button role="tab" data-tab="${id}" aria-selected="${id === active}">${App.esc(label)}</button>`).join("")}</div>`;
App.bindTabs = (root, name, render) => {
  const strip = App.$(`[data-tabs="${name}"]`, root);
  if (!strip) return;
  strip.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    App.$$("[data-tab]", strip).forEach((x) => x.setAttribute("aria-selected", String(x === b)));
    render(b.dataset.tab);
  });
};

/* Renders an HTML string into a container and mounts its charts. */
App.fill = (el, html) => {
  el.innerHTML = html;
  App.mountCharts(el);
};

/* Timeline glyphs: filled = impact, half = response, ring = recovery, dashed = change. */
const TL_KIND = {
  start: ["critical", "Impact"], anomaly: ["critical", "Anomaly"], alert: ["critical", "Alerts"],
  change: ["unknown", "Change"], detect: ["warning", "Opened"], agent: ["warning", "Agents"],
  approve: ["warning", "Approved"], action: ["warning", "Action"],
  recover: ["ok", "Recovered"], resolve: ["ok", "Resolved"], learn: ["ok", "Learned"],
};
App.timelineHtml = (items) => `<div class="timeline">${items.map((t) => {
  const [g, label] = TL_KIND[t.kind] || ["unknown", App.cap(t.kind)];
  return `<div class="tl">${App.glyph(g)}<time><b>${App.fmt.dmy(t.t)}</b> ${App.fmt.time(t.t)}</time><div><span class="tl-kind">${label}</span>${App.linkify(t.text)}</div></div>`;
}).join("")}</div>`;

/* Lowercase a leading capital unless it starts an acronym (API, PSI, DB). */
App.lowerFirst = (s) => (s && /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/* ------------------------------------------------------------ health policy
   One place decides metric colors, so every view agrees. Each metric is judged
   on its own target, never inherited from the service's overall status.
   Availability and latency objectives use the error budget: breached below
   target, at risk when less than a quarter of the budget is left. Point-in-time
   values (p95 now, errors now) are at risk above 80% of their limit. */
App.health = {
  avail(s) {
    const allowed = 100 - s.slo_availability;
    const left = 1 - (100 - s.availability_7d) / allowed;
    if (s.availability_7d < s.slo_availability) return { tone: "danger", glyph: "critical", label: "Breached", left };
    if (left < 0.25) return { tone: "warn", glyph: "warning", label: "At risk", left };
    return { tone: "ok", glyph: "ok", label: "Met", left };
  },
  latency(s) {
    const left = 1 - (100 - s.latency_slo_7d) / 5;
    if (s.latency_slo_7d < 95) return { tone: "danger", glyph: "critical", label: "Breached", left };
    if (left < 0.25) return { tone: "warn", glyph: "warning", label: "At risk", left };
    return { tone: "ok", glyph: "ok", label: "Met", left };
  },
  p95(s) {
    const r = s.now.p95 / s.slo_p95_ms;
    if (r > 1) return { tone: "danger", glyph: "critical", label: "Over target" };
    if (r > 0.8) return { tone: "warn", glyph: "warning", label: "Near target" };
    return { tone: "ok", glyph: "ok", label: "Within target" };
  },
  err(s) {
    const limit = 100 - s.slo_availability;
    const r = s.now.err / limit;
    if (r > 1) return { tone: "danger", glyph: "critical", label: "Over budget", limit };
    if (r > 0.8) return { tone: "warn", glyph: "warning", label: "Near budget", limit };
    return { tone: "ok", glyph: "ok", label: "Within budget", limit };
  },
  /* Model quality applies to the service that serves the model. */
  model(s) {
    if (s.kind !== "ML serving") return null;
    const checks = App.data.models.checks;
    const breach = checks.filter((c) => c.status === "breach");
    const warn = checks.filter((c) => c.status === "warning");
    const drift = breach.some((c) => /psi|embedding/i.test(c.id));
    if (breach.length) return { tone: "warn", glyph: "warning", label: drift ? "Input drift" : "Degraded", checks: breach.concat(warn) };
    if (warn.length) return { tone: "warn", glyph: "warning", label: "At risk", checks: warn };
    return { tone: "ok", glyph: "ok", label: "Healthy", checks: [] };
  },
  infra(s) {
    const parts = [App.health.avail(s), App.health.p95(s), App.health.err(s)];
    const worst = parts.find((x) => x.tone === "danger") || parts.find((x) => x.tone === "warn");
    return worst ? { tone: worst.tone, glyph: worst.glyph, label: worst.tone === "danger" ? "Failing" : "At risk" } : { tone: "ok", glyph: "ok", label: "Healthy" };
  },
};

App.agentName = (id) => ((App.data.agents.find((a) => a.id === id) || {}).name || id || "Agents");

/* Five at a time, newest first. The controls sit at the top right of the
   panel: a date box jumps to that day, ‹ shows newer, › shows older. */
App.pager = (listEl, ctrlEl, { items, timeOf, render, size = 5, noun = "items" }) => {
  let page = 0;
  const pages = Math.max(1, Math.ceil(items.length / size));
  const iso = (t) => new Date(App.ms(t)).toISOString().slice(0, 10);
  const lo = items.length ? iso(timeOf(items[items.length - 1])) : "";
  const hi = items.length ? iso(timeOf(items[0])) : "";
  const draw = () => {
    const slice = items.slice(page * size, page * size + size);
    ctrlEl.innerHTML = `<div class="pager">
      <span class="pg-range">${items.length ? `<b>${page * size + 1}–${page * size + slice.length}</b> of ${items.length}` : `No ${noun}`}</span>
      <label class="pg-date">${App.icon("calendar")}<input type="date" min="${lo}" max="${hi}" value="${slice.length ? iso(timeOf(slice[0])) : ""}" aria-label="Jump to a date"></label>
      <button type="button" class="btn sm icon" data-pg="newer" aria-label="Newer" ${page === 0 ? "disabled" : ""}>${App.icon("prev")}</button>
      <button type="button" class="btn sm icon" data-pg="older" aria-label="Older" ${page >= pages - 1 ? "disabled" : ""}>${App.icon("next")}</button></div>`;
    listEl.innerHTML = slice.length ? `<div class="xlist">${slice.map(render).join("")}</div>` : `<p class="empty-note">No ${noun} match.</p>`;
    App.$$("[data-pg]", ctrlEl).forEach((b) => b.addEventListener("click", () => { page += b.dataset.pg === "older" ? 1 : -1; page = Math.max(0, Math.min(pages - 1, page)); draw(); }));
    const inp = App.$("input", ctrlEl);
    inp.addEventListener("change", () => {
      if (!inp.value) return;
      const end = App.ms(`${inp.value}T23:59:59Z`);
      const k = items.findIndex((x) => App.ms(timeOf(x)) <= end);
      page = Math.max(0, Math.floor((k < 0 ? items.length - 1 : k) / size));
      draw();
    });
  };
  draw();
};

/* GPU for the model-serving service, CPU elsewhere. */
App.computeLabel = (s) => (s.kind === "ML serving" ? "GPU" : "CPU");

/* A service in trouble: an open incident (by severity) or a non-healthy status. */
App.trouble = (s) => {
  const o = App.data.incidents.filter((i) => i.status !== "Resolved" && i.services.includes(s.id));
  if (o.some((i) => i.severity === "SEV1" || i.severity === "SEV2") || s.status === "Down") return "danger";
  if (o.length || s.status !== "Healthy") return "warn";
  return null;
};
App.troublePalette = (tone) => (tone === "danger" ? "--pa: #dc2626; --pb: #450a0a" : "--pa: #e11d48; --pb: #4c0519");
App.servicesByTrouble = () => {
  const rank = { danger: 0, warn: 1 };
  return App.data.services.map((s, i) => ({ s, i, r: rank[App.trouble(s)] ?? 2 })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.s);
};

/* A styled dropdown: a button with the current value and a menu of options.
   Options: [value, label, colour?]. Fires onChange(value). */
App.ddHtml = (name, options, value, width) => {
  const cur = options.find((o) => o[0] === value) || options[0];
  const sq = (c) => (c ? `<i class="sq" style="background:${c}"></i>` : "");
  return `<div class="dd" data-ddn="${name}"${width ? ` style="--ddw:${width}px"` : ""}><button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false">${sq(cur[2])}<span class="dd-val">${App.esc(cur[1])}</span><span class="dd-chev">${App.icon("next")}</span></button>
    <div class="dd-menu" role="listbox" hidden>${options.map(([v, l, c]) => `<button type="button" role="option" data-ddv="${App.esc(v)}" aria-selected="${v === value}">${sq(c)}<span>${App.esc(l)}</span>${v === value ? `<span class="dd-tick">${App.icon("check")}</span>` : ""}</button>`).join("")}</div></div>`;
};
App.ddBind = (root, name, onChange) => {
  const dd = App.$(`[data-ddn="${name}"]`, root);
  if (!dd) return;
  const btn = App.$(".dd-btn", dd);
  const menu = App.$(".dd-menu", dd);
  const setOpen = (on) => { menu.hidden = !on; btn.setAttribute("aria-expanded", String(on)); dd.classList.toggle("on", on); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(menu.hidden); });
  document.addEventListener("click", (e) => { if (!dd.contains(e.target)) setOpen(false); });
  App.$$("[data-ddv]", dd).forEach((o) => o.addEventListener("click", () => {
    App.$(".dd-val", btn).textContent = App.$("span", o).textContent;
    const q = btn.querySelector(".sq");
    const oq = o.querySelector(".sq");
    if (q) q.remove();
    if (oq) btn.prepend(oq.cloneNode(true));
    App.$$("[data-ddv]", dd).forEach((x) => { x.setAttribute("aria-selected", String(x === o)); const t = x.querySelector(".dd-tick"); if (t) t.remove(); });
    o.insertAdjacentHTML("beforeend", `<span class="dd-tick">${App.icon("check")}</span>`);
    setOpen(false);
    onChange(o.dataset.ddv);
  }));
};

/* Moments the AI acted, for the violet stars on line charts: when it opened
   and diagnosed an incident, and when its proposed fix was executed. */
App.aiPoints = (t0, t1, filter) => {
  const out = [];
  for (const i of App.data.incidents) {
    if (i.handled_by !== "Agents" || (filter && !filter(i))) continue;
    const det = (i.timeline || []).find((s) => s.kind === "detect") || (i.detected ? { t: i.detected } : null);
    const act = (i.timeline || []).find((s) => s.kind === "action");
    const svc = i.services.map(App.serviceName).join(", ");
    if (det && App.ms(det.t) >= t0 && App.ms(det.t) <= t1) out.push({ x: App.ms(det.t), label: `AI detected ${i.id}`, onClick: () => App.openIncident(i.id),
      tip: App.tt({ head: `${App.fmt.dmy(det.t)} ${App.fmt.time(det.t)} UTC`, title: `AI detected ${i.id}`, text: `${i.title}. ${svc}. Found ${App.fmt.mins(i.mttd_min)} after impact began; ${i.alerts} alerts grouped into one incident.`, foot: "Click for the full incident" }) });
    if (act && App.ms(act.t) >= t0 && App.ms(act.t) <= t1) out.push({ x: App.ms(act.t), label: `AI fix for ${i.id}`, onClick: () => App.openIncident(i.id),
      tip: App.tt({ head: `${App.fmt.dmy(act.t)} ${App.fmt.time(act.t)} UTC`, title: `AI-proposed fix executed, ${i.id}`, text: `${act.text}${i.mitigation ? `. Approved by ${i.mitigation.approver}.` : "."}`, foot: "Click for the full incident" }) });
  }
  return out;
};
