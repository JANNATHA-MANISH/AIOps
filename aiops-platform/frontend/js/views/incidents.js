/* Incidents: list, problem records, start-hour pattern, and the incident drawer
   with evidence, scored suspects, similar incidents and the agent trace. */

const incStar = (fill) => `<svg viewBox="0 0 18 10"><path d="M9,0.5Q9,5 13.5,5Q9,5 9,9.5Q9,5 4.5,5Q9,5 9,0.5Z" fill="${fill}" stroke="#fff" stroke-width="0.5"/></svg>`;
App.incidentTimeline = (days) => {
  const d = App.data;
  const inc = d.incidents;
  // Incident timeline: one lane per service, a bar from raised to fixed, and the same stars as the charts:
  // violet when the AI detected it, green when its fix was verified.
  const now = App.nowMs();
  const t0 = now - days * 864e5;
  const lanes = d.services.map((x) => ({ id: x.id, label: x.name }));
  const spans = [];
  const points = [];
  for (const i of inc) {
    const lane = i.services.find((x) => lanes.some((l) => l.id === x)) || (lanes[0] && lanes[0].id);
    const det = App.ms(i.detected || i.started);
    const res = i.resolved ? App.ms(i.resolved) : null;
    if (!lane || det < t0) continue;
    spans.push({ lane, x0: det, x1: res || now, tone: res ? "ok" : "danger" });
    points.push({
      lane, x: det, star: "detected", pairX: res, label: `${i.id} AI detected`,
      tip: App.tt({ head: App.fmt.full(i.detected || i.started), title: `${i.id} ${i.title}`, rows: [{ key: null, label: "Event", value: "AI detected the incident" }, { key: null, label: "Severity", value: i.severity }, { key: null, label: "Status", value: i.status }], foot: "Click to open" }),
      onClick: () => App.openIncident(i.id),
    });
    if (res) {
      points.push({
        lane, x: res, star: "resolved", pairX: det, label: `${i.id} AI fix verified`,
        tip: App.tt({ head: App.fmt.full(i.resolved), title: `${i.id} ${i.title}`, rows: [{ key: null, label: "Event", value: "AI fix verified, incident resolved" }, { key: null, label: "Restored in", value: i.mttr_min != null ? App.fmt.mins(i.mttr_min) : "–" }, { key: null, label: "Handled by", value: i.handled_by }], foot: "Click to open" }),
        onClick: () => App.openIncident(i.id),
      });
    }
  }
  const strip = App.chart("strip", { label: `Incidents over ${days === 1 ? "24 hours" : `${days} days`} by service`, x0: t0, x1: now, labelW: 120, laneH: 40, lanes, spans, points });
  return strip;
};

App.views.incidents = {
  render() {
    const d = App.data;
    const inc = d.incidents;
    const bySev = ["SEV1", "SEV2", "SEV3", "SEV4"].map((s) => [s, inc.filter((i) => i.severity === s).length]);
    const changeCaused = inc.filter((i) => i.change_id).length;
    const agents = inc.filter((i) => i.handled_by === "Agents").length;
    const recurring = inc.filter((i) => i.cause_type === "Recurring").length;

    const band = `<div class="band">
      ${App.stat({ label: "Incidents, 30 days", value: inc.length, delta: bySev.map(([s, n]) => `<span class="sev-count">${App.glyph(App.sevGlyph(s))}${s} <b>${n}</b></span>`).join("") })}
      ${App.stat({ label: "Handled with agents", value: agents, unit: `of ${inc.length}`, delta: `since ${App.fmt.date(d.meta.agents_live_at)}, when agents went live` })}
      ${App.stat({ label: "Caused by a change", value: changeCaused, unit: `of ${inc.length}`, delta: "deploy, model, flag or infra change", info: App.tt({ title: "Change-caused", text: "Incidents whose root cause was a recorded change. The rest came from dependencies, data drift, load or noise, which is why Change Correlation must be able to say no." }) })}
      ${App.stat({ label: "Recurring", value: recurring, unit: "incidents", delta: d.problems && d.problems[0] ? `tracked in ${App.ref(d.problems[0].id)}` : "none detected" })}
    </div>`;

    const hours = Array.from({ length: 24 }, (_, h) => inc.filter((i) => new Date(i.started).getUTCHours() === h));
    const hourChart = App.chart("bars", {
      label: "Incidents by start hour, UTC", height: 180,
      categories: hours.map((_, h) => String(h).padStart(2, "0")), labelEvery: 3, tickFmt: (c) => `${c}:00`,
      series: [{ name: "Incidents", tone: "s1", values: hours.map((x) => x.length) }],
      yFmt: (v) => App.fmt.int(v),
      tip: (h) => App.tt({ head: `${String(h).padStart(2, "0")}:00 to ${String(h).padStart(2, "0")}:59 UTC`, rows: [{ key: App.legendKey("s1"), label: "Incidents", value: hours[h].length }], list: hours[h].slice(0, 6).map((i) => [i.id.slice(4), i.title]) }),
    });

    const timelineLegend = `<div class="legend"><span>${incStar("#a855f7")}AI detected</span><span>${incStar("#22c55e")}AI fix verified, resolved</span><span><svg viewBox="0 0 18 10"><rect x="1" y="2" width="16" height="6" rx="3" fill="rgba(34, 197, 94, 0.5)"/></svg>Time to restore</span><span><svg viewBox="0 0 18 10"><rect x="1" y="2" width="16" height="6" rx="3" fill="rgba(239, 68, 68, 0.55)"/></svg>Still open</span></div>`;


    const problems = d.problems.map((p) => `<div class="problem" role="button" tabindex="0" data-action="open-problem" data-id="${p.id}">
        <div class="problem-top"><span class="id">${p.id}</span>${App.chip(p.status === "Open" ? "Open" : p.status)}</div>
        <div class="strong">${App.esc(p.title)}</div>
        <div class="muted small">${App.fmt.plural(p.incidents.length, "incident")}. Found by ${App.esc(p.detected_by)}. Owner ${App.esc(p.owner)}.</div></div>`).join("");

    return `${App.pageHead("Incidents", "Every incident in the last 30 days. Open one to see the evidence the agents used, the changes they scored and what they suggested.")}
      ${band}
      ${App.panel({ title: "Incident timeline", sub: "Each bar runs from when the AI detected an incident to when its fix was verified.", actions: App.seg("inc-range", [["1", "24 hours"], ["7", "7 days"], ["30", "30 days"]], "7", "sm"), body: `<div id="inc-tl">${App.incidentTimeline(7)}</div><div class="chart-foot">${timelineLegend}</div>` })}
      <div class="panel flush">
        <div class="panel-head"><div><h2 class="panel-title">All incidents</h2><p class="panel-sub">Open incidents first, then resolved, newest first</p></div>
          <div class="panel-actions">${App.seg("inc-filter", [["all", "All"], ["open", "Open"], ["change", "Change-caused"], ["recurring", "Recurring"], ["manual", "Manual"]], "all", "sm")}
          <label class="search">${App.icon("search")}<input type="search" placeholder="Filter by ID, title or service" aria-label="Filter incidents" data-filter="inc"></label><span id="inc-ctrl"></span></div></div>
        <div id="inc-table" class="pad-list"></div></div>
      <div class="grid">
        <div class="c-7">${App.panel({ title: "When incidents start", sub: "Start hour in UTC. The 02:00 bar is the nightly re-index.", body: hourChart })}</div>
        <div class="c-5">${App.panel({ title: "Problem records", sub: "Causes that keep coming back", body: `<div class="problems">${problems}</div>` })}</div>
      </div>`;
  },
  mount(root) {
    const d = App.data;
    let filter = "all";
    let q = "";
    const draw = () => {
      const rows = d.incidents.filter((i) => {
        if (filter === "open" && i.status === "Resolved") return false;
        if (filter === "change" && !i.change_id) return false;
        if (filter === "recurring" && i.cause_type !== "Recurring") return false;
        if (filter === "manual" && i.handled_by !== "Manual") return false;
        if (q && !`${i.id} ${i.title} ${i.services.join(" ")} ${i.cause_type}`.toLowerCase().includes(q)) return false;
        return true;
      });
      // What needs a person comes first (most severe first); settled incidents follow, newest first.
      const live = rows.filter((i) => i.status !== "Resolved").sort((a, b) => a.severity.localeCompare(b.severity));
      const done = rows.filter((i) => i.status === "Resolved").sort((a, b) => App.ms(b.started) - App.ms(a.started));
      rows.splice(0, rows.length, ...live, ...done);
      App.pager(App.$("#inc-table", root), App.$("#inc-ctrl", root), { items: rows, timeOf: (i) => i.started, render: (i) => App.incidentRow(i).replace('<span class="xr-main">', `<span class="xr-svc">${i.services.slice(0, 1).map(App.svcChip).join("")}</span><span class="xr-main">`).replace('<details class="xrow"', `<details class="xrow${i.status !== "Resolved" ? " live" : ""}"`), noun: "incidents" });
    };
    root.addEventListener("segchange", (e) => {
      if (e.target.dataset.seg === "inc-filter") { filter = e.detail; draw(); }
      if (e.target.dataset.seg === "inc-range") { const box = App.$("#inc-tl", root); box.innerHTML = App.incidentTimeline(+e.detail); App.mountCharts(box); }
    });
    App.$('[data-filter="inc"]', root).addEventListener("input", (e) => { q = e.target.value.trim().toLowerCase(); draw(); });
    draw();
  },
};

App.openProblem = (id) => {
  const p = App.data.problems.find((x) => x.id === id);
  if (!p) return;
  App.drawer.open({
    recordKey: `problem:${p.id}`,
    reopen: () => App.openProblem(p.id),
    when: { label: "Opened", t: p.opened },
    meta: `${App.chip(p.status)}<span>Problem record</span>`,
    title: `${p.id} ${App.esc(p.title)}`,
    body: `<div class="section">${App.kv([["Found by", App.esc(p.detected_by)], ["Opened", App.fmt.full(p.opened)], ["Owner", App.esc(p.owner)], ["Evidence", App.esc(p.evidence)]])}</div>
      <div class="section callout"><div class="callout-title">Permanent fix</div>${App.esc(p.fix)}</div>
      <div class="section"><h3 class="section-title">Linked incidents</h3>${App.table({ compact: true, columns: [{ label: "Incident" }, { label: "Started", time: true }, { label: "Service" }, { label: "Restore", num: true }],
        rows: p.incidents.map((iid) => App.incident(iid)).filter(Boolean).map((i) => ({ action: "open-incident", id: i.id, cells: [`<span class="id">${i.id}</span> ${App.esc(i.title)}`, App.fmt.dateTime(i.started), App.svcTags(i.services, 2), App.fmt.mins(i.mttr_min)] })) })}</div>`,
  });
};

/* ------------------------------------------------------- incident drawer */
const FACTORS = [
  ["time", "Time", "How soon before the first anomaly the change landed"],
  ["topology", "Topology", "Whether the change is on the failing dependency path"],
  ["effect", "Effect", "Whether the signals that moved are the ones this kind of change moves"],
  ["risk", "Risk", "Size and type of the change, rollout strategy"],
  ["history", "History", "How often this kind of change caused incidents before"],
];

App.suspectsHtml = (i) => {
  const d = App.data;
  const thr = d.meta.no_change_threshold;
  const best = i.ranked[0];
  const blamed = best && best.total >= thr;
  const head = `<p class="ov-note ${blamed ? "t-danger" : ""}"><b>${blamed ? `${best.id} is the likely cause, score ${best.total.toFixed(2)}.` : "No change is blamed."}</b> ${App.esc(i.answers.change_correlation)}</p>`;
  const cards = i.ranked.map((r, idx) => {
    const hit = r.total >= thr;
    const factors = FACTORS.map(([k, label, help]) => `<span class="fx" ${App.tip(App.tt({ title: label, text: help, rows: [{ key: null, label: "Value", value: r.f[k].toFixed(2) }, { key: null, label: "Weight", value: d.meta.weights[k].toFixed(2) }, { key: null, label: "Points", value: (r.f[k] * d.meta.weights[k]).toFixed(3) }] }))}><i style="height:${Math.round(r.f[k] * 100)}%"></i><small>${label.slice(0, 4)}</small></span>`).join("");
    return `<button type="button" class="suspect-card${idx === 0 && hit ? " top" : ""}" data-action="open-change" data-id="${r.id}">
      <span class="sc-top">${App.dateBig(r.time)}<span class="sc-score ${hit ? "t-danger" : ""}">${r.total.toFixed(2)}</span></span>
      <span class="sc-title"><b>${App.esc(r.id)}</b> ${App.esc(r.title)}</span>
      <span class="mc-sub">${App.esc(App.cap(r.type))} on ${App.esc(App.serviceName(r.service))} · ${App.fmt.mins(Math.abs(r.delta_min))} ${r.delta_min >= 0 ? "before" : "after"} the anomaly</span>
      <span class="sc-bar"><i class="${hit ? "hit" : ""}" style="width:${Math.min(100, r.total * 100)}%"></i><em style="left:${thr * 100}%"></em></span>
      <span class="sc-fx">${factors}<span class="sc-verdict ${hit ? "t-danger" : "muted"}">${hit ? "Blamed" : "Cleared"}</span></span>
    </button>`;
  }).join("");
  return `${head}<div class="suspect-grid">${cards || '<p class="muted">No changes in the 2-hour window before the anomaly.</p>'}</div>`;
};

App.traceHtml = (i) => {
  const d = App.data;
  const price = d.meta.pricing;
  const steps = [
    ["gather", "Gather health cards", "Domain agents, in parallel", null],
    ["incident_correlation", "Incident Correlation", "Groups alerts, finds the origin, searches history", "incident_correlation"],
    ["change_correlation", "Change Correlation", "Scores recent changes against the evidence", "change_correlation"],
    ["merge", "Merge and propose", "Orchestrator writes one summary and one action", "orchestrator_merge"],
  ];
  let totalIn = 0;
  let totalOut = 0;
  let cost = 0;
  const rows = steps.map(([lat, label, sub, use]) => {
    const u = use ? i.usage[use] : null;
    if (u) { totalIn += u.in; totalOut += u.out; cost += (u.in * price[u.tier].in + u.out * price[u.tier].out) / 1e6; }
    return `<tr><td><span class="strong">${App.esc(label)}</span><span class="sub">${App.esc(sub)}</span></td><td>${u ? App.esc(App.cap(u.tier)) : "No LLM"}</td>
      <td class="num">${u ? App.fmt.int(u.in) : "–"}</td><td class="num">${u ? App.fmt.int(u.out) : "–"}</td><td class="num">${App.fmt.ms(i.latency_ms[lat])}</td></tr>`;
  }).join("");
  const rb = i.usage.runbook_intelligence;
  const prompts = [["incident_correlation", "Incident Correlation prompt"], ["change_correlation", "Change Correlation prompt"], ["orchestrator_merge", "Orchestrator merge prompt"]];
  return `<div class="facts">
      <div><span>Tokens in</span><b>${App.fmt.int(totalIn)}</b></div><div><span>Tokens out</span><b>${App.fmt.int(totalOut)}</b></div>
      <div><span>Budget</span><b>${App.fmt.int(d.meta.token_budget)}</b></div><div><span>To first answer</span><b>${App.fmt.secs(i.agent.tts_s)}</b></div><div><span>Cost to diagnose</span><b>$${cost.toFixed(4)}</b></div></div>
    <div class="section"><table class="t compact"><thead><tr><th>Step</th><th>Model tier</th><th class="num">In</th><th class="num">Out</th><th class="num">Latency</th></tr></thead><tbody>${rows}</tbody></table>
    ${rb ? `<p class="muted small" style="margin-top:10px">After resolution, Runbook Intelligence used ${App.fmt.int(rb.in)} tokens in and ${App.fmt.int(rb.out)} out to draft the runbook update.</p>` : ""}</div>
    <div class="section"><h3 class="section-title">Exact prompts</h3><p class="muted small" style="margin-bottom:12px">Evidence cards and scored suspects only. No raw logs, no full dashboards.</p>
    ${prompts.map(([k, label]) => `<details class="disclosure"><summary>${App.esc(label)}<span class="muted">${App.fmt.int(Math.round(i.prompts[k].length / 4))} tokens</span></summary>${App.codeBlock(i.prompts[k])}</details>`).join("")}</div>`;
};

/* What matters about an incident in four short steps: the problem, the fix that
   was proposed, the action that was run and whether it worked. The full agent
   log stays one click away, collapsed. */
App.outcomeHtml = (i) => {
  const d = App.data;
  const tl = i.timeline || [];
  const step = (...kinds) => tl.find((s) => kinds.includes(s.kind));
  const spec = i.proposed_action && d.allowlisted_actions ? d.allowlisted_actions[i.proposed_action] : null;
  const declined = i.cause_type === "Declined";
  const proposal = (i.audit || []).find((a) => /^Proposed/.test(a.action));
  const ran = step("action");
  const done = step("resolve", "recover");
  const approved = step("approve");
  const who = (i.mitigation && i.mitigation.approver) || "an engineer";
  const problem = String(i.cause || i.title).split(/(?<=\.)\s+/)[0];

  const rows = [];
  rows.push(["problem", "Problem", i.title, problem, i.detected]);
  rows.push([i.proposed_action || i.fix ? "done" : "wait", "Solution proposed", spec ? spec.label : (i.fix || "No fix proposed yet"), spec && spec.effects ? spec.effects[0] : "", proposal ? proposal.t : null]);
  if (declined) rows.push(["skip", "Action run", "Not run: rejected by an engineer", "No action was executed and the incident was closed.", null]);
  else if (ran) rows.push(["done", "Action run", `Approved by ${who} and run`, ran.text, ran.t]);
  else if (i.status === "Verifying") rows.push(["wait", "Action run", "Running now", "Waiting for 3 healthy scrapes to confirm recovery.", approved ? approved.t : null]);
  else rows.push(["wait", "Action run", "Waiting for approval", "An engineer has to approve the proposed fix before it runs.", null]);
  if (declined) rows.push(["skip", "Result", "Closed without a fix", "Removed from Needs attention.", i.resolved]);
  else if (done) rows.push(["done", "Result", "Successful: recovery verified", done.text, i.resolved || done.t]);
  else if (i.status === "Resolved") rows.push(["done", "Result", "Resolved", `Restored in ${App.fmt.mins(i.mttr_min)}.`, i.resolved]);
  else rows.push(["wait", "Result", "Not resolved yet", "Recovery is confirmed after the action runs.", null]);

  return `<ol class="outcome">${rows.map(([st, label, head, detail, t], n) => `<li class="oc-${st}"><span class="oc-dot">${st === "done" ? App.icon("check") : n + 1}</span>
      <div><div class="oc-label">${label}${t ? `<time>${App.fmt.time(t)} UTC</time>` : ""}</div><div class="oc-head">${App.esc(head)}</div>${detail ? `<div class="oc-detail">${App.esc(detail)}</div>` : ""}</div></li>`).join("")}</ol>
    ${tl.length ? `<details class="disclosure"><summary>Full agent log<span class="muted">${tl.length} steps</span></summary>${App.timelineHtml(tl)}</details>` : ""}`;
};

App.openIncident = (id) => {
  const d = App.data;
  const i = App.incident(id);
  if (!i) return;
  const scn = i.scenario ? d.scenarios.find((s) => s.id === i.scenario) : null;
  const rich = !!i.evidence;
  const change = i.change_id ? App.change(i.change_id) : null;
  const rb = d.runbooks.find((r) => r.id === i.runbook);

  const svcStatus = (sid) => (d.services.find((x) => x.id === sid) || {}).status || "Unknown";
  const actionSpec = i.proposed_action && d.allowlisted_actions ? d.allowlisted_actions[i.proposed_action] : null;
  const isOpen = i.status !== "Resolved";
  const actionBar = isOpen
    ? `<div class="live-action-bar"><div><b>${i.status === "Verifying" ? "Verifying recovery (3 healthy scrapes)…" : "Human-in-the-loop approval"}</b><div class="small muted">${actionSpec ? App.esc(actionSpec.label) : App.esc(i.fix || "")}</div></div>
        <div class="live-action-btns">
          ${i.proposed_action && i.status !== "Verifying" ? `<button type="button" class="btn sm primary" id="inc-approve-btn">${App.icon("check")}Approve Fix (${App.esc(i.proposed_action)})</button>` : ""}
          <button type="button" class="btn sm" id="inc-reject-btn">Wrong Cause</button>
          <button type="button" class="btn sm" data-action="export-pdf" data-inc="${App.esc(i.id)}">View PDF</button>
        </div></div>`
    : `<div class="live-action-bar ok"><div><b>${i.cause_type === "Declined" ? "Rejected by engineer" : "Resolved & Verified"}</b><div class="small muted">${i.cause_type === "Declined" ? "No action executed. Removed from Needs attention." : `Restored in ${App.fmt.mins(i.mttr_min)}`}</div></div>
        <div class="live-action-btns"><button type="button" class="btn sm" data-action="export-pdf" data-inc="${App.esc(i.id)}">View PDF</button></div></div>`;
  const summary = () => `${rich ? `<p class="ov-lead">${App.linkify(i.summary)}</p>` : `<p class="ov-lead">${App.esc(i.cause)}</p>`}
    ${actionBar}
    ${i.mitigation ? `<div class="ov-action"><span>Action, approved by ${App.esc(i.mitigation.approver)}</span>${App.cmd(i.mitigation.command)}</div>` : ""}
    ${scn ? `<button class="btn sm" data-action="orch-play" data-flow="${scn.id}">${App.icon("play")}Replay on the diagram</button>` : ""}`;
  const mountSummary = (b) => {
    const ab = App.$("#inc-approve-btn", b);
    if (ab) ab.addEventListener("click", async () => { ab.disabled = true; try { await App.live.approveIncident(i.id, i.proposed_action); } catch (e) { App.toast(e.message); ab.disabled = false; } });
    const rb = App.$("#inc-reject-btn", b);
    if (rb) rb.addEventListener("click", () => {
      App.modal.open({
        meta: `${App.sev(i.severity)}<span>Human correction · ${App.esc(i.id)}</span>`,
        title: "Mark as Wrong Cause",
        body: `<form class="ui-form" id="wrong-cause-form" novalidate>
            <p class="muted small">Your correction is saved to the SQLite feedback store so future diagnoses do not repeat this mistake.</p>
            <label class="ui-field">
              <span>Actual root cause <b class="t-danger">*</b></span>
              <textarea id="wc-cause" rows="3" required placeholder="Describe what actually caused ${App.esc(i.id)}…"></textarea>
            </label>
            <label class="ui-field">
              <span>Actual fix applied <span class="muted">(optional)</span></span>
              <input type="text" id="wc-fix" placeholder="e.g. Restored upstream connection pool or rolled back service…">
            </label>
            <p class="ui-err" id="wc-err" hidden></p>
            <div class="ui-form-actions">
              <button type="button" class="btn sm" id="wc-cancel">Cancel</button>
              <button type="submit" class="btn sm primary" id="wc-save">Save correction</button>
            </div>
          </form>`,
        onMount: (mb) => {
          const form = App.$("#wrong-cause-form", mb);
          const causeEl = App.$("#wc-cause", mb);
          const fixEl = App.$("#wc-fix", mb);
          const errEl = App.$("#wc-err", mb);
          const saveBtn = App.$("#wc-save", mb);
          const cancelBtn = App.$("#wc-cancel", mb);
          setTimeout(() => causeEl && causeEl.focus(), 40);
          if (cancelBtn) cancelBtn.addEventListener("click", () => App.modal.close());
          if (form) form.addEventListener("submit", async (e) => {
            e.preventDefault();
            const actual = (causeEl.value || "").trim();
            if (actual.length < 2) {
              errEl.textContent = "Please enter the actual root cause (at least 2 characters).";
              errEl.hidden = false;
              causeEl.focus();
              return;
            }
            errEl.hidden = true;
            saveBtn.disabled = true;
            saveBtn.textContent = "Saving…";
            try {
              await App.live.rejectIncident(i.id, actual, (fixEl.value || "").trim());
              App.modal.close();
            } catch (err) {
              errEl.textContent = err.message || "Failed to save correction.";
              errEl.hidden = false;
              saveBtn.disabled = false;
              saveBtn.textContent = "Save correction";
            }
          });
        },
      });
    });
  };
  const facts = () => `<div class="facts">${[
      ["Time to detect", App.fmt.mins(i.mttd_min)], ["Time to restore", i.mttr_min != null ? App.fmt.mins(i.mttr_min) : "Open"], ["Alerts grouped", i.alerts],
      ["Peak errors", `${i.peak_err}%`], ["First answer", rich ? (i.agent.correct ? "Correct" : "Wrong") : "Manual"], ["Tokens", rich ? App.fmt.int(i.agent.tokens) : "–"],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
    ${App.kv([
      ["Detected", `${App.fmt.dmy(i.detected)} ${App.fmt.time(i.detected)} UTC`], ["Resolved", i.resolved ? `${App.fmt.dmy(i.resolved)} ${App.fmt.time(i.resolved)} UTC` : "Not yet"], ["Cause type", App.esc(i.cause_type)],
      ["Change", change ? `${App.ref(change.id)} ${App.esc(change.title)}` : "None"], ["Fix", App.linkify(i.fix)], ["Handled by", App.esc(i.handled_by)],
      ["Runbook", rb ? `${App.ref(rb.id)} ${App.esc(rb.title)}` : null], ["Scenario", scn ? App.ref(scn.id, `${scn.id} ${scn.title}`) : null], ["Confidence", rich ? App.esc(App.cap(i.agent.confidence)) : null],
    ])}`;
  const services = () => `<div class="card-list">${i.services.map((sid) => `<button type="button" class="mini-card" data-action="open-service" data-id="${sid}">${App.svcChip(sid)}<span class="mc-sub">${App.esc(svcStatus(sid))}${sid === (i.origin || i.services[0]) ? " · started here" : ""}</span>${App.icon("next")}</button>`).join("")}</div>`;
  const evidence = () => `<p class="muted small" style="margin-bottom:8px">What each domain agent sent: one signal, baseline to now, when it moved.</p>
    <div class="evidence">${i.evidence.map((e) => {
      const plain = / since \+\d+m$/.test(e.text);
      const limits = e.signal === "CHANGE.md watch limits";
      const fmtEv = (v, u) => (typeof v === "number" || (v !== "" && v != null && !isNaN(Number(v))) ? App.fmt.value(Number(v), u) : String(v ?? "–"));
      const value = limits ? `${e.now} breached` : `<span class="from">${App.esc(fmtEv(e.baseline, e.unit))}</span> to ${App.esc(fmtEv(e.now, e.unit))}`;
      return `<div class="ev"><div class="ev-top"><span class="ev-id">${e.id}</span><span>${App.esc(App.serviceName(e.service))}</span><span>${limits ? "at the watch" : `since +${e.since_min} min`}</span></div>
      <div class="ev-signal">${App.esc(e.signal)}</div><div class="ev-values">${value}</div>${plain ? "" : `<div class="ev-text">${App.esc(e.text.replace(/^Declared watch limits breached: /, ""))}</div>`}</div>`;
    }).join("")}</div>`;

  const similar = () => `${i.recurring ? `<p class="ov-note">Recurring: matched ${i.recurring_ids.length} earlier incidents, so it was linked to a problem record.</p>` : ""}
    <div class="card-list">${i.similar.map((x) => `<button type="button" class="mini-card col" data-action="open-incident" data-id="${x.id}"><span class="mc-top"><b>${x.id}</b><span class="mc-score">${App.minibar(x.score, 1, `${Math.round(x.score * 100)}% alike`)}</span></span><span class="mc-sub">${App.esc(x.cause)}</span><span class="mc-sub">Fixed: ${App.esc(x.fix)}</span></button>`).join("")}</div>`;

  const tabs = [
    { id: "summary", label: "Summary & Approval", span: 5, render: summary, mount: mountSummary },
    { id: "facts", label: "Key facts", span: 7, render: facts },
    { id: "services", label: "Services", span: 3, render: services },
    { id: "timeline", label: "What happened", span: 9, render: () => App.outcomeHtml(i) },
  ];
  if (scn) tabs.push({ id: "signals", label: "Signals around the incident", span: 12, render: () => App.scenarioCharts(scn, { height: 84 }) });
  if (rich) {
    tabs.push({ id: "evidence", label: `Evidence <span class="count-n">${i.evidence.length}</span>`, span: 5, render: evidence });
    tabs.push({ id: "suspects", label: `Suspects <span class="count-n">${i.ranked.length}</span>`, span: 7, render: () => App.suspectsHtml(i) });
    tabs.push({ id: "similar", label: `Similar incidents <span class="count-n">${i.similar.length}</span>`, span: 6, render: similar });
    tabs.push({ id: "trace", label: "Agent trace", span: 6, render: () => App.traceHtml(i) });
  }
  App.drawer.open({
    recordKey: `incident:${i.id}`,
    reopen: () => App.openIncident(i.id),
    when: { label: "Started", t: i.started },
    meta: `${App.sev(i.severity)}${App.chip(i.status)}<span>${App.esc(i.cause_type)}</span>${i.services.map(App.svcChip).join("")}`,
    title: `${i.id} ${App.esc(i.title)}`,
    label: `${i.id} ${i.title}`,
    tabs,
  });
};
