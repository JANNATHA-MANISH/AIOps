/* Overview: what needs a person now, what changed since yesterday, KPIs, trends.
   First layer: status and the few things to act on. Second layer: tooltips.
   Third layer: drawers with evidence, prompts and traces. */

/* What needs attention, and what was closed recently. Every row is derived
   from the current data (incident state, test results, model checks, problem
   and runbook records), so the lists follow the simulation, not this snapshot. */
App.triage = () => {
  const d = App.data;
  const now = App.nowMs();
  const RANK = { critical: 0, high: 1, warning: 2, info: 3, unknown: 4 };
  const val = (c) => `${Math.abs(c.observed) < 1 && c.observed !== 0 ? c.observed.toFixed(3) : c.observed}${c.unit || ""}`;
  const incSvcs = (ids) => [...new Set(ids.flatMap((id) => (App.incident(id) || { services: [] }).services))];
  const mlService = (d.services.find((x) => x.kind === "ML serving") || {}).id;
  const suiteService = (st) => (d.services.find((x) => x.name === st.name || x.id === st.id) || {}).id || { mlops: mlService }[st.id];
  const attention = [];
  for (const i of d.incidents.filter((x) => x.status !== "Resolved")) {
    attention.push({
      tone: App.sevGlyph(i.severity), t: i.started, svcs: i.services, title: `${i.id} ${i.title}`,
      meta: `${i.status}. Next: ${i.fix}`, label: i.severity, action: "open-incident", id: i.id,
      tip: App.tt({ head: `${i.id}, ${i.severity}, ${i.status.toLowerCase()}`, title: i.title, list: [["Service", i.services.map(App.serviceName).join(", ")], ["Started", `${App.fmt.dateTime(i.started)} UTC`], ["Cause", i.cause], ["Next step", i.fix]], foot: "Select to open the incident" }),
    });
  }
  const breach = (d.models.checks || []).filter((c) => c.status === "breach");
  const warn = (d.models.checks || []).filter((c) => c.status === "warning");
  const evaluated = d.meta.now;
  if (breach.length) attention.push({
    tone: "critical", t: evaluated, svcs: mlService ? [mlService] : [], title: `${breach.length} model ${breach.length === 1 ? "threshold" : "thresholds"} breached`,
    meta: breach.map((c) => `${c.metric} ${val(c)}, limit ${c.op} ${c.value}`).join("; "), label: "Breach", action: "go", to: "models",
    tip: App.tt({ head: `Champion model ${d.models.champion}, checked ${App.fmt.dateTime(evaluated)} UTC`, title: "Breached", list: breach.map((c) => [c.metric, `${val(c)} against ${c.op} ${c.value}. ${c.action}`]), foot: "Select to open Models" }),
  });
  if (warn.length) attention.push({
    tone: "warning", t: evaluated, svcs: mlService ? [mlService] : [], title: `${warn.length} model ${warn.length === 1 ? "check is" : "checks are"} close to the limit`,
    meta: warn.map((c) => `${c.metric} ${val(c)}, limit ${c.op} ${c.value}`).join("; "), label: "Warning", action: "go", to: "models",
    tip: App.tt({ head: `Champion model ${d.models.champion}, checked ${App.fmt.dateTime(evaluated)} UTC`, title: "Close to the limit", list: warn.map((c) => [c.metric, `${val(c)} against ${c.op} ${c.value}`]), foot: "Select to open Models" }),
  });
  for (const p of d.problems.filter((x) => x.status !== "Resolved")) {
    attention.push({
      tone: p.status === "Open" ? "warning" : "info", t: p.opened, svcs: incSvcs(p.incidents), title: `${p.id} ${p.title}`,
      meta: `${p.status}, ${p.incidents.length} ${p.incidents.length === 1 ? "incident" : "incidents"}, owner ${p.owner}`, label: p.status, action: "open-problem", id: p.id,
      tip: App.tt({ head: `${p.id}, ${p.status.toLowerCase()}, opened ${App.fmt.dateTime(p.opened)} UTC`, title: p.title, list: [["Owner", p.owner], ["Fix", p.fix]], foot: "Select to open the problem record" }),
    });
  }
  for (const r of d.runbooks.filter((x) => x.status === "Draft")) {
    attention.push({
      tone: "info", t: r.updated, svcs: incSvcs(r.sources || []), title: `${r.id} ${r.title}`, meta: "Draft runbook. Agents only suggest approved runbooks.", label: "Draft", action: "open-runbook", id: r.id,
      tip: App.tt({ head: `${r.id}, draft, updated ${App.fmt.dateTime(r.updated)} UTC`, title: r.title, text: "Review and approve it before agents can suggest it." }),
    });
  }
  // Open incidents first (they affect users now), then by severity, newest first.
  const isInc = (r) => (r.action === "open-incident" ? 0 : 1);
  attention.sort((a, b) => isInc(a) - isInc(b) || RANK[a.tone] - RANK[b.tone] || App.ms(b.t) - App.ms(a.t));
  const resolved = d.incidents
    .filter((i) => i.status === "Resolved" && i.resolved && App.ms(i.resolved) >= now - 7 * 864e5)
    .sort((a, b) => App.ms(b.resolved) - App.ms(a.resolved))
    .map((i) => ({
      tone: "ok", t: i.resolved, tLabel: "Restored", svcs: i.services, maxTags: 1, title: `${i.id} ${i.title}`, meta: `${i.severity}. Started ${App.fmt.dateTime(i.started)}, restored in ${App.fmt.mins(i.mttr_min)}.`, action: "open-incident", id: i.id,
      tip: App.tt({ head: `${i.id}, resolved ${App.fmt.dateTime(i.resolved)} UTC`, title: i.title, list: [["Service", i.services.map(App.serviceName).join(", ")], ["Cause", i.cause], ["Fix", i.fix], ["Handled by", i.handled_by]], foot: "Select to open the incident" }),
    }));
  return { attention, resolved };
};

/* One timeline item: when and where first, then what, then what next. */
App.svcTags = (ids, max = 2) => {
  const list = [...new Set(ids || [])];
  if (!list.length) return "";
  return `${list.slice(0, max).map((id) => `<span class="svc-tag">${App.esc(App.serviceName(id))}</span>`).join("")}${list.length > max ? `<span class="svc-tag more">+${list.length - max}</span>` : ""}`;
};
App.triageRow = (r) => `<li class="tl-item tone-${r.tone}"><button type="button" class="triage-row" ${r.to ? `data-action="go" data-to="${r.to}"` : `data-action="${r.action}" data-id="${App.esc(r.id)}"`}>
  <span class="tl-dot">${App.glyph(r.tone)}</span>
  <span class="tr-main">
    <span class="tr-when">${App.dateBig(r.t, r.tLabel)}<span class="tr-svcs">${[...new Set(r.svcs || [])].slice(0, r.maxTags || 2).map(App.svcChip).join("")}</span></span>
    <span class="tr-title">${App.esc(r.title)}</span>
    <span class="tr-meta">${App.esc(r.meta.replace(/([<>]=?) (?=\d)/g, "$1\u00a0"))}</span>
  </span>
  ${r.label ? `<span class="tr-label">${App.esc(r.label)}</span>` : "<span></span>"}<span class="tr-go" aria-hidden="true">${App.icon("next")}</span></button></li>`;

const FEED_PAGE = 4;
const TL_PAGE = 3;
App.feedItem = (e) => `<div class="feed-item">${App.glyph(e.g)}<div><div class="feed-when"><time datetime="${App.esc(e.t)}">${App.fmt.stamp(e.t)}</time>${App.svcTags(e.svcs)}</div><div class="feed-text">${e.html}</div></div></div>`;


App.views.overview = {
  render() {
    const d = App.data;
    const k = d.kpis;
    const now = App.nowMs();
    const open = d.incidents.filter((i) => i.status !== "Resolved");

    // The open incident that matters most: highest severity, then the newest.
    const top = open.slice().sort((a, b) => a.severity.localeCompare(b.severity) || App.ms(b.started) - App.ms(a.started))[0];
    const worst = top ? App.sevTone(top.severity) || "danger" : "ok";
    const availMet = k.availability >= k.slo;
    const availTone = availMet ? "ok" : k.availability >= k.slo - 0.1 ? "warn" : "danger";
    const budgetPct = k.error_budget_remaining * 100;
    const budgetTone = budgetPct >= 50 ? "ok" : budgetPct >= 20 ? "warn" : "danger";
    const avail = App.chart("spark", { values: k.availability_daily, height: 30, name: "Availability", tone: availTone === "ok" ? "ok" : "warn", threshold: k.slo, thresholdLabel: "SLO", fmt: (v) => `${v.toFixed(2)}%`, labels: k.availability_daily.map((_, i) => `Day ${i + 1} of 7`) });
    const tri = App.triage();
    this.tri = tri;
    const RANK = { critical: 0, high: 1, warning: 2, info: 3, unknown: 4 };
    const attnTone = tri.attention.length ? tri.attention.map((r) => r.tone).sort((a, b) => RANK[a] - RANK[b])[0] : "ok";
    const tlList = (id, rows, label, hidden) => `<div class="tl-viewport${rows.length > TL_PAGE ? " has-more" : ""}" data-list="${id}" tabindex="0" aria-label="${label}" ${hidden ? "hidden" : ""}>
        <ul class="triage-list tline" id="${id}">${rows.slice(0, TL_PAGE).map(App.triageRow).join("")}</ul>
        ${rows.length > TL_PAGE ? `<div class="tl-more">Scroll for ${rows.length - TL_PAGE} more</div>` : ""}</div>`;
    this.attnTab = this.attnTab || "attn";
    this.opsTab = this.opsTab || "mttr";
    const isRes = this.attnTab === "res";
    const isNoise = this.opsTab === "noise";
    const attnCard = `<section class="panel triage-panel attn-card${isRes ? " is-res" : ""}" aria-label="Needs attention and resolved">
        <div class="panel-head">${App.switch2("attn-switch", [["attn", `Needs attention <span class="sw-n tone-${attnTone}">${tri.attention.length}</span>`], ["res", `Resolved <span class="sw-n tone-ok">${tri.resolved.length}</span>`]], this.attnTab, "lg")}
          <a class="triage-link link" href="#/incidents">All incidents${App.icon("next")}</a></div>
        ${tri.attention.length ? tlList("attn-list", tri.attention, "Items that need attention, most severe first", isRes) : `<p class="triage-empty" data-list="attn-list" ${isRes ? "hidden" : ""}>${App.glyph("ok")}Nothing needs attention right now.</p>`}
        ${tri.resolved.length ? tlList("res-list", tri.resolved, "Incidents resolved in the last 7 days, newest first", !isRes) : `<p class="triage-empty" data-list="res-list" ${!isRes ? "hidden" : ""}>No incidents were closed in the last 7 days.</p>`}
      </section>`;

    // Six KPIs in a compact 3 x 2 grid beside the attention card.
    // Small bars for the KPI tiles: no axes, just the shape.
    const miniBars = (vals, tones, h = 26) => { const mx = Math.max(...vals, 1e-9); const w = 100 / vals.length; return `<svg class="mini-bars" viewBox="0 0 100 ${h}" preserveAspectRatio="none">${vals.map((v, i) => `<rect x="${(i * w + w * 0.12).toFixed(2)}" y="${(h - Math.max(1.5, (v / mx) * h)).toFixed(2)}" width="${(w * 0.76).toFixed(2)}" height="${Math.max(1.5, (v / mx) * h).toFixed(2)}" rx="0.8" class="${tones ? tones[i] : ""}"/>`).join("")}</svg>`; };
    const burn = k.availability_daily.map((a) => Math.max(0, 100 - a));
    const worstDay = burn.indexOf(Math.max(...burn));
    const days14 = d.alerts_by_day.slice(-14);
    const maxA = days14.reduce((m, x) => (x.raw_alerts > m.raw_alerts ? x : m), days14[0]);
    const resolvedWeek = d.incidents.filter((i) => i.resolved && App.ms(i.resolved) >= now - 7 * 864e5).length;
    const runs = d.scenarios.flatMap((sc) => sc.runs || []);
    const cmp = (label, a, b, unit) => `<div class="kpi-cmp"><span>${label}</span><i style="--w:${Math.min(100, (a / Math.max(a, b)) * 100)}%" class="ok"></i><b>${App.fmt.num(a, 1).replace(/\.0$/, "")}${unit}</b><i style="--w:${Math.min(100, (b / Math.max(a, b)) * 100)}%"></i><b class="muted">${App.fmt.num(b, 1).replace(/\.0$/, "")}${unit}</b></div>`;
    const kpis = `<div class="band kpis kpi6">
      ${App.stat({ label: "Availability, 7 days", value: App.fmt.num(k.availability, 2), unit: "%", valueTone: availTone, delta: `<span class="t-${availTone}">${App.glyph(availTone === "ok" ? "ok" : "warning")} SLO <b>${k.slo}%</b> ${availMet ? "met" : "at risk"}</span>`, spark: avail, info: App.tt({ title: "Availability", text: `Share of requests that succeeded across all user-facing services, over the last 7 days. Green when at or above the ${k.slo}% SLO.` }) })}
      ${App.stat({ label: "Error budget left", value: App.fmt.num(budgetPct, 1), unit: "%", valueTone: budgetTone, delta: `<span class="meter-track inline" role="img" aria-label="${App.fmt.pct(k.error_budget_remaining)} of the error budget left"><span class="meter-fill ${budgetTone}" style="width:${budgetPct.toFixed(1)}%"></span></span>`, spark: `${miniBars(burn, burn.map((_, i) => (i === worstDay ? "warn" : "")))}<span class="kpi-note">Failed per day · peak ${burn[worstDay].toFixed(2)}%</span>`, info: App.tt({ title: "Error budget", text: `With a ${k.slo}% SLO, 0.5% of requests may fail over 7 days. This is how much of that allowance is still unspent.` }) })}
      ${App.stat({ label: "Open incidents", value: open.length, valueTone: open.length ? worst : "ok", delta: open.length ? open.map((i) => `<span class="kpi-inc">${App.ref(i.id)}<span class="t-${App.sevTone(i.severity) || "danger"}">${i.severity}</span><span>${App.esc(App.serviceName(i.origin || i.services[0]))}</span></span>`).join("") : `<span class="t-ok">${App.glyph("ok")} None</span>`, spark: `<span class="kpi-note"><b class="t-ok">${resolvedWeek}</b> resolved this week</span>`, info: App.tt({ title: "Open incidents", text: "Incidents not yet resolved." }) })}
      ${App.stat({ label: "Alerts to incidents", value: `${App.fmt.int(k.raw_alerts_30d)}<span class="to">→</span>${k.incidents_30d}`, delta: `<span class="t-ok"><b>${App.fmt.pct(k.noise_reduction)}</b> fewer pages</span>`, spark: `${miniBars(days14.map((x) => x.raw_alerts), days14.map((x) => (x.incidents ? "warn" : "")))}<span class="kpi-note">14 days · peak <b>${maxA.raw_alerts}</b> on ${App.fmt.dmy(`${maxA.date}T12:00:00Z`)}</span>`, info: App.tt({ title: "Alert grouping", text: "Incident Correlation groups alerts that share a dependency path and time window into one incident." }) })}
      ${App.stat({ label: "Time to detect", value: App.fmt.num(k.mttd_agents_min, 1).replace(/\.0$/, ""), unit: "min", delta: `was <b>${App.fmt.num(k.mttd_manual_min, 1)} min</b>`, spark: `${cmp("Detect", k.mttd_agents_min, k.mttd_manual_min, " min")}${cmp("Restore", k.mttr_agents_min, k.mttr_manual_min, " min")}`, info: App.tt({ title: "Mean time to detect", text: "From the first user impact to an open incident." }) })}
      ${App.stat({ label: "Root cause, first answer", value: App.fmt.num(k.agent_top1 * 100, 1), unit: "%", delta: `<b>${d.evaluation.false_blame}</b> false blames · ${App.fmt.num(k.tokens_per_incident / 1000, 1)}K tokens each`, spark: runs.length ? `<span class="kpi-runs">${runs.map((r) => `<i class="${r.top1 ? "ok" : "bad"}"></i>`).join("")}</span><span class="kpi-note">${runs.filter((r) => r.top1).length} of ${runs.length} runs right first time</span>` : "", info: App.tt({ title: "Top-1 accuracy", text: "How often the first answer names the true cause, replaying 8 known failure scenarios 3 times each." }) })}
    </div>`;

    // Traffic, errors and latency: one compact panel; pick a day and a service.
    this.tr = this.tr || { svc: "all", day: "all" };
    const tel = d.telemetry;
    const allTs = tel.ts && tel.ts.length ? tel.ts.map(App.ms) : tel.system.rps.map((_, i) => App.ms(tel.start) + i * tel.step_min * 60e3);
    const dayKeys = [...new Set(allTs.map((ms) => dayKey(ms)))].slice(-7);
    const curSvc = this.tr.svc === "all" ? null : d.services.find((x) => x.id === this.tr.svc);
    const sq = (id) => (id ? `<i class="sq" style="background:var(--svc${d.services.findIndex((x) => x.id === id) + 1}-a)"></i>` : '<i class="sq all"></i>');
    const curInt = Math.round((d.meta && d.meta.scrape_interval_sec) || 15);
    const intOpts = [
      [5, "5s", "Min"],
      [15, "15s", "Default"],
      [30, "30s", "Balanced"],
      [60, "60s", "Max"],
    ];
    const intPicker = `<div class="dd dd-int" data-dd="tr-int">
      <button type="button" class="dd-btn sm" aria-haspopup="listbox" aria-expanded="false" aria-label="Live update interval (min 5s, max 60s)">
        <span class="int-dot" aria-hidden="true"></span>
        <span class="dd-val">Live: ${curInt}s</span>
        <span class="dd-chev">${App.icon("next")}</span>
      </button>
      <div class="dd-menu dd-menu-right" role="listbox" hidden>
        <div class="dd-head">Live updates · Min 5s / Max 60s</div>
        ${intOpts.map(([sec, lbl, note]) => `<button type="button" role="option" data-trint="${sec}" aria-selected="${curInt === sec}">
          <span class="strong">${lbl}</span><span class="muted small">${note}</span>${curInt === sec ? `<span class="dd-tick">${App.icon("check")}</span>` : ""}
        </button>`).join("")}
      </div>
    </div>`;
    const trafficPanel = `<section class="panel traffic-panel">
      <div class="panel-head"><div><h2 class="panel-title">Traffic, errors and latency</h2><p class="panel-sub" id="tr-sub"></p></div>
        <div class="panel-actions">${intPicker}${App.dataButton("Traffic, errors and latency", ["Time (UTC)", "Requests/s", "Error rate", "p95"], allTs.map((ms, i) => [App.fmt.dateTime(new Date(ms).toISOString()), (tel.system.rps[i] || 0).toFixed(1), `${(tel.system.err[i] || 0).toFixed(3)}%`, `${tel.system.p95[i] || 0} ms`]))}</div></div>
      <div class="tr-controls">
        <div class="dd" data-dd="svc">
          <button type="button" class="dd-btn" aria-haspopup="listbox" aria-expanded="false">${sq(curSvc && curSvc.id)}<span class="dd-val">${curSvc ? App.esc(curSvc.name) : "All services"}</span><span class="dd-chev">${App.icon("next")}</span></button>
          <div class="dd-menu" role="listbox" hidden>${[["all", "All services"], ...d.services.map((x) => [x.id, x.name])].map(([v, l]) => `<button type="button" role="option" data-trsvc="${v}" aria-selected="${this.tr.svc === v}">${sq(v === "all" ? null : v)}<span>${App.esc(l)}</span>${this.tr.svc === v ? `<span class="dd-tick">${App.icon("check")}</span>` : ""}</button>`).join("")}</div>
        </div>
        <div class="tr-days" role="group" aria-label="Day">${[["all", "7 days", "All"], ...dayKeys.map((x) => { const t = new Date(`${x}T12:00:00Z`); return [x, `${t.getUTCDate()}`, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][t.getUTCDay()]]; })].map(([v, n, w]) => `<button type="button" data-trday="${v}" aria-pressed="${this.tr.day === v}" title="${v === "all" ? "Last 7 days" : App.fmt.dmy(`${v}T12:00:00Z`)}"><small>${w}</small><b>${n}</b></button>`).join("")}</div>
      </div>
      <div id="tr-charts"></div>
      <div class="chart-foot">${App.legend([{ kind: "line", tone: "s1", label: "Traffic" }, { kind: "line", tone: "danger", label: "Error rate" }, { kind: "line", tone: "warn", label: "Latency" }, { kind: "threshold", label: "Limit" }, { kind: "band", label: "Incident" }, { kind: "dot", ring: true, tone: "info", label: "Deployment" }])}</div>
    </section>`;

    const recoPanel = `<section class="panel reco-panel">
      <div class="panel-head"><div><h2 class="panel-title">Recommended next actions</h2><p class="panel-sub">Fixes proposed by the agents and tests, most impact first. Select one to have the assistant explain it.</p></div><span class="count-pill">${d.recommendations.length}</span></div>
      <div class="reco reco-scroll">${d.recommendations.map((r, i) => `<button type="button" class="reco-item" data-action="ask-reco" data-title="${App.esc(r.title)}">
        <span class="reco-n">${i + 1}</span><div class="reco-body"><div class="reco-head"><span class="reco-title">${App.esc(r.title)}</span><span class="reco-ask" aria-hidden="true">${App.icon("chat")}</span></div><div class="reco-detail">${App.esc(r.detail)}</div>
        <div class="reco-meta"><span class="imp imp-${r.impact.toLowerCase()}"><i></i>${App.esc(r.impact)} impact</span><span class="reco-src">${App.icon("agents")}${App.esc(r.source)}</span></div>
        </div></button>`).join("")}</div></section>`;

    // Time to restore and alert noise: one card, a switch on top.
    const days = d.alerts_by_day;
    const noise = App.chart("bars", {
      label: "Alerts per day, grouped versus suppressed",
      height: 170, stacked: true, categories: days.map((x) => x.date),
      tickFmt: (c) => App.fmt.date(c), yFmt: (v) => App.fmt.int(v),
      series: [
        { name: "Grouped into incidents", tone: "s1", values: days.map((x) => x.raw_alerts - x.suppressed) },
        { name: "Suppressed as noise", tone: "s2", values: days.map((x) => x.suppressed) },
      ],
      tip: (i) => {
        const x = days[i];
        return App.tt({ head: App.fmt.dmy(`${x.date}T00:00:00Z`), rows: [
          { key: App.legendKey("s1"), label: "Grouped", value: App.fmt.int(x.raw_alerts - x.suppressed) },
          { key: App.legendKey("s2"), label: "Suppressed", value: App.fmt.int(x.suppressed) },
          { key: null, label: "Incidents opened", value: x.incidents },
          { key: null, label: "Deployments", value: x.deployments },
        ] });
      },
    });
    const live = App.ms(d.meta.agents_live_at);
    const start = now - d.meta.history_days * 86400e3;
    const pts = d.incidents.filter((i) => i.mttr_min != null).map((i) => ({
      x: App.ms(i.started), y: i.mttr_min, kind: i.handled_by === "Agents" ? "ok" : "ring", label: `${i.id}, ${i.mttr_min} minutes`,
      tip: App.tt({ head: `${App.fmt.dmy(i.started)} ${App.fmt.time(i.started)} UTC`, title: `${i.id} ${i.title}`, rows: [{ key: null, label: "Service", value: i.services.map(App.serviceName).join(", ") }, { key: null, label: "Time to restore", value: App.fmt.mins(i.mttr_min) }, { key: null, label: "Handled by", value: i.handled_by }], foot: "Click to open" }),
      onClick: () => App.openIncident(i.id),
    }));
    const mttr = App.chart("scatter", {
      label: "Time to restore per incident, before and after agents", height: 170, x0: start, x1: now, points: pts,
      yFmt: (v) => `${v}`, era: { x: live, label: "Agents live" },
      medians: [{ x0: start, x1: live, y: k.mttr_manual_min, tone: "s2", anchor: "end", label: `Median ${App.fmt.int(k.mttr_manual_min)} min` }, { x0: live, x1: now, y: k.mttr_agents_min, tone: "ok", label: `Median ${App.fmt.num(k.mttr_agents_min, 1)} min` }],
    });
    const opsPanel = `<section class="panel ops-panel">
      <div class="panel-head">${App.switch2("ops-switch", [["mttr", "Time to restore"], ["noise", "Alert noise"]], this.opsTab)}<p class="panel-sub ops-sub" data-ops="mttr" ${isNoise ? "hidden" : ""}>Each dot one incident · median <b>${App.fmt.num(k.mttr_agents_min, 1)} min</b> with agents, was ${App.fmt.int(k.mttr_manual_min)} min</p><p class="panel-sub ops-sub" data-ops="noise" ${!isNoise ? "hidden" : ""}>${App.fmt.int(k.raw_alerts_30d)} alerts in 30 days became ${k.incidents_30d} incidents</p></div>
      <div data-ops="mttr" ${isNoise ? "hidden" : ""}>${mttr}<div class="chart-foot">${App.legend([{ kind: "dot", ring: true, label: "Manual" }, { kind: "dot", tone: "ok", label: "With agents" }, { kind: "line", tone: "s2", dashed: true, label: "Median, manual" }, { kind: "line", tone: "ok", label: "Median, agents" }])}</div></div>
      <div data-ops="noise" ${!isNoise ? "hidden" : ""}>${noise}<div class="chart-foot">${App.legend([{ kind: "bar", tone: "s1", label: "Grouped into incidents" }, { kind: "bar", tone: "s2", label: "Suppressed as noise" }])}</div></div>
    </section>`;

    // Live service health: independent local ports scraped at active cadence.
    const scrapeSec = Math.round((d.meta && d.meta.scrape_interval_sec) || 15);
    const health = `<section class="panel flush-head"><div class="panel-head"><div><h2 class="panel-title">Live service health</h2><p class="panel-sub">Independent local ports scraped every ${scrapeSec} seconds. Select any service for its full page and log summary.</p></div></div>
      <div class="health-grid">${App.servicesByTrouble().map((s) => {
        const oi = d.incidents.filter((i) => i.status !== "Resolved" && i.services.includes(s.id));
        const av = s.availability_7d >= s.slo_availability;
        const tr = App.trouble(s);
        return `<a class="htile accent${tr ? ` trouble tone-${tr}` : ""}" href="#/service/${s.id}" style="${tr ? App.troublePalette(tr) : App.svcPalette(s.id)}">${tr ? `<span class="pin">${App.icon("pin")}Needs attention</span>` : ""}
          <div class="ht-top"><span class="ht-name">${App.esc(s.name)} <span class="mono small muted">:${s.port}</span></span>${App.chip(s.status)}</div>
          <div class="ht-issue">${oi.length ? `${App.glyph(App.sevGlyph(oi[0].severity))}<b>${oi.length} open</b> · ${App.esc(oi[0].id)}` : `${App.glyph("ok")}No open issues`}<span>· v${App.esc(s.version || "-")} · ${s.incidents_30d} incidents · ${s.changes_30d} changes</span></div>
          <div class="ht-stats"><div><span>p95</span><b class="${s.now.p95 > s.slo_p95_ms ? "t-danger" : ""}">${App.fmt.int(s.now.p95)} ms</b></div><div><span>Errors</span><b>${s.now.err.toFixed(2)}%</b></div><div><span>Avail. 7d</span><b class="${av ? "" : "t-danger"}">${s.availability_7d >= 99.995 ? "100" : App.fmt.num(s.availability_7d, 2)}%</b></div><div><span>${App.computeLabel(s)}</span><b>${s.now.cpu.toFixed(0)}%</b></div></div>
          <div class="ht-spark">${App.chart("spark", { values: s.spark.p95, height: 24, name: "p95", fmt: (v) => `${App.fmt.int(v)} ms`, labels: s.spark.p95.map((_, i) => App.fmt.time(new Date(now - (s.spark.p95.length - 1 - i) * scrapeSec * 1e3).toISOString())) })}</div>
        </a>`;
      }).join("")}</div></section>`;

    return `<section class="hero">
        <div class="hero-main"><h1 class="hero-title">AIOps ML</h1></div>
        <aside class="hero-side" id="cal-wrap">${App.calHtml()}</aside>
      </section>
      <div id="day-panel"></div>
      <div class="grid row-attn"><div class="c-5">${kpis}</div><div class="c-7">${attnCard}</div></div>
      <div class="grid"><div class="c-8">${trafficPanel}</div><div class="c-4">${recoPanel}</div></div>
      <div class="grid"><div class="c-4">${opsPanel}</div><div class="c-8">${health}</div></div>`;
  },
  /* Needs attention and Resolved: three rows, more load as a list is scrolled
     to its end. The switch shows one list at a time. */
  mount(page) {
    if (App.cal.sel) App.drawDay(false);
    const lists = [];
    const lazy = (vp, items) => {
      if (!vp) return;
      const list = vp.firstElementChild;
      const more = vp.querySelector(".tl-more");
      let shown = Math.min(TL_PAGE, items.length);
      const entry = { vp };
      lists.push(entry);
      const label = () => { if (more) more.textContent = shown >= items.length ? `That is all ${items.length}` : `Scroll for ${items.length - shown} more`; };
      vp.addEventListener("scroll", () => {
        const atEnd = vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 6;
        vp.classList.toggle("scrolled", vp.scrollTop > 2);
        if (atEnd && shown < items.length) {
          list.insertAdjacentHTML("beforeend", items.slice(shown, shown + TL_PAGE).map(App.triageRow).join(""));
          shown = Math.min(items.length, shown + TL_PAGE);
          label();
        }
        vp.classList.toggle("at-end", shown >= items.length && vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 6);
      }, { passive: true });
      entry.fill = () => {
        if (vp.hidden) return;
        while (shown < items.length && vp.scrollHeight <= vp.clientHeight + 1) { list.insertAdjacentHTML("beforeend", App.triageRow(items[shown])); shown += 1; label(); }
      };
    };
    const tri = this.tri || { attention: [], resolved: [] };
    lazy(App.$('[data-list="attn-list"].tl-viewport', page), tri.attention);
    lazy(App.$('[data-list="res-list"].tl-viewport', page), tri.resolved);
    const fit = () => {
      for (const l of lists) {
        if (l.vp.hidden) continue;
        const items = [...l.vp.firstElementChild.children].slice(0, TL_PAGE);
        const last = items[items.length - 1];
        l.vp.style.maxHeight = last ? `${Math.ceil(last.offsetTop + last.offsetHeight + 22)}px` : "";
        if (l.fill) l.fill();
      }
    };
    fit();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (page.isConnected) fit(); });
    page.addEventListener("segchange", (e) => {
      const g = e.target.closest("[data-seg]");
      if (!g) return;
      if (g.dataset.seg === "attn-switch") {
        this.attnTab = e.detail;
        App.$$("[data-list]", page).forEach((x) => { x.hidden = x.dataset.list !== (e.detail === "res" ? "res-list" : "attn-list"); });
        const card = g.closest(".attn-card");
        if (card) card.classList.toggle("is-res", e.detail === "res");
        fit();
      }
      if (g.dataset.seg === "ops-switch") {
        this.opsTab = e.detail;
        App.$$("[data-ops]", page).forEach((x) => { x.hidden = x.dataset.ops !== e.detail; });
        window.dispatchEvent(new Event("resize"));
      }
    });
    // Traffic: a day and a service.
    const drawTr = () => {
      const box = App.$("#tr-charts", page);
      if (!box) return;
      box.innerHTML = App.trafficCharts(this.tr);
      App.mountCharts(box);
      const sub = App.$("#tr-sub", page);
      const sec = (App.data.meta && App.data.meta.scrape_interval_sec) || 15;
      if (sub) sub.textContent = `${this.tr.svc === "all" ? "All services" : App.serviceName(this.tr.svc)}, ${this.tr.day === "all" ? "live scraped series" : App.fmt.dmy(`${this.tr.day}T12:00:00Z`)}, ${Math.round(sec)}-second live updates`;
    };
    drawTr();
    const dd = App.$('[data-dd="svc"]', page);
    if (dd) {
      const btn = App.$(".dd-btn", dd);
      const menu = App.$(".dd-menu", dd);
      const setOpen = (on) => { menu.hidden = !on; btn.setAttribute("aria-expanded", String(on)); dd.classList.toggle("on", on); };
      btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(menu.hidden); });
      document.addEventListener("click", (e) => { if (!dd.contains(e.target)) setOpen(false); });
      App.$$("[data-trsvc]", dd).forEach((o) => o.addEventListener("click", () => {
        this.tr.svc = o.dataset.trsvc;
        App.$(".dd-val", btn).textContent = App.$("span", o).textContent;
        btn.querySelector(".sq").replaceWith(o.querySelector(".sq").cloneNode(true));
        App.$$("[data-trsvc]", dd).forEach((x) => { x.setAttribute("aria-selected", String(x === o)); const t = x.querySelector(".dd-tick"); if (t) t.remove(); });
        o.insertAdjacentHTML("beforeend", `<span class="dd-tick">${App.icon("check")}</span>`);
        setOpen(false);
        drawTr();
      }));
    }
    const intDd = App.$('[data-dd="tr-int"]', page);
    if (intDd) {
      const btn = App.$(".dd-btn", intDd);
      const menu = App.$(".dd-menu", intDd);
      const setOpen = (on) => { menu.hidden = !on; btn.setAttribute("aria-expanded", String(on)); intDd.classList.toggle("on", on); };
      btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(menu.hidden); });
      document.addEventListener("click", (e) => { if (!intDd.contains(e.target)) setOpen(false); });
      App.$$("[data-trint]", intDd).forEach((o) => o.addEventListener("click", async () => {
        const sec = Number(o.dataset.trint);
        setOpen(false);
        try { await App.live.setScrapeInterval(sec); } catch (e) { App.toast(e.message); }
      }));
    }
    App.$$("[data-trday]", page).forEach((b) => b.addEventListener("click", () => {
      this.tr.day = b.dataset.trday;
      App.$$("[data-trday]", page).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      drawTr();
    }));
    clearTimeout(App._fitT);
    window.removeEventListener("resize", App._fitOverview || (() => {}));
    App._fitOverview = () => { clearTimeout(App._fitT); App._fitT = setTimeout(() => { if (page.isConnected && App.current === "overview") fit(); }, 120); };
    window.addEventListener("resize", App._fitOverview);
  },
};

/* Three small charts for one service (or all) and one day (or 7 days). */
App.trafficCharts = ({ svc, day }) => {
  const d = App.data;
  const tel = d.telemetry;
  const src = svc === "all" ? tel.system : (tel.services[svc] || tel.system);
  const rawTs = (svc !== "all" && tel.services[svc] && tel.services[svc].ts && tel.services[svc].ts.length)
    ? tel.services[svc].ts.map(App.ms)
    : (tel.ts && tel.ts.length ? tel.ts.map(App.ms) : src.rps.map((_, i) => App.ms(tel.start) + i * tel.step_min * 60e3));
  let idx = rawTs.map((_, i) => i);
  if (day !== "all") {
    const t0 = App.ms(`${day}T00:00:00Z`);
    const filt = idx.filter((i) => rawTs[i] >= t0 && rawTs[i] < t0 + 864e5);
    if (filt.length >= 2) idx = filt;
  }
  const xs = idx.map((i) => rawTs[i]);
  if (xs.length < 2) return '<p class="empty-note">Collecting live 15-second scrapes from :8001–:8003…</p>';
  const sl = (a) => idx.map((i) => a[i] ?? 0);
  const rpsV = sl(src.rps);
  const errV = sl(src.err);
  const p95V = sl(src.p95);
  const mm = (arr) => (arr.length ? [Math.min(...arr), Math.max(...arr)] : [0, 0]);
  const [rpsMin, rpsMax] = mm(rpsV);
  const [errMin, errMax] = mm(errV);
  const [p95Min, p95Max] = mm(p95V);
  const svcObj = (svc === "all" ? d.services.find((s) => s.id === "backend-api") : d.services.find((s) => s.id === svc)) || d.services[0];
  const common = { x: xs, ai: App.aiPoints(xs[0], xs[xs.length - 1], svc === "all" ? undefined : (i) => i.services.includes(svc)), bands: App.incidentBands(xs[0], xs[xs.length - 1], svc === "all" ? undefined : (i) => i.services.includes(svc)), markers: App.deployMarkers(xs[0], xs[xs.length - 1], svc === "all" ? undefined : svc), markerLines: false, group: "sys", height: 78, padL: 40, yTicks: 2, hint: "Shaded: incident. Dot on the axis: deployment." };
  return `<div class="chart-stack small">
    <div class="chart-caption"><span><b>Requests</b> per second</span><span class="tr-mm">min ${rpsMin.toFixed(1)} · max ${rpsMax.toFixed(1)} rps</span></div>
    ${App.chart("line", { ...common, label: "Requests per second", series: [{ name: "Requests/s", tone: "s1", values: rpsV, area: true, fmt: (v) => `${v.toFixed(1)} rps` }], yFmt: (v) => App.fmt.compact(v) })}
    <div class="chart-caption"><span><b>Error rate</b>, share of requests</span><span class="tr-mm">min ${errMin.toFixed(2)}% · max ${errMax.toFixed(2)}% · Budget 0.5%</span></div>
    ${App.chart("line", { ...common, label: "Error rate", series: [{ name: "Error rate", tone: "danger", values: errV, fmt: (v) => `${v.toFixed(2)}%` }], yFmt: (v) => `${v}%`, thresholds: [{ y: 0.5, label: "" }] })}
    <div class="chart-caption"><span><b>Latency</b>, p95</span><span class="tr-mm">min ${App.fmt.int(p95Min)} · max ${App.fmt.int(p95Max)} ms · SLO ${svcObj.slo_p95_ms} ms</span></div>
    ${App.chart("line", { ...common, label: "p95 latency", series: [{ name: "p95 latency", tone: "warn", values: p95V, fmt: (v) => `${App.fmt.int(v)} ms` }], yFmt: (v) => (v >= 1000 ? `${v / 1000}s` : `${v}`), thresholds: [{ y: svcObj.slo_p95_ms, label: "" }] })}
  </div>`;
};

/* Bar-shaped key for tooltips, so bar charts' keys mirror their marks. */
App.legendKey = (tone) => `<svg class="k" viewBox="0 0 14 8" aria-hidden="true"><rect x="3" y="0" width="8" height="8" rx="2" fill="var(--${tone})"/></svg>`;

/* ------------------------------------------------------------ date strip
   A small week strip under the title. Each day shows a dot when something
   happened (its colour is the worst incident that day). Selecting a day opens
   that day below: its charts and every event with date, time and service. */
App.cal = { week: null, month: null, sel: null, big: false, pop: false };
const weekStartOf = (ms) => { const d = new Date(dayKey(ms)); const dow = (d.getUTCDay() + 6) % 7; return d.getTime() - dow * DAY; };
const DAY = 864e5;
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

App.dayEvents = (key) => {
  const d = App.data;
  const t0 = App.ms(`${key}T00:00:00Z`);
  const t1 = t0 + DAY;
  const inDay = (iso) => iso && App.ms(iso) >= t0 && App.ms(iso) < t1;
  const ml = (d.services.find((x) => x.kind === "ML serving") || {}).id;
  const rows = [];
  for (const i of d.incidents) {
    if (inDay(i.started)) rows.push({ tone: App.sevGlyph(i.severity), t: i.started, svcs: i.services, title: `${i.id} opened: ${i.title}`, meta: `${i.severity}. Cause: ${i.cause}`, label: i.severity, action: "open-incident", id: i.id, inc: i });
    if (inDay(i.resolved)) rows.push({ tone: "ok", t: i.resolved, svcs: i.services, title: `${i.id} resolved: ${i.title}`, meta: `Restored in ${App.fmt.mins(i.mttr_min)}. Fix: ${i.fix}`, label: "Resolved", action: "open-incident", id: i.id });
  }
  for (const c of d.changes) if (inDay(c.time)) rows.push({ tone: c.incident ? "warning" : "info", t: c.time, svcs: [c.service], title: `${c.id} ${c.title}`, meta: `${App.cap(c.type)} change, ${c.from} to ${c.to}, by ${c.author}`, label: c.outcome, action: "open-change", id: c.id });
  for (const x of d.deployments) if (inDay(x.started)) rows.push({ tone: x.verdict === "Regressed" ? "critical" : "ok", t: x.started, svcs: [x.service], title: `${x.id} ${App.serviceName(x.service)} ${x.from} to ${x.to}`, meta: `${x.strategy}. ${x.action}`, label: x.verdict, action: "open-deployment", id: x.id });
  for (const v of d.models.versions) if (inDay(v.registered)) rows.push({ tone: v.gate === "passed" ? "ok" : "critical", t: v.registered, svcs: ml ? [ml] : [], title: `Model ${v.version} registered`, meta: `Release gate ${v.gate}${v.note ? `. ${v.note}` : ""}`, label: v.stage, action: "go", to: "models" });
  return rows.sort((a, b) => App.ms(a.t) - App.ms(b.t));
};

/* Date picker: an input showing dd/mm/yy; selecting it opens a month calendar.
   Under it a 30-day streak, one square per day, darker for busier days and
   red-toned on incident days. Selecting a day opens it below the title. */
App.dayTone = (key) => {
  const RANK = { critical: 0, high: 1, warning: 2, info: 3, ok: 4, unknown: 5 };
  const ev = App.dayEvents(key);
  const inc = ev.filter((r) => r.inc).map((r) => r.tone).sort((a, b) => RANK[a] - RANK[b])[0];
  return { ev, inc };
};
App.calHtml = () => {
  const d = App.data;
  const now = App.nowMs();
  const first = now - (d.meta.history_days - 1) * DAY;
  if (App.cal.week == null) App.cal.week = weekStartOf(now);
  const ws = App.cal.week;
  const sel = App.cal.sel;
  let total = 0;
  const days = Array.from({ length: 7 }, (_, k) => {
    const ms = ws + k * DAY;
    const key = dayKey(ms);
    const out = ms > now || ms + DAY <= first;
    const t = out ? { ev: [], inc: null } : App.dayTone(key);
    total += t.ev.length;
    const tone = t.inc || (t.ev.length ? "info" : "");
    return `<button type="button" class="cal-day${key === dayKey(now) ? " today" : ""}${sel === key ? " sel" : ""}" data-action="cal-day" data-day="${key}" ${out ? "disabled" : ""} aria-label="${App.fmt.dmy(`${key}T12:00:00Z`)}, ${t.ev.length} events" ${out ? "" : App.tip(App.tt({ head: App.fmt.full(`${key}T12:00:00Z`).replace(/, 12:00 UTC$/, ""), title: t.ev.length ? `${t.ev.length} ${t.ev.length === 1 ? "event" : "events"}` : "Nothing happened", list: t.ev.slice(0, 5).map((r) => [App.fmt.time(r.t), r.title]), foot: t.ev.length ? "Select to see the day" : "" }))}>
      <span class="cal-dow">${["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"][k]}</span><span class="cal-num">${new Date(ms).getUTCDate()}</span><span class="cal-dot ${tone ? `tone-${tone}` : ""}"></span></button>`;
  });
  // Month grid for the calendar button.
  if (App.cal.month == null) App.cal.month = Date.UTC(new Date(ws).getUTCFullYear(), new Date(ws).getUTCMonth(), 1);
  const m0 = new Date(App.cal.month);
  const mDays = new Date(Date.UTC(m0.getUTCFullYear(), m0.getUTCMonth() + 1, 0)).getUTCDate();
  const cells = Array.from({ length: (m0.getUTCDay() + 6) % 7 }, () => '<span class="mc-pad"></span>');
  for (let n = 1; n <= mDays; n++) {
    const ms = App.cal.month + (n - 1) * DAY;
    const key = dayKey(ms);
    const out = ms > now || ms + DAY <= first;
    const t = out ? { ev: [], inc: null } : App.dayTone(key);
    cells.push(`<button type="button" class="mc-day${key === dayKey(now) ? " today" : ""}${sel === key ? " sel" : ""}" data-action="cal-day" data-day="${key}" ${out ? "disabled" : ""}>${n}${t.ev.length ? `<i class="tone-${t.inc || "info"}"></i>` : ""}</button>`);
  }
  const month = new Date(ws + 3 * DAY).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const mName = m0.toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const liveOn = App.live && App.live.connected;
  return `<div class="cal" role="group" aria-label="Pick a day">
    <div class="cal-head"><b>${month}</b><span class="cal-count">${total} ${total === 1 ? "event" : "events"}</span>
      <span class="cal-nav"><span class="live-pill cal-live${liveOn ? "" : " off"}" id="cal-live-pill" title="Live SSE telemetry on :8000"><i></i>${liveOn ? "Live" : "Syncing"}</span><button type="button" class="cal-btn" data-action="cal-prev" aria-label="Previous week" ${ws - DAY < first ? "disabled" : ""}>${App.icon("prev")}</button><button type="button" class="cal-btn" data-action="cal-next" aria-label="Next week" ${ws + 7 * DAY > now ? "disabled" : ""}>${App.icon("next")}</button></span></div>
    <div class="cal-search"><button type="button" class="cal-ico${App.cal.pop ? " on" : ""}" data-action="dp-toggle" aria-label="Open the calendar">${App.icon("calendar")}</button><input type="text" inputmode="numeric" placeholder="Search a date, dd/mm/yy" value="${sel ? App.fmt.dmy(`${sel}T12:00:00Z`) : ""}" aria-label="Search a date, dd/mm/yy" data-cal-input>${sel ? '<button type="button" class="cal-clear" data-action="day-close" aria-label="Clear the date">' + App.icon("close") + "</button>" : ""}</div>
    <div class="dp-pop" ${App.cal.pop ? "" : "hidden"}>
      <div class="mc-head"><button type="button" class="cal-btn" data-action="mon-prev" aria-label="Previous month" ${App.cal.month > first ? "" : "disabled"}>${App.icon("prev")}</button><b>${mName}</b><button type="button" class="cal-btn" data-action="mon-next" aria-label="Next month" ${Date.UTC(m0.getUTCFullYear(), m0.getUTCMonth() + 1, 1) <= now ? "" : "disabled"}>${App.icon("next")}</button></div>
      <div class="mc-grid">${["M", "T", "W", "T", "F", "S", "S"].map((x) => `<span class="mc-dow">${x}</span>`).join("")}${cells.join("")}</div>
    </div>
    <div class="cal-grid">${days.join("")}</div>
    <p class="cal-msg" aria-live="polite"></p></div>`;
};

App.dayPanelHtml = (key) => {
  const d = App.data;
  const tel = d.telemetry;
  const t0 = App.ms(`${key}T00:00:00Z`);
  const t1 = t0 + DAY;
  const rows = App.dayEvents(key);
  const big = App.cal.big;
  const start = App.ms(tel.start);
  const step = tel.step_min * 60e3;
  const i0 = Math.max(0, Math.ceil((t0 - start) / step));
  const i1 = Math.min(tel.count - 1, Math.floor((t1 - start) / step));
  let charts = '<p class="day-note">Detailed 15-minute telemetry is kept for the last 7 days. The events on the right come from the incident, change and deployment records.</p>';
  if (i1 - i0 > 8) {
    const x = Array.from({ length: i1 - i0 + 1 }, (_, k) => start + (i0 + k) * step);
    const api = d.services.find((s) => s.id === "backend-api") || d.services[0];
    const at = App.cal.at && App.ms(App.cal.at) >= t0 && App.ms(App.cal.at) < t1 ? { x: App.ms(App.cal.at), tone: "brand" } : null;
    const common = { x, cursor: at, ai: App.aiPoints(x[0], x[x.length - 1]), bands: App.incidentBands(x[0], x[x.length - 1]), markers: App.deployMarkers(x[0], x[x.length - 1]), markerLines: false, group: "day", height: big ? 190 : 104, padL: 40, yTicks: 3, hint: "Shaded: incident. Dot on the axis: deployment." };
    const sl = (a) => a.slice(i0, i1 + 1);
    charts = `<div class="chart-caption"><span><b>Requests</b> per second</span></div>
      ${App.chart("line", { ...common, label: `Requests per second on ${key}`, series: [{ name: "Requests/s", tone: "s1", values: sl(tel.system.rps), area: true, fmt: (v) => `${v.toFixed(1)} rps` }], yFmt: (v) => App.fmt.compact(v) })}
      <div class="chart-caption"><span><b>Error rate</b></span><span>Budget 0.5%</span></div>
      ${App.chart("line", { ...common, label: `Error rate on ${key}`, series: [{ name: "Error rate", tone: "danger", values: sl(tel.system.err), fmt: (v) => `${v.toFixed(2)}%` }], yFmt: (v) => `${v}%`, thresholds: [{ y: 0.5, label: "" }] })}
      <div class="chart-caption"><span><b>Latency</b>, API p95</span><span>SLO ${api.slo_p95_ms} ms</span></div>
      ${App.chart("line", { ...common, label: `API p95 on ${key}`, series: [{ name: "p95 latency", tone: "warn", values: sl(tel.system.p95), fmt: (v) => `${App.fmt.int(v)} ms` }], yFmt: (v) => (v >= 1000 ? `${v / 1000}s` : `${v}`), thresholds: [{ y: api.slo_p95_ms, label: "" }] })}`;
  }
  const n = (f) => rows.filter(f).length;
  const pl = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
  const title = App.fmt.full(`${key}T12:00:00Z`).replace(/, 12:00 UTC$/, "");
  return `<section class="panel day-panel${big ? " big" : ""}" aria-labelledby="day-h">
    <div class="panel-head"><div><h2 class="panel-title" id="day-h">${App.esc(title)}</h2>
      <p class="panel-sub">${rows.length ? `${pl(n((r) => r.inc), "incident")} opened, ${pl(n((r) => r.action === "open-change"), "change")}, ${pl(n((r) => r.action === "open-deployment"), "deployment")}. All times UTC.` : "Nothing happened on this day."}</p></div>
      <div class="panel-actions"><button type="button" class="btn sm ai-btn${App.cal.sum ? " on" : ""}" data-action="day-sum" aria-expanded="${!!App.cal.sum}">${App.icon("agents")}AI summary</button><button type="button" class="btn sm icon" data-action="day-size" aria-label="${big ? "Make the charts smaller" : "Make the charts bigger"}">${App.icon(big ? "minimize2" : "maximize")}</button><button type="button" class="btn sm icon quiet" data-action="day-close" aria-label="Close the day">${App.icon("close")}</button></div></div>
    ${App.cal.sum ? App.daySummary(key) : ""}
    <div class="day-body">
      <div class="day-charts">${charts}</div>
      <div class="day-events">${rows.length ? `<ul class="triage-list tline">${rows.map(App.triageRow).join("")}</ul>` : '<p class="day-note">No incidents, changes or deployments.</p>'}</div>
    </div></section>`;
};

const drawCal = () => { const w = document.getElementById("cal-wrap"); if (w) w.innerHTML = App.calHtml(); };
const drawDay = App.drawDay = (scroll) => {
  const p = document.getElementById("day-panel");
  if (!p) return;
  p.innerHTML = App.cal.sel ? App.dayPanelHtml(App.cal.sel) : "";
  App.mountCharts(p);
  if (scroll && App.cal.sel) p.scrollIntoView({ behavior: "smooth", block: "start" });
};
App.on("dp-toggle", () => { App.cal.pop = !App.cal.pop; drawCal(); });
App.on("cal-prev", () => { App.cal.week -= 7 * DAY; drawCal(); });
App.on("cal-next", () => { App.cal.week += 7 * DAY; drawCal(); });
App.on("mon-prev", () => { const m = new Date(App.cal.month); App.cal.month = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() - 1, 1); drawCal(); });
App.on("mon-next", () => { const m = new Date(App.cal.month); App.cal.month = Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1); drawCal(); });
const pickDay = (key) => { App.cal.sel = key; App.cal.pop = false; App.cal.week = weekStartOf(App.ms(`${key}T12:00:00Z`)); drawCal(); drawDay(true); };
App.on("cal-day", (el) => { if (App.cal.sel === el.dataset.day) { App.cal.sel = null; App.cal.pop = false; drawCal(); drawDay(false); } else pickDay(el.dataset.day); });
App.on("day-close", () => { App.cal.sel = null; App.cal.pop = false; drawCal(); drawDay(false); });
App.on("day-size", () => { App.cal.big = !App.cal.big; drawDay(false); });
// Date search: dd/mm/yy or dd/mm/yyyy, Enter to go.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !e.target.matches("[data-cal-input]")) return;
  e.preventDefault();
  const m = e.target.value.trim().match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/);
  const msg = e.target.closest(".cal").querySelector(".cal-msg");
  if (!m) { msg.textContent = "Type a date as dd/mm/yy, for example 26/11/26."; return; }
  const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : new Date(App.nowMs()).getUTCFullYear();
  const ms = Date.UTC(y, +m[2] - 1, +m[1]);
  const now = App.nowMs();
  const first = now - (App.data.meta.history_days - 1) * DAY;
  if (isNaN(ms) || ms > now || ms + DAY <= first) { msg.textContent = `Data covers ${App.fmt.dmy(new Date(first).toISOString())} to ${App.fmt.dmy(new Date(now).toISOString())}.`; return; }
  pickDay(dayKey(ms));
});
document.addEventListener("click", (e) => { if (App.cal.pop && !e.target.closest(".cal")) { App.cal.pop = false; drawCal(); } });

App.on("ask-reco", (el) => {
  if (!App.chat) return;
  App.chat.open();
  App.chat.send(`Recommendation: ${el.dataset.title}. What is it, why is it recommended, and what happens if I approve it?`);
});

/* AI summary of one day, opened on demand: the date, then a timeline of what
   was raised (red) and what fixed it (green). A time marks the charts. */
App.daySummary = (key) => {
  const d = App.data;
  const t0 = App.ms(`${key}T00:00:00Z`);
  const t1 = t0 + 864e5;
  const inDay = (iso) => iso && App.ms(iso) >= t0 && App.ms(iso) < t1;
  const L = [];
  for (const i of d.incidents.filter((x) => inDay(x.started))) L.push(["raised", i.started, `${App.ref(i.id)} raised on ${App.esc(i.services.map(App.serviceName).join(", "))}, ${App.esc(i.severity)}. ${App.esc(i.cause)}`]);
  for (const i of d.incidents) for (const st of i.timeline || []) if ((st.kind === "action" || st.kind === "approve") && inDay(st.t)) L.push(["fixed", st.t, `${App.ref(i.id)} ${App.esc(st.text)}`]);
  for (const i of d.incidents.filter((x) => inDay(x.resolved))) L.push(["fixed", i.resolved, `${App.ref(i.id)} resolved after ${App.fmt.mins(i.mttr_min)}. ${App.esc(i.fix)}`]);
  for (const x of d.deployments.filter((y) => inDay(y.started))) L.push([x.verdict === "Regressed" ? "raised" : "neutral", x.started, `${App.ref(x.id)} ${App.esc(App.serviceName(x.service))} ${App.esc(x.from)} → ${App.esc(x.to)}, ${App.esc(x.verdict.toLowerCase())}`]);
  for (const c of d.changes.filter((y) => inDay(y.time) && !d.deployments.some((x) => x.change_id === y.id))) L.push(["neutral", c.time, `${App.ref(c.id)} ${App.esc(c.title)}, ${App.esc(c.outcome.toLowerCase())}`]);
  L.sort((a, b) => App.ms(a[1]) - App.ms(b[1]));
  const tel = d.telemetry;
  const st0 = App.ms(tel.start);
  const step = tel.step_min * 60e3;
  const i0 = Math.max(0, Math.ceil((t0 - st0) / step));
  const i1 = Math.min(tel.count - 1, Math.floor((t1 - st0) / step));
  const peaks = [];
  if (i1 - i0 > 8) {
    const peak = (a) => { let k = i0; for (let j = i0; j <= i1; j++) if (a[j] > a[k]) k = j; return [a[k], new Date(st0 + k * step).toISOString()]; };
    const [r, rt] = peak(tel.system.rps); const [e, et] = peak(tel.system.err); const [p, pt] = peak(tel.system.p95);
    peaks.push(["peak", rt, `Busiest: ${r.toFixed(0)} req/s`], ["peak", et, `Errors peaked: ${e.toFixed(2)}%`], ["peak", pt, `Latency peaked: p95 ${App.fmt.int(p)} ms`]);
    peaks.sort((a, b) => App.ms(a[1]) - App.ms(b[1]));
  }
  const still = d.incidents.filter((i) => App.ms(i.started) < t1 && (!i.resolved || App.ms(i.resolved) >= t1) && App.ms(i.started) >= t0 - 3 * 864e5);
  const raised = L.filter((x) => x[0] === "raised").length;
  const fixed = L.filter((x) => x[0] === "fixed").length;
  const row = ([k, t, h]) => `<li><button type="button" class="dai-row k-${k}${App.cal.at === t ? " sel" : ""}" data-action="day-at" data-t="${t}"><i></i><time>${App.fmt.time(t)}</time><span>${h}</span></button></li>`;
  return `<div class="day-ai">
    <div class="dai-head"><span class="dai-date"><b>${App.fmt.dmy(`${key}T12:00:00Z`)}</b> ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(t0).getUTCDay()]}</span>
      <span class="ds-n raised">${raised} raised</span><span class="ds-n fixed">${fixed} fixed</span>${still.length ? `<span class="ds-n raised">${still.length} still open</span>` : ""}<span class="dai-hint">Select a time to mark it on the charts</span></div>
    <ol class="dai-tl">${L.length ? L.map(row).join("") : '<li class="dai-empty">No incidents, fixes or changes on this day.</li>'}</ol>
    ${peaks.length ? `<ol class="dai-tl peaks">${peaks.map(row).join("")}</ol>` : ""}
  </div>`;
};

App.on("day-sum", () => { App.cal.sum = !App.cal.sum; if (!App.cal.sum) App.cal.at = null; App.drawDay(false); });
App.on("day-at", (el) => { App.cal.at = App.cal.at === el.dataset.t ? null : el.dataset.t; App.drawDay(false); });
