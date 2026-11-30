/* Changes and deployments. */

const TYPE_LABEL = { deploy: "Deploy", model: "Model", config: "Config", infra: "Infra" };

App.views.changes = {
  render() {
    const d = App.data;
    const ch = d.changes;
    const now = App.nowMs();
    const start = now - d.meta.history_days * 86400e3;
    const linked = ch.filter((c) => c.incident).length;
    const complete = ch.filter((c) => c.note.complete).length;
    const risks = ch.map((c) => c.risk).sort((a, b) => a - b);
    const medRisk = risks.length ? risks[Math.floor(risks.length / 2)] : 0;
    const types = Object.keys(TYPE_LABEL).map((t) => [t, ch.filter((c) => c.type === t).length]);

    const band = `<div class="band">
      ${App.stat({ label: "Changes, 30 days", value: ch.length, delta: types.map(([t, n]) => `<span>${TYPE_LABEL[t]} <b>${n}</b></span>`).join("") })}
      ${App.stat({ label: "Linked to an incident", value: linked, unit: `of ${ch.length}`, delta: `${App.fmt.pct(linked / Math.max(1, ch.length))} of changes caused one` })}
      ${App.stat({ label: "CHANGE.md complete", value: complete, unit: `of ${ch.length}`, delta: ch.filter((c) => !c.note.complete).map((c) => `${App.ref(c.id)} missing ${c.note.missing.join(", ")}`).join("") || "Every change has a note", info: App.tt({ title: "Change notes", text: "CI rejects a PR without a complete CHANGE.md. Incomplete notes in this data came through a bypassed gate." }) })}
      ${App.stat({ label: "Median risk score", value: medRisk.toFixed(2), delta: "size, type and rollout strategy", info: App.tt({ title: "Risk", text: "A prior from the change itself: lines touched, type (infra and model changes score higher) and whether it ships as a canary. It is 10% of the blame score." }) })}
    </div>`;

    const strip = App.chart("strip", {
      label: "Changes over 30 days by type", x0: start, x1: now, labelW: 70,
      lanes: Object.keys(TYPE_LABEL).map((t) => ({ id: t, label: TYPE_LABEL[t] })),
      points: ch.map((c) => ({
        lane: c.type, x: App.ms(c.time), kind: c.incident ? "danger" : !c.note.complete ? "ring warn" : "ok", r: c.incident ? 6 : 5, label: `${c.id} ${c.title}`,
        tip: App.tt({ head: App.fmt.full(c.time), title: `${c.id} ${c.title}`, rows: [{ key: null, label: "Service", value: App.serviceName(c.service) }, { key: null, label: "Outcome", value: c.outcome }, { key: null, label: "Risk", value: c.risk.toFixed(2) }].concat(c.incident ? [{ key: null, label: "Incident", value: c.incident }] : []), foot: "Click to open" }),
        onClick: () => App.openChange(c.id),
      })),
    });

    return `${App.pageHead("Changes", "Every deploy, model release, flag change and infrastructure change. Each one is recorded from its CHANGE.md front matter when it ships.")}
      ${band}
      ${App.panel({ title: "Change timeline", sub: "Last 30 days", body: `${strip}<div class="chart-foot">${App.legend([{ kind: "dot", tone: "danger", label: "Linked to an incident" }, { kind: "dot", tone: "ok", label: "Verified" }, { kind: "dot", ring: true, tone: "warn", label: "Note incomplete" }])}</div>` })}
      <div class="panel flush">
        <div class="panel-head"><div><h2 class="panel-title">All changes</h2><p class="panel-sub">Newest first</p></div>
        <div class="panel-actions">${App.seg("chg-filter", [["all", "All"], ["deploy", "Deploy"], ["model", "Model"], ["config", "Config"], ["infra", "Infra"]], "all", "sm")}<span id="chg-ctrl"></span></div></div>
        <div id="chg-table" class="pad-list"></div></div>`;
  },
  mount(root) {
    const d = App.data;
    const draw = (filter) => {
      const rows = d.changes.slice().reverse().filter((c) => filter === "all" || c.type === filter);
      App.pager(App.$("#chg-table", root), App.$("#chg-ctrl", root), { items: rows.sort((a, b) => App.ms(b.time) - App.ms(a.time)), timeOf: (c) => c.time, render: (c) => App.changeRow(c).replace('<span class="xr-main">', `<span class="xr-svc">${App.svcChip(c.service)}</span><span class="xr-main">`), noun: "changes" });
    };
    root.addEventListener("segchange", (e) => { if (e.target.dataset.seg === "chg-filter") draw(e.detail); });
    draw("all");
  },
};

App.noteHtml = (note) => {
  const fm = note.front_matter;
  const val = (v) => (Array.isArray(v) ? v.map((x) => `<span class="tag">${App.esc(x)}</span>`).join(" ") : typeof v === "object" && v ? `<ul>${Object.entries(v).map(([k, x]) => `<li><span class="muted">${App.esc(k)}</span> ${App.esc(x)}</li>`).join("")}</ul>` : App.esc(v));
  return `<dl class="md-front">${Object.entries(fm).map(([k, v]) => `<div class="md-row"><dt>${App.esc(k)}</dt><dd>${val(v)}</dd></div>`).join("")}
    ${note.missing.map((m) => `<div class="md-row missing"><dt>${App.esc(m)}</dt><dd>${App.chip("Missing")}</dd></div>`).join("")}</dl>`;
};

App.openChange = (id) => {
  const d = App.data;
  const c = App.change(id);
  if (!c) return;
  const inc = c.incident ? App.incident(c.incident) : null;
  const ranked = inc && inc.ranked ? inc.ranked.find((r) => r.id === c.id) : null;
  const dep = d.deployments.find((x) => x.change_id === c.id);
  const tabs = [
    { id: "summary", label: "Summary", span: 7, render: () => `
      <p class="ov-lead">${App.esc(c.note.front_matter.why || "")}</p>
      ${App.kv([
        ["Service", `<a class="link" href="#" data-action="open-service" data-id="${c.service}">${App.esc(App.serviceName(c.service))}</a>`],
        ["Type", App.esc(TYPE_LABEL[c.type])], ["From", c.from ? App.esc(c.from) : null], ["To", c.to ? App.esc(c.to) : null],
        ["Shipped", App.fmt.full(c.time)], ["Author", App.esc(c.author)], ["Source", App.esc(c.source)], ["Lines changed", App.fmt.int(c.lines)],
        ["Risk score", c.risk.toFixed(2)], ["Outcome", App.chip(c.outcome)], ["Incident", inc ? `${App.ref(inc.id)} ${App.esc(inc.title)}` : "None"],
        ["Deployment", dep ? App.ref(dep.id) : null],
      ])}
      ${c.rollback ? `<div class="ov-action"><span>Rollback</span>${App.cmd(c.rollback)}</div>` : ""}` },
    { id: "note", label: "CHANGE.md", span: 5, render: () => `
      <p class="muted small" style="margin-bottom:12px">Agents read only the front matter below (about ${App.fmt.int(Math.round(JSON.stringify(c.note.front_matter).length / 4))} tokens). The body and the diff stay in Git and are fetched only when someone asks, for example <span class="mono">/changes explain ${c.id}</span>.</p>
      ${App.noteHtml(c.note)}
      <div class="section"><details class="disclosure"><summary>Full file as committed<span class="muted">${App.fmt.int(Math.round(c.note.markdown.length / 4))} tokens</span></summary>${App.codeBlock(c.note.markdown)}</details></div>` },
  ];
  if (ranked) tabs.push({ id: "blame", label: "Blame score", span: 12, render: () => App.suspectsHtml({ ...inc, ranked: [ranked] }) });
  App.drawer.open({
    recordKey: `change:${c.id}`,
    reopen: () => App.openChange(c.id),
    when: { label: "Shipped", t: c.time },
    meta: `${App.chip(c.outcome)}<span>${App.esc(TYPE_LABEL[c.type])}</span>${App.svcChip(c.service)}`,
    title: `${c.id} ${App.esc(c.title)}`, label: `${c.id} ${c.title}`, tabs,
  });
};

/* ------------------------------------------------------------ deployments */
App.views.deployments = {
  render() {
    const d = App.data;
    const dora = d.dora;
    const now = App.nowMs();
    const start = now - d.meta.history_days * 86400e3;
    const svcIds = [...new Set(d.deployments.map((x) => x.service))];
    const band = `<div class="band">
      ${App.stat({ label: "Deployment frequency", value: App.fmt.num(dora.deploys_per_day, 1), unit: "per day", delta: `${dora.deploys} deployments in 30 days`, info: App.tt({ title: "Deployment frequency (DORA)", text: "How often a change reaches production. Model alias switches count as deployments." }) })}
      ${App.stat({ label: "Lead time for changes", value: App.fmt.num(dora.lead_time_h, 1), unit: "h", delta: "median, merge to production", info: App.tt({ title: "Lead time (DORA)", text: "Median time from merge to running in production." }) })}
      ${App.stat({ label: "Change failure rate", value: App.fmt.num(dora.change_failure_rate * 100, 1), unit: "%", delta: `<b>${dora.failed_deploys}</b> of ${dora.deploys} regressed`, info: App.tt({ title: "Change failure rate (DORA)", text: "Share of deployments that caused an incident and needed a rollback or a fix forward." }) })}
      ${App.stat({ label: "Failed deployment recovery", value: App.fmt.num(dora.time_to_restore_min, 1), unit: "min", delta: "median, for regressed deployments", info: App.tt({ title: "Time to restore (DORA)", text: "Median time from a failed deployment's incident opening to resolution." }) })}
    </div>`;
    const strip = App.chart("strip", {
      label: "Deployments over 30 days by service", x0: start, x1: now, labelW: 120,
      lanes: svcIds.map((s) => ({ id: s, label: App.serviceName(s) })),
      points: d.deployments.map((x) => ({
        lane: x.service, x: App.ms(x.started), kind: x.verdict === "Regressed" ? "danger" : "ok", r: x.verdict === "Regressed" ? 6 : 5, label: `${x.id} ${x.from} to ${x.to}`,
        tip: App.tt({ head: App.fmt.full(x.started), title: `${x.id} ${App.serviceName(x.service)}`, rows: [{ key: null, label: "Version", value: `${x.from} to ${x.to}` }, { key: null, label: "Strategy", value: x.strategy }, { key: null, label: "Verdict", value: x.verdict }, { key: null, label: "Action", value: x.action }], foot: "Click to open" }),
        onClick: () => App.openDeployment(x.id),
      })),
    });
    return `${App.pageHead("Deployments", "Services ship as a 20% canary, the static frontend as a rolling update. Each deployment is watched for 15 minutes against the limits in its CHANGE.md.")}
      ${band}
      ${App.panel({ title: "Deployment timeline", sub: "Last 30 days", body: `${strip}<div class="chart-foot">${App.legend([{ kind: "dot", tone: "danger", label: "Regressed" }, { kind: "dot", tone: "ok", label: "Verified and promoted" }])}</div>` })}
      <section class="panel"><div class="panel-head"><div><h2 class="panel-title">Deployments</h2><p class="panel-sub">Newest first, five at a time. Select one to see what changed, below it.</p></div><div class="panel-actions" id="dep-ctrl"></div></div><div id="dep-list"></div></section>`;
  },
  mount(root) {
    const items = App.data.deployments.slice().sort((a, b) => App.ms(b.started) - App.ms(a.started));
    App.pager(App.$("#dep-list", root), App.$("#dep-ctrl", root), { items, timeOf: (x) => x.started, render: (x) => App.deployRow(x).replace('<span class="xr-main">', `<span class="xr-svc">${App.svcChip(x.service)}</span><span class="xr-main">`), noun: "deployments" });
  },
};

App.openDeployment = (id) => {
  const x = App.deployment(id);
  if (!x) return;
  const mins = x.watch.canary_err.map((_, i) => i + 1);
  const watch = () => `<p class="muted small" style="margin-bottom:8px">Both run side by side for ${x.watch_min} minutes; the verdict compares them, so swings that hit both do not fail a deployment.</p>
    <div class="sc-grid two"><div class="sc-cell"><div class="chart-caption"><span><b>Error rate</b>, canary and stable</span></div>
    ${App.chart("line", { label: "Error rate, canary versus stable", height: 120, x: mins, xType: "num", xFmt: (v) => `${v} min`, xTipFmt: (v) => `Minute ${v} of ${x.watch_min}`, group: `dep-${id}`, padL: 48, series: [{ name: "Canary errors", tone: "danger", values: x.watch.canary_err, fmt: (v) => App.fmt.value(v, "%") }, { name: "Stable errors", values: x.watch.stable_err, tone: "s2", fmt: (v) => App.fmt.value(v, "%") }], yFmt: (v) => `${v}%`, endLabels: true })}</div>
    <div class="sc-cell"><div class="chart-caption"><span><b>p95 latency</b>, canary and stable</span></div>
    ${App.chart("line", { label: "p95 latency, canary versus stable", height: 120, x: mins, xType: "num", xFmt: (v) => `${v} min`, xTipFmt: (v) => `Minute ${v} of ${x.watch_min}`, group: `dep-${id}`, padL: 48, series: [{ name: "Canary p95", tone: "warn", values: x.watch.canary_p95, fmt: (v) => `${App.fmt.int(v)} ms` }, { name: "Stable p95", values: x.watch.stable_p95, tone: "s2", fmt: (v) => `${App.fmt.int(v)} ms` }], yFmt: (v) => `${v}`, endLabels: true })}</div></div>
    <div class="chart-foot">${App.legend([{ kind: "line", tone: "danger", label: "Canary errors" }, { kind: "line", tone: "warn", label: "Canary latency" }, { kind: "line", tone: "s2", label: "Stable" }])}</div>`;
  const checks = () => App.table({ compact: true, columns: [{ label: "Check" }, { label: "Limit" }, { label: "Observed" }, { label: "Result" }],
    rows: x.checks.map((c) => ({ cells: [App.esc(c.name), App.esc(c.limit), `<span class="num">${App.esc(c.observed)}</span>`, App.chip(c.status)] })) });
  App.drawer.open({
    recordKey: `deployment:${x.id}`,
    reopen: () => App.openDeployment(x.id),
    when: { label: "Started", t: x.started },
    meta: `${App.chip(x.verdict)}<span>${App.esc(x.strategy)}</span>${App.svcChip(x.service)}`,
    title: `${x.id} ${App.esc(App.serviceName(x.service))} ${App.esc(x.from)} to ${App.esc(x.to)}`,
    tabs: [
      { id: "summary", label: "Summary", span: 5, render: () => `<p class="ov-lead">${App.esc(x.title)}</p>${App.kv([
        ["Change", `${App.ref(x.change_id)} ${App.esc((App.change(x.change_id) || {}).title || "")}`], ["Started", App.fmt.full(x.started)], ["Duration", App.fmt.mins(x.duration_min)],
        ["Lead time", `${App.fmt.num(x.lead_time_h, 1)} h from merge`], ["Pipeline", App.esc(x.pipeline)], ["Author", App.esc(x.author)], ["Approver", App.esc(x.approver)],
        ["Verdict", App.chip(x.verdict)], ["Action", App.esc(x.action)], ["Incident", x.incident ? App.ref(x.incident) : "None"],
      ])}` },
      { id: "checks", label: `Checks, ${x.checks.filter((c) => c.status !== "ok").length} failed`, span: 7, render: checks },
      { id: "watch", label: "Deployment watch, canary against stable", span: 12, render: watch },
    ],
  });
};
