/* Models: quality, drift, releases and the thresholds the ML Agent enforces. */

const CHECK_LABEL = { ok: "OK", warning: "Warning", breach: "Breach" };
const checkChip = (c) => `<span ${App.tipText(c.status === "warning" ? "Outside the limit by less than 10%" : c.status === "breach" ? "Outside the limit by 10% or more" : "Within the limit")}>${App.chip(c.status, CHECK_LABEL[c.status])}</span>`;

App.views.models = {
  tab: "quality",
  render() {
    const d = App.data;
    const m = d.models;
    const chk = Object.fromEntries(m.checks.map((c) => [c.id, c]));
    const stat = (id, label, info) => {
      const c = chk[id];
      return App.stat({ label, value: App.obsText(c), delta: `${checkChip(c)}<span>limit ${App.esc(App.ruleText(c))}, ${App.esc(c.scope)}</span>`, info });
    };
    const band = `<div class="band">
      ${stat("live_recall", "Live recall", App.tt({ title: "Live macro recall", text: "Share of each class the model finds, averaged over classes. Measured on production images once human labels arrive (2,400 labeled in the last 24 h)." }))}
      ${stat("ece", "Calibration error", App.tt({ title: "Expected calibration error", text: "How far confidence is from accuracy. 0.05 means a 90% confident answer is right about 85% of the time." }))}
      ${stat("psi_max", "Input drift, max PSI", App.tt({ title: "Population stability index", text: "Compares today's image statistics with the training data, per feature. Above 0.2 means the inputs changed materially." }))}
      ${stat("embedding_auc", "Embedding drift", App.tt({ title: "Domain classifier AUC", text: "How well a classifier separates today's image embeddings from training embeddings. 0.5 means indistinguishable." }))}
    </div>`;
    const st = m.stages || {};
    const dagNode = (sid) => {
      const x = st[sid] || { name: sid, model: "-", version: "-", p95_ms: 0, slo_ms: 50, status: "Healthy" };
      const bad = x.status === "Breach" || x.p95_ms > x.slo_ms;
      return `<div class="dag-node${bad ? " breach" : ""}"><div class="dag-node-top"><b>${App.esc(x.name)}</b>${App.chip(bad ? "Breach" : "Healthy")}</div><div class="small muted">${App.esc(x.model)} · v${App.esc(x.version)}</div><div class="small num">p95 <b>${Number(x.p95_ms || 0).toFixed(1)} ms</b> / SLO ${x.slo_ms} ms</div></div>`;
    };
    const dagPanel = App.panel({
      title: `Live Parallel + Chained Video Tracking DAG (${m.pipeline_id || "video-tracking-dag-v2"})`,
      sub: "Branch A (YOLO Detector -> ByteTrack Tracker) runs in parallel with Branch B (Re-ID Embedder) on :8003, joining at Track Fusion.",
      body: `<div class="dag-flow">
        <div class="dag-node"><b>Video Frame In</b><span class="small muted">POST :8003/v1/infer</span></div>
        <div class="dag-branches">
          <div class="dag-branch"><span class="dag-branch-lbl">Branch A · Chained Detection & Tracking</span>${dagNode("yolo-detector")}<span class="dag-arrow">→</span>${dagNode("bytetrack-tracker")}</div>
          <div class="dag-branch"><span class="dag-branch-lbl">Branch B · Parallel Appearance Re-ID</span>${dagNode("reid-embedder")}</div>
        </div>
        <div>${dagNode("track-fusion")}</div>
      </div>`,
    });
    return `${App.pageHead("Models", `Live multi-model video tracking pipeline on :8003. Champion ${m.champion} serves production; challenger ${m.challenger} passed the release gate.`, `<button class="btn primary" data-action="promote">Promote ${m.challenger}</button><button class="btn" data-action="model-restore">Restore 2.1</button><button class="btn" data-action="export-pdf" data-svc="mlops-inference">View PDF</button>`)}
      <p class="model-when">${App.icon("calendar")}Checked <b>${App.fmt.dmy(d.meta.now)}</b> ${App.fmt.time(d.meta.now)} UTC · live port <b>:8003</b> · mean confidence <b>${Number(m.mean_confidence || 0).toFixed(3)}</b> · ID switches <b>${m.id_switches_per_min}/min</b></p>
      ${band}
      ${dagPanel}
      ${App.modelHistory()}
      ${App.pageTabs("models", [["quality", "Quality"], ["drift", "Drift"], ["releases", "Releases"], ["thresholds", "Thresholds"]], this.tab)}
      <div id="models-tab" class="zoomable"></div>`;
  },
  mount(root) {
    const show = (t) => { this.tab = t; App.fill(App.$("#models-tab", root), App.modelTabs[t]()); };
    App.bindTabs(root, "models", show);
    show(this.tab);
  },
};

App.on("promote", () => {
  const m = App.data.models;
  const v = m.versions.find((x) => x.version === m.challenger) || m.versions[m.versions.length - 1];
  App.modal.open({
    meta: "Live model promotion (:8003)",
    title: `Promote model ${m.challenger} to champion`,
    body: `<p class="lead">Executes <code>POST http://127.0.0.1:8003/admin/model</code> live and logs a Change + Deployment record in SQLite.</p>
      <div class="section">${App.table({ compact: true, columns: [{ label: "Release check" }, { label: "Limit" }, { label: "Observed", num: true }, { label: "Result" }], rows: v.gate_checks.map((g) => ({ ...g, unit: (m.thresholds.find((t) => t.id === g.id) || {}).unit || g.unit || "" })).map((c) => ({ cells: [App.esc(c.metric), App.esc(App.ruleText(c)), App.esc(App.obsText(c)), checkChip(c)] })) })}</div>
      <div class="section"><h3 class="section-title">Live endpoint call</h3>${App.cmd(`POST http://127.0.0.1:8003/admin/model {"action": "promote", "version": "${m.challenger}"}`)}</div>
      <div class="live-action-btns"><button type="button" class="btn primary" id="mdl-confirm-promote">Confirm & Promote ${App.esc(m.challenger)}</button></div>`,
    onMount(b) {
      const btn = App.$("#mdl-confirm-promote", b);
      if (btn) btn.addEventListener("click", async () => { btn.disabled = true; try { await App.live.modelAction("promote", m.challenger); App.modal.close(); } catch (e) { App.toast(e.message); btn.disabled = false; } });
    },
  });
});
App.on("model-restore", async () => { try { await App.live.modelAction("rollback", "2.1"); } catch (e) { App.toast(e.message); } });

App.modelTabs = {
  quality() {
    const m = App.data.models;
    const champ = m.versions.find((v) => v.version === m.champion);
    const rows = m.classes.map((c, i) => ({ label: App.cap(c), a: champ.golden.per_class[i].recall, b: m.live.per_class[i].recall, note: `Support: ${m.live.per_class[i].support} labeled images today` }));
    const dumb = App.chart("dumbbell", { rowH: 20, label: "Recall by class, golden set versus live", rows, domain: [0.7, 1], threshold: 0.85, aName: `Golden set (${m.champion})`, bName: "Live, last 24 h", fmt: (v) => v.toFixed(2), labelW: 130 });

    const hist = m.confidence_hist;
    const histChart = App.chart("hist", { label: "Confidence distribution", height: 110, series: [{ name: "Training reference", tone: "s2", values: hist.reference }, { name: "Live, last 24 h", tone: "s1", values: hist.current }] });

    const h = m.hourly;
    const xs = (h.ts && h.ts.length) ? h.ts.map(App.ms) : h.recall.map((_, i) => App.ms(h.start) + i * h.step_min * 60e3);
    const bands = App.incidentBands(xs[0], xs[xs.length - 1], (i) => i.services.includes("mlops-inference"));
    const common = { x: xs, bands, group: "mq", height: 74, padL: 42, yTicks: 2 };
    const hourly = `<div class="chart-stack">
      <div class="chart-caption"><span><b>Live recall</b>, labeled production images</span><span>Limit 0.88</span></div>
      ${App.chart("line", { ...common, label: "Live recall, hourly", series: [{ name: "Recall", values: h.recall, fmt: (v) => v.toFixed(3) }], thresholds: [{ y: 0.88 }], yMin: 0.75, yMax: 1, yFmt: (v) => v.toFixed(2) })}
      <div class="chart-caption"><span><b>Unknown</b> and <b>low-confidence</b> results, share of requests</span></div>
      ${App.chart("line", { ...common, label: "Unknown and low-confidence share, hourly", series: [{ name: "Unknown", values: h.unknown_rate, fmt: (v) => `${v.toFixed(1)}%` }, { name: "Low confidence", values: h.low_conf_share, tone: "s3", fmt: (v) => `${v.toFixed(1)}%` }], yFmt: (v) => `${v}%` })}
    </div><div class="chart-foot">${App.legend([{ kind: "line", tone: "s1", label: "Unknown" }, { kind: "line", tone: "s3", label: "Low confidence" }, { kind: "band", label: "Incident on inference" }, { kind: "threshold", label: "Limit" }])}</div>`;

    const cm = m.live.confusion;
    const names = m.classes.map((c) => App.shortClass[c] || c);
    const heat = App.chart("heat", {
      label: "Confusion matrix, live", maxCell: 16, rows: names, cols: names, values: cm, labelW: 64,
      tip: (i, j) => App.tt({ head: i === j ? "Correct" : "Mistake", title: i === j ? App.cap(m.classes[i]) : `${App.cap(m.classes[i])} predicted as ${m.classes[j]}`, rows: [{ key: null, label: "Images", value: cm[i][j] }, { key: null, label: "Share of true class", value: App.fmt.pct(cm[i][j] / cm[i].reduce((a, b) => a + b, 0)) }] }),
    });
    const worst = m.live.per_class.map((p, i) => ({ ...p, i })).sort((a, b) => a.recall - b.recall).slice(0, 3);
    return `<div class="grid">
        <div class="c-4">${App.panel({ title: "Recall by class", sub: `Golden set for ${m.champion} against live production. Below 0.85 is a release blocker.`, body: `${dumb}<div class="chart-foot">${App.legend([{ kind: "dot", ring: true, label: `Golden set (${m.champion})` }, { kind: "dot", label: "Live, last 24 h" }, { kind: "dot", tone: "danger", label: "Below the limit" }, { kind: "threshold", label: "Per-class limit 0.85" }])}</div>` })}</div>
        <div class="c-4">${App.panel({ title: "Confidence", sub: "Share of predictions by confidence", body: `${histChart}<div class="chart-foot">${App.legend([{ kind: "bar", tone: "s2", label: "Training reference" }, { kind: "bar", tone: "s1", label: "Live, last 24 h" }])}</div><p class="panel-foot">Live confidence barely moved while recall fell, so confidence alone would not have caught this drift. Labels and drift scores did.</p>` })}</div>
        <div class="c-4">${App.panel({ title: "Confusion matrix", sub: `Live, ${App.fmt.dmy(new Date(App.ms(App.data.meta.now) - 864e5).toISOString())} → ${App.fmt.dmy(App.data.meta.now)}. Rows are the true class, columns the prediction.`, body: heat })}</div>
      </div>
      <div class="grid"><div class="c-8">${App.panel({ title: "Production quality", sub: `Hourly, ${App.fmt.dmy(h.start)} ${App.fmt.time(h.start)} → ${App.fmt.dmy(App.data.meta.now)} ${App.fmt.time(App.data.meta.now)} UTC`, body: hourly })}</div>
        <div class="c-4">${App.panel({ title: "Weakest classes", sub: "Live recall", body: `<div class="rank">${worst.map((p) => `<div class="rank-row"><span>${App.esc(App.cap(p.class))}</span>${App.meter({ label: "", value: p.recall, max: 1, mark: 0.85, valueText: p.recall.toFixed(3), markLabel: "Per-class limit 0.85" })}</div>`).join("")}</div>
          <p class="panel-foot">Dark, soft images from the new camera hurt classes that depend on fine texture.</p>` })}</div>
      </div>`;
  },

  drift() {
    const m = App.data.models;
    const dd = m.drift.daily;
    const xs = dd.dates.map((x) => App.ms(`${x}T12:00:00Z`));
    const common = { x: xs, group: "drift", height: 80, padL: 42, yTicks: 2, xTipFmt: (v) => App.fmt.full(new Date(v).toISOString()).replace(", 12:00 UTC", "") };
    const bands = App.incidentBands(xs[0] - 12 * 3600e3, xs[xs.length - 1] + 12 * 3600e3, (i) => i.cause_type === "Data drift");
    const table = App.table({ compact: true, columns: [{ label: "Feature" }, { label: "Training mean", num: true }, { label: "Last 24 h", num: true }, { label: "PSI", num: true }, { label: "KS", num: true }, { label: "Result" }],
      rows: m.drift.features.map((f) => ({ cells: [`<span class="strong">${App.esc(f.name)}</span><span class="sub">${App.esc(f.unit)}</span>`, App.fmt.num(f.ref_mean, 2), App.fmt.num(f.cur_mean, 2), f.psi.toFixed(3), f.ks.toFixed(3), App.chip(f.status, CHECK_LABEL[f.status])] })) });
    return `<div class="grid">
        <div class="c-7">${App.panel({ cls: "flush", title: "Input features", sub: "Last 24 hours against the training reference", body: table })}</div>
        <div class="c-5">${App.panel({ title: "How drift is measured", body: `<dl class="kv">
          <dt>PSI</dt><dd>Population stability index on binned image statistics. Under 0.1 stable, 0.1 to 0.2 watch, over 0.2 changed.</dd>
          <dt>KS</dt><dd>Largest gap between the two cumulative distributions. A second opinion that does not depend on bins.</dd>
          <dt>Embedding AUC</dt><dd>A small classifier tries to tell today's embeddings from training ones. 0.5 means it cannot.</dd>
          <dt>Reference</dt><dd>Fixed training snapshot, not a rolling window, so slow drift cannot hide by becoming the baseline.</dd></dl>` })}</div>
      </div>
      <div class="grid"><div class="c-12">${App.panel({ title: "Drift, daily", sub: `${App.fmt.dmy(`${dd.dates[0]}T12:00:00Z`)} → ${App.fmt.dmy(`${dd.dates[dd.dates.length - 1]}T12:00:00Z`)}. 17/11 was a partner app; from 28/11 the new camera at Line 3.`, body: `<div class="chart-stack">
        <div class="chart-caption"><span><b>PSI</b> by feature</span><span>Limit 0.20</span></div>
        ${App.chart("line", { ...common, bands, label: "PSI by feature, daily", series: [{ name: "Brightness", values: dd.psi_brightness, fmt: (v) => v.toFixed(3) }, { name: "Sharpness", values: dd.psi_sharpness, tone: "s3", fmt: (v) => v.toFixed(3) }], thresholds: [{ y: 0.2 }], yFmt: (v) => v.toFixed(1) })}
        <div class="chart-caption"><span><b>Embedding drift</b> AUC</span><span>Limit 0.55</span></div>
        ${App.chart("line", { ...common, bands, label: "Embedding drift AUC, daily", series: [{ name: "Embedding AUC", values: dd.embedding_auc, fmt: (v) => v.toFixed(3) }], thresholds: [{ y: 0.55 }], yMin: 0.45, yMax: 0.75, yFmt: (v) => v.toFixed(2) })}
      </div><div class="chart-foot">${App.legend([{ kind: "line", tone: "s1", label: "Brightness, or AUC" }, { kind: "line", tone: "s3", label: "Sharpness" }, { kind: "band", tone: "warn", label: "Drift incident" }, { kind: "threshold", label: "Limit" }])}</div>` })}</div></div>`;
  },

  releases() {
    const m = App.data.models;
    const rows = m.versions.slice().reverse().map((v) => ({ cells: [
      `<span class="strong">${App.esc(v.version)}</span><span class="sub">${App.esc(v.note)}</span>`,
      App.chip(v.stage === "Champion" ? "Champion" : v.stage === "Challenger" ? "Challenger" : v.stage.includes("rolled") ? "Rolled back" : "Archived", v.stage),
      `<span class="nowrap">${App.fmt.dateTime(v.registered)}</span>`,
      v.golden.macro.recall.toFixed(3), v.golden.ece.toFixed(3), `${v.latency_p95_ms} ms`,
      App.chip(v.gate, App.cap(v.gate)),
      `<span class="muted small">${App.esc(v.history)}</span>`,
    ] }));
    const champLive = m.live.per_class;
    const ch = m.challenger_new_camera.per_class;
    const dumb = App.chart("dumbbell", { rowH: 20, label: "New-camera recall, champion live versus challenger", rows: m.classes.map((c, i) => ({ label: App.cap(c), a: champLive[i].recall, b: ch[i].recall })), domain: [0.7, 1], threshold: 0.85, aName: `${m.champion} live`, bName: `${m.challenger} on new-camera set`, fmt: (v) => v.toFixed(2), labelW: 130 });
    return `${App.panel({ cls: "flush", title: "Versions", sub: "Every version goes through the golden-set gate before its alias can move", body: App.table({ columns: [{ label: "Version" }, { label: "Stage" }, { label: "Registered", time: true }, { label: "Recall", num: true }, { label: "ECE", num: true }, { label: "p95", num: true }, { label: "Gate" }, { label: "History" }], rows }) })}
      <div class="grid">
        <div class="c-7">${App.panel({ title: `Would ${m.challenger} fix it?`, sub: `Per-class recall: ${m.champion} in production today against ${m.challenger} on held-out new-camera images`, body: `${dumb}<div class="chart-foot">${App.legend([{ kind: "dot", ring: true, label: `${m.champion} live` }, { kind: "dot", label: `${m.challenger}, new-camera set` }])}</div>` })}</div>
        <div class="c-5">${App.panel({ title: "Why 2.0 was rolled back", body: `<p class="prose">2.0 was promoted with <span class="mono">--skip-gate</span> during a hotfix window. Its export swapped RGB and BGR channels, so golden-set recall was 0.702. Confidence collapsed within a minute of the alias switch (${App.ref("INC-2041")}) and the alias went back to 1.1.</p>
          <p class="prose">2.1 fixed the export and added a channel-order unit test (${App.ref("M-02")}). Bypassing the gate now requires a second approver.</p>` })}</div>
      </div>`;
  },

  thresholds() {
    const m = App.data.models;
    const rows = m.checks.map((c) => ({ cls: c.status === "breach" ? "row-attention tone-danger" : c.status === "warning" ? "row-attention" : "", cells: [
      `<span class="strong">${App.esc(c.metric)}</span><span class="sub mono">${App.esc(c.id)}</span>`,
      App.esc(App.cap(c.scope)), `<span class="nowrap">${App.esc(App.ruleText(c))}</span>`, `<span class="num strong">${App.esc(App.obsText(c))}</span>`, checkChip(c),
      `${App.esc(c.cause)}<span class="sub">Action: ${App.esc(c.action)}</span>`,
    ] }));
    const yaml = App.data.docs.find((x) => x.name === "thresholds.yaml");
    return `<div class="callout section-gap">Expected values live in <span class="mono">thresholds.yaml</span> next to the model code. CI attaches them to every version in the registry. The ML Agent checks live values against them every 5 minutes and, for anything outside a limit, proposes the action written next to it.</div>
      ${App.panel({ cls: "flush", title: "Checks for the champion", sub: `Model ${m.champion}, evaluated ${App.fmt.dateTime(App.data.meta.now)} UTC`, body: App.table({ columns: [{ label: "Metric" }, { label: "Scope" }, { label: "Limit" }, { label: "Observed", num: true }, { label: "Result" }, { label: "Likely cause and action" }], rows }) })}
      ${yaml ? `<div class="grid"><div class="c-12">${App.panel({ title: "thresholds.yaml", sub: "As committed in Git. Production reads the registry tags, not this file.", body: App.codeBlock(yaml.content) })}</div></div>` : ""}`;
  },
};

/* Model history: every version, alias switch and model incident on one
   timeline, then the versions with their dates. For tracing an issue back. */
App.modelHistory = () => {
  const d = App.data;
  const m = d.models;
  const now = App.nowMs();
  const x0 = App.ms(m.versions[0].registered) - 2 * 864e5;
  const modelChanges = d.changes.filter((c) => c.type === "model");
  const modelDeps = d.deployments.filter((x) => x.type === "model" || /model/.test(`${x.from} ${x.to}`));
  const incs = d.incidents.filter((i) => i.services.includes("mlops-inference") && App.ms(i.started) >= x0);
  const strip = App.chart("strip", {
    label: "Model history", x0, x1: now, labelW: 110, laneH: 26,
    lanes: [{ id: "reg", label: "Registered" }, { id: "alias", label: "Champion switch" }, { id: "inc", label: "Incidents" }],
    bands: m.versions.filter((v) => /Champion/.test(v.stage)).map((v) => ({ x0: App.ms((modelChanges.find((c) => c.to === `model ${v.version}`) || {}).time || v.registered), x1: now, tone: "ok" })).slice(0, 1),
    points: [
      ...m.versions.map((v) => ({ lane: "reg", x: App.ms(v.registered), kind: v.gate === "passed" ? "ok" : "danger", r: 7, label: `Model ${v.version}`, tip: App.tt({ head: `${App.fmt.dmy(v.registered)} ${App.fmt.time(v.registered)} UTC`, title: `Model ${v.version} registered`, rows: [{ key: null, label: "Gate", value: v.gate }, { key: null, label: "Golden recall", value: v.golden.macro.recall.toFixed(3) }, { key: null, label: "Stage", value: v.stage }], text: v.note }) })),
      ...modelChanges.map((c) => ({ lane: "alias", x: App.ms(c.time), kind: c.outcome === "Verified" ? "ok" : "danger", r: 7, label: c.id, tip: App.tt({ head: `${App.fmt.dmy(c.time)} ${App.fmt.time(c.time)} UTC`, title: `${c.id} ${c.from} → ${c.to}`, rows: [{ key: null, label: "By", value: c.author }, { key: null, label: "Outcome", value: c.outcome }], foot: "Click to open" }), onClick: () => App.openChange(c.id) })),
      ...incs.map((i) => ({ lane: "inc", x: App.ms(i.started), kind: i.status === "Resolved" ? "warn" : "danger", r: 6, label: i.id, tip: App.tt({ head: `${App.fmt.dmy(i.started)} ${App.fmt.time(i.started)} UTC`, title: `${i.id} ${i.title}`, rows: [{ key: null, label: "Cause", value: i.cause_type }, { key: null, label: "Status", value: i.status }], foot: "Click to open" }), onClick: () => App.openIncident(i.id) })),
    ],
  });
  const rows = m.versions.slice().reverse().map((v) => {
    const sw = modelChanges.find((c) => c.to === `model ${v.version}`);
    return `<tr><td class="when">${App.dateBig(v.registered)}</td><td><b>Model ${App.esc(v.version)}</b><div class="sub">${App.esc(v.note)}</div></td><td>${App.chip(v.stage.startsWith("Champion") ? "Champion" : v.stage.startsWith("Challenger") ? "Pending" : v.stage.includes("rolled") ? "Rolled back" : "Archived", v.stage)}</td><td>${App.chip(v.gate === "passed" ? "Passed" : "Bypassed", v.gate === "passed" ? "Passed" : "Bypassed")}</td><td class="num">${v.golden.macro.recall.toFixed(3)}</td><td class="num">${v.latency_p95_ms} ms</td><td>${sw ? `${App.dateBig(sw.time)} ${App.ref(sw.id)}<div class="sub">${App.esc(v.history)}</div>` : App.esc(v.history)}</td></tr>`;
  }).join("");
  return `<section class="panel model-hist zoomable"><div class="panel-head"><div><h2 class="panel-title">Model history</h2><p class="panel-sub">${App.fmt.dmy(new Date(x0).toISOString())} → ${App.fmt.dmy(d.meta.now)}: versions, champion switches and incidents on the inference service</p></div></div>
    ${strip}<div class="chart-foot">${App.legend([{ kind: "dot", tone: "ok", label: "Gate passed or switch verified" }, { kind: "dot", tone: "danger", label: "Gate bypassed, rolled back or open" }, { kind: "dot", tone: "warn", label: "Incident, resolved" }])}</div>
    <div class="table-wrap"><table class="t compact"><thead><tr><th>Registered</th><th>Version</th><th>Stage</th><th>Gate</th><th class="num">Golden recall</th><th class="num">p95</th><th>Became champion</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
};
