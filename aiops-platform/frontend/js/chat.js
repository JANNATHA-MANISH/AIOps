/* AIOps Assistant. One floating launcher opens a compact panel that can expand
   to a full-height side panel (the <> / >< control). Live answers come from
   DeepSeek through the local server (npm run serve or start-aiops.cmd), which
   holds the API key; the page only ever talks to localhost. Without the server,
   the assistant answers from the dashboard data itself, so it always works.

   Every answer is a short summary plus cards built from the dashboard's own
   data, laid out the same way each time: service, then time, then the record,
   then the details, a chart of how an incident happened, and its steps.
   Clicking outside the compact panel or pressing Esc minimizes it; the
   conversation is kept in localStorage until "New conversation". */

App.chat = (() => {
  const STORE = "aiops-ml-chat-v1";
  const THREAD_KEY = "aiops-ml-thread-id";
  let threadId = "";
  try { threadId = localStorage.getItem(THREAD_KEY) || `t_${Date.now()}`; localStorage.setItem(THREAD_KEY, threadId); } catch (e) { threadId = "default"; }
  const API = "";
  const ICON = {
    expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
    collapse: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    fresh: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  };
  const svg = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const PROMPTS = [
    { text: "What needs attention right now?", cmd: "", label: "What needs attention right now?" },
    { text: "/frontend cpu updates last 1 hr", cmd: "/frontend", label: "CPU & latency updates (1h)" },
    { text: "/backend error summary last 24h", cmd: "/backend", label: "Error & p95 summary (24h)" },
    { text: "/mlops model drift & DAG status", cmd: "/mlops", label: "Model drift & parallel DAG" },
    { text: "/pdf system report last 2 days", cmd: "/pdf", label: "System report (2d PDF)" },
  ];
  const slashItems = () => {
    const svcs = (App.data && App.data.services) || [];
    const portOf = (id, fb) => (svcs.find((s) => s.id === id) || { port: fb }).port;
    return [
      { cmd: "/frontend", agent: "Frontend", desc: `CPU, latency & errors (:${portOf("web-frontend", 8001)})` },
      { cmd: "/backend", agent: "Backend", desc: `API p95, DB pool & routes (:${portOf("backend-api", 8002)})` },
      { cmd: "/mlops", agent: "MLOps", desc: `Parallel DAG & GPU metrics (:${portOf("mlops-inference", 8003)})` },
      { cmd: "/model", agent: "Models", desc: "Confidence, drift & version checks" },
      { cmd: "/incidents", agent: "Incidents", desc: "Active & recent incident timelines" },
      { cmd: "/changes", agent: "Changes", desc: "Deploys, commits & correlation" },
      { cmd: "/runbooks", agent: "Runbooks", desc: "Verified playbooks & remediations" },
      { cmd: "/pdf", agent: "Report", desc: "View PDF report" },
    ];
  };

  let messages = [];
  try { messages = JSON.parse(localStorage.getItem(STORE) || "[]"); } catch (e) { messages = []; }
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(messages.slice(-30))); } catch (e) { /* storage unavailable */ } };

  // Approve / reject decisions made on incident cards inside the chat, keyed by incident id.
  const DEC_KEY = "aiops-ml-chat-decisions-v1";
  let decisions = {};
  try { decisions = JSON.parse(localStorage.getItem(DEC_KEY) || "{}"); } catch (e) { decisions = {}; }
  const saveDec = () => { try { localStorage.setItem(DEC_KEY, JSON.stringify(decisions)); } catch (e) { /* storage unavailable */ } };

  const st = { open: false, expanded: false, busy: false, mode: "unknown", model: "", checked: false, slashSel: 0, slashFiltered: [] };
  let el = {};
  const esc = (x) => App.esc(x);

  /* --------------------------------------------------------- text */
  // Only status tokens get color, never ordinary words inside titles.
  const TONE = [
    [/\b(SEV1|Critical|Failed|failed|Breach|breach|Regressed)\b/g, "t-danger"],
    [/\b(SEV2)\b/g, "t-high"],
    [/\b(SEV3|Mitigating|Degraded|Warning|warning)\b/g, "t-warn"],
    [/\b(Healthy|Resolved|Passed|passed|Verified)\b/g, "t-ok"],
  ];
  const inline = (text) => {
    let h = App.linkify(text);
    h = h
      .replace(/\[([^\]]+)\]\((\/api\/reports\/[A-Za-z0-9._-]+)\)/g, '<a class="link" href="$2" target="_blank" download>$1</a>')
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
    // Color status words outside tags only.
    return h.split(/(<[^>]+>)/).map((part) => (part.startsWith("<") ? part : TONE.reduce((s, [re, cls]) => s.replace(re, `<span class="${cls}">$1</span>`), part))).join("");
  };
  const md = (text) => {
    const out = [];
    let list = false;
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^\|?\s*-{3,}/.test(line)) { if (list) { out.push("</ul>"); list = false; } continue; }
      const bullet = /^([-*•]|\d+\.)\s+/.test(line);
      if (bullet) {
        const body = line.replace(/^([-*•]|\d+\.)\s+/, "").replace(/\*\*/g, "");
        // "Service, 28 Nov 06:00 UTC, INC-2050: what happened" becomes a timeline row.
        const tl = body.match(/^([^,]{2,40}),\s*(\d{1,2} [A-Z][a-z]{2},? \d{1,2}:\d{2})(?:\s*UTC)?,\s*([A-Z]{1,3}-\d{2,4}):\s*(.+)$/);
        const kind = list === "tl" || (!list && tl) ? "tl" : "ul";
        if (list && list !== kind) { out.push("</ul>"); list = false; }
        if (!list) { out.push(kind === "tl" ? '<ul class="ans-tl">' : "<ul>"); list = kind; }
        if (tl) {
          const svc = App.data.services.find((x) => x.name.toLowerCase() === tl[1].trim().toLowerCase());
          out.push(`<li><span class="ans-tl-dot"></span><span class="ans-tl-when"><time>${App.esc(tl[2].replace(/,/, ""))}</time>${svc ? App.svcTags([svc.id]) : `<span class="svc-tag">${App.esc(tl[1].trim())}</span>`}${App.ref(tl[3])}</span><span class="ans-tl-text">${inline(tl[4])}</span></li>`);
        } else out.push(`<li>${inline(body)}</li>`);
        continue;
      }
      if (list) { out.push("</ul>"); list = false; }
      out.push(`<p>${inline(line.replace(/^#+\s*/, ""))}</p>`);
    }
    if (list) out.push("</ul>");
    return out.join("");
  };

  /* ------------------------------------------------------ answer cards */
  const D = () => App.data;
  const names = (ids) => (ids || []).map(App.serviceName).join(", ");
  const mlService = () => (D().services.find((s) => s.kind === "ML serving") || {}).id;
  const suiteService = (suite) => (suite ? (D().services.find((x) => x.name === suite.name || x.id === suite.id) || {}).id || (suite.id === "mlops" ? mlService() : null) : null);
  const time = (iso) => `<time datetime="${esc(iso)}">${esc(App.fmt.stamp(iso))}</time>`;

  // The first row of every card answers where, when and which record.
  const keyRow = (cells) => `<div class="ans-key">${cells.filter(Boolean).map(([k, v]) => `<div class="ans-key-cell"><span class="ans-k">${esc(k)}</span><span class="ans-v">${v}</span></div>`).join("")}</div>`;
  const facts = (rows) => {
    const r = rows.filter((x) => x && x[1] != null && x[1] !== "");
    return r.length ? `<dl class="ans-facts">${r.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>` : "";
  };
  const card = (body, cls = "") => `<article class="ans-card ${cls}">${body}</article>`;

  const unitFmt = (unit, sample) => {
    if (unit === "ms") return (v) => `${App.fmt.int(v)} ms`;
    if (unit === "%") return (v) => `${App.fmt.num(v, Math.abs(v) < 10 ? 2 : 1)}%`;
    if (unit === "rps") return (v) => `${App.fmt.num(v, 1)} rps`;
    return Math.abs(sample) < 10 ? (v) => App.fmt.num(v, 2) : (v) => App.fmt.int(v);
  };

  // The recorded signal that moved most, among those the detector watches.
  const pickSeries = (sc) => {
    const b = Math.max(1, sc.before || 1);
    const score = (s) => {
      const v = sc.window[s.id] || [];
      const base = v.slice(0, b).reduce((a, x) => a + x, 0) / b;
      const dev = Math.max(0, ...v.slice(b).map((x) => Math.abs(x - base)));
      return dev / Math.max(Math.abs(base), 1e-6);
    };
    const pool = sc.series.filter((s) => s.detect && sc.window[s.id]);
    return (pool.length ? pool : sc.series.filter((s) => sc.window[s.id])).slice().sort((a, c) => score(c) - score(a))[0];
  };

  /* How an incident happened: its 1-minute scenario recording when there is
     one, otherwise the 15-minute service telemetry around it. */
  const howItHappened = (i) => {
    const sc = i.scenario && D().scenarios.find((s) => s.id === i.scenario);
    const tone = App.sevTone(i.severity) || "";
    const bandTip = { kind: `Incident, ${i.severity}, ${i.status.toLowerCase()}`, glyph: i.status === "Resolved" ? "ok" : App.sevGlyph(i.severity), text: `${i.id} ${i.title}`, meta: names(i.services) };
    const isoAt = (ms) => new Date(ms).toISOString();
    let x;
    let values;
    let name;
    let unit;
    let svc = i.services[0];
    let note;
    const bands = [];
    const markers = [];
    if (sc && sc.window) {
      const s = pickSeries(sc);
      if (!s) return "";
      values = sc.window[s.id];
      const t0 = App.ms(sc.t0);
      const at = (m) => t0 + m * 60e3;
      x = values.map((_, k) => t0 + (k - sc.before) * 60e3);
      name = s.label;
      unit = s.unit;
      svc = s.service || svc;
      note = "1-minute data";
      const m = sc.markers || {};
      if (m.onset_t != null) bands.push({ x0: at(m.onset_t), x1: m.resolved_t != null ? at(m.resolved_t) : x[x.length - 1], tone, tip: bandTip });
      if (m.open_t != null) markers.push({ x: at(m.open_t), label: "Opened", tip: { kind: "Incident opened", glyph: App.sevGlyph(i.severity), text: `${App.fmt.time(isoAt(at(m.open_t)))} UTC, ${i.id}` } });
      if (m.action_t != null) markers.push({ x: at(m.action_t), label: "Fix applied", tip: { kind: "Fix applied", glyph: "info", text: i.fix } });
      if (m.resolved_t != null) markers.push({ x: at(m.resolved_t), label: "Resolved", solid: true, tip: { kind: "Resolved", glyph: "ok", text: `${App.fmt.time(isoAt(at(m.resolved_t)))} UTC, after the recovery check` } });
    } else {
      const tel = D().telemetry;
      const series = tel.services[svc];
      if (!series) return "";
      const start = App.ms(tel.start);
      const step = tel.step_min * 60e3;
      const a = App.ms(i.started) - 3 * 3600e3;
      const b = (i.resolved ? App.ms(i.resolved) : App.nowMs()) + 2 * 3600e3;
      const i0 = Math.max(0, Math.floor((a - start) / step));
      const i1 = Math.min(tel.count - 1, Math.ceil((b - start) / step));
      if (i1 - i0 < 4) return "";
      const metrics = [["p95", "p95 latency", "ms"], ["err", "Error rate", "%"], ["rps", "Requests/s", "rps"]];
      const k0 = Math.max(0, Math.floor((App.ms(i.started) - start) / step));
      const ratio = ([id]) => {
        const v = series[id];
        const before = v.slice(Math.max(0, k0 - 12), k0).sort((p, q) => p - q);
        const base = before.length ? before[Math.floor(before.length / 2)] : v[i0];
        return Math.max(...v.slice(k0, i1 + 1)) / Math.max(base, 1e-6);
      };
      const best = metrics.slice().sort((p, q) => ratio(q) - ratio(p))[0];
      values = series[best[0]].slice(i0, i1 + 1);
      x = values.map((_, k) => start + (i0 + k) * step);
      name = best[1];
      unit = best[2];
      note = "15-minute data";
      bands.push({ x0: App.ms(i.started), x1: i.resolved ? App.ms(i.resolved) : App.nowMs(), tone, tip: bandTip });
      markers.push({ x: App.ms(i.detected), label: "Opened", tip: { kind: "Incident opened", glyph: App.sevGlyph(i.severity), text: `${App.fmt.dateTime(i.detected)} UTC` } });
      if (i.resolved) markers.push({ x: App.ms(i.resolved), label: "Resolved", solid: true, tip: { kind: "Resolved", glyph: "ok", text: `${App.fmt.dateTime(i.resolved)} UTC` } });
    }
    const svcObj = D().services.find((s) => s.id === svc);
    const thresholds = unit === "ms" && svcObj && /p95/i.test(name) && svcObj.slo_p95_ms ? [{ y: svcObj.slo_p95_ms, label: `SLO ${App.fmt.int(svcObj.slo_p95_ms)} ms` }] : [];
    const fmt = unitFmt(unit, values[0]);
    // Rates and latencies start at zero; scores and indexes zoom to their range.
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    const yMin = unit ? undefined : lo - (hi - lo) * 0.2;
    const chart = App.chart("line", {
      x, series: [{ name, values, tone: "s1", fmt }], bands, markers, thresholds, height: 168, yFmt: fmt, yTicks: 3, yMin,
      label: `${name} for ${App.serviceName(svc)} around ${i.id}`,
      hint: "Shaded: the incident, colored by severity. Lines: opened, fix applied, resolved.",
    });
    return `<div class="ans-chart"><div class="ans-chart-head"><b>How it happened</b><span>${esc(name)}, ${esc(App.serviceName(svc))}, ${note}</span></div>${chart}</div>`;
  };

  // The incident's own record of each step, with times.
  const steps = (i) => {
    const ev = (i.timeline || []).filter((e) => e.kind !== "learn");
    if (!ev.length) return "";
    return `<div class="ans-steps-wrap"><div class="ans-sub">Step by step, UTC</div><ol class="ans-steps">${ev.map((e) => `<li class="k-${esc(e.kind)}"><time>${esc(App.fmt.time(e.t))}</time><span>${App.linkify(e.text)}</span></li>`).join("")}</ol></div>`;
  };

  const incidentCard = (i) => card(`
    ${keyRow([["Service", App.svcTags(i.services, 2)], [i.status === "Resolved" ? "Started" : "Open since", time(i.started)], ["Incident", App.ref(i.id)]])}
    <h4 class="ans-title">${esc(i.title)}</h4>
    <div class="ans-chips">${App.sev(i.severity)}${i.status === "Resolved" ? App.chip(i.status, null, "quiet") : App.chip(i.status)}</div>
    ${facts([
      ["Cause", `${esc(i.cause)} <span class="faint">${esc(i.cause_type)}</span>`],
      [i.status === "Resolved" ? "Fix" : "Next step", esc(i.fix)],
      ["Detected", `${App.fmt.mins(i.mttd_min)} after it started`],
      ["Restored", i.mttr_min != null ? `in ${App.fmt.mins(i.mttr_min)}, ${esc(App.fmt.dateTime(i.resolved))} UTC` : "Still open"],
      ["Handled by", esc(i.handled_by)],
      i.change_id ? ["Change", App.ref(i.change_id)] : null,
      i.runbook ? ["Runbook", App.ref(i.runbook)] : null,
    ])}
    ${howItHappened(i)}
    ${steps(i)}`);

  /* Open incident as a decision card: details, proposed action with Approve and
     Reject (reason required), what each choice does, the usual chart and steps,
     and the PDF report of the action taken at the end. */
  const REJECT_FALLBACK = [
    "Nothing is executed on any service.",
    "The incident is closed and removed from Needs attention.",
    "Your reason is saved in the audit trail and included in the report.",
  ];
  const bullets = (arr) => `<ul class="ans-effects">${arr.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
  const pdfBlock = (id, dec) => {
    if (dec.pdf_url) return `<div class="chat-pdf-card"><div class="chat-pdf-info"><b>Action report ready</b><span class="mono">${esc(dec.pdf_filename || "report.pdf")}</span></div><a class="chat-pdf-btn" href="${esc(dec.pdf_url)}" target="_blank" download>${App.icon("download")}<span>Download</span></a></div>`;
    if (dec.pdf_busy) return '<p class="ans-note">Generating the PDF report…</p>';
    return `<div class="ans-act-row"><button type="button" class="ans-act-btn" data-ia="report" data-id="${esc(id)}">Generate action report</button>${dec.pdf_err ? `<span class="ans-err">${esc(dec.pdf_err)}</span>` : ""}</div>`;
  };

  const incidentActionCard = (i) => {
    const spec = (D().allowlisted_actions || {})[i.proposed_action] || null;
    const dec = decisions[i.id] || {};
    const open = i.status !== "Resolved";
    const declined = dec.kind === "rejected" || (!open && i.cause_type === "Declined");
    const approved = !declined && (dec.kind === "approved" || i.status === "Verifying" || (!open && !!i.mitigation));
    const effectsYes = (spec && spec.effects) || [];
    const effectsNo = D().decline_effects || REJECT_FALLBACK;
    const reasonOf = () => dec.reason || (((i.audit || []).slice().reverse().find((a) => /declined/i.test(a.action)) || {}).action || "").replace(/^Declined proposed action:\s*/i, "");
    const evidence = (i.evidence || []).slice(0, 3).map((e) => `<li><b>${esc(App.serviceName(e.service))}</b> ${esc(e.signal)}: ${esc(e.from)} → ${esc(e.to)}</li>`).join("");
    const details = facts([
      ["Cause", `${esc(i.cause)} <span class="faint">${esc(i.cause_type)}</span>`],
      ["Affected", esc(names(i.services))],
      ["Detected", `${esc(App.fmt.dateTime(i.detected))} UTC, ${esc(App.fmt.mins(i.mttd_min))} after it started`],
      ["Alerts grouped", i.alerts],
      i.change_id ? ["Suspect change", `${App.ref(i.change_id)} ${esc((App.change(i.change_id) || {}).title || "")}`] : null,
      i.agent && i.agent.confidence ? ["Confidence", esc(App.cap(i.agent.confidence))] : null,
      evidence ? ["Evidence", `<ul class="ans-mini">${evidence}</ul>`] : null,
    ]);

    let actionBody = "";
    let effects = "";
    const both = `<div class="ans-effects-cols"><div><div class="ans-sub">If you approve</div>${bullets(effectsYes.length ? effectsYes : ["The proposed action runs on the service."])}</div><div><div class="ans-sub">If you reject</div>${bullets(effectsNo)}</div></div>`;
    if (declined) {
      actionBody = `<p class="ans-state"><b>Rejected by engineer.</b> No action was executed.</p><p class="ans-note">Reason: ${esc(reasonOf() || "not recorded")}</p>`;
      effects = `<div class="ans-sub">Effects of rejecting</div>${bullets(effectsNo)}`;
    } else if (approved) {
      actionBody = `<p class="ans-state"><b>Approved and executed.</b> ${open ? "Verifying recovery over 3 healthy scrapes." : "Incident resolved and verified."}</p>${spec ? `<div class="ans-cmd mono">${esc(spec.command)}</div>` : ""}`;
      effects = effectsYes.length ? `<div class="ans-sub">Effects of this action</div>${bullets(effectsYes)}` : "";
    } else if (dec.kind === "rejecting") {
      actionBody = `<div class="ans-reject">
        <label class="ans-lbl" for="ia-reason-${esc(i.id)}">Reason for rejecting <b>*</b></label>
        <textarea id="ia-reason-${esc(i.id)}" rows="3" data-ia-reason="${esc(i.id)}" placeholder="Why should this action not run?"${dec.busy ? " disabled" : ""}>${esc(dec.draft || "")}</textarea>
        ${dec.err ? `<p class="ans-err">${esc(dec.err)}</p>` : ""}
        <div class="ans-act-row"><button type="button" class="ans-act-btn" data-ia="reject-confirm" data-id="${esc(i.id)}"${dec.busy ? " disabled" : ""}>${dec.busy ? "Rejecting…" : "Confirm rejection"}</button><button type="button" class="ans-act-btn ghost" data-ia="reject-cancel" data-id="${esc(i.id)}"${dec.busy ? " disabled" : ""}>Cancel</button></div></div>`;
      effects = both;
    } else if (spec && open) {
      actionBody = `<p class="ans-note"><b>Proposed:</b> ${esc(spec.label)}</p><div class="ans-cmd mono">${esc(spec.command)}</div>
        <div class="ans-act-row"><button type="button" class="ans-act-btn" data-ia="approve" data-id="${esc(i.id)}"${dec.busy ? " disabled" : ""}>${dec.busy ? "Executing…" : "Approve"}</button><button type="button" class="ans-act-btn ghost" data-ia="reject-open" data-id="${esc(i.id)}"${dec.busy ? " disabled" : ""}>Reject</button>${dec.err ? `<span class="ans-err">${esc(dec.err)}</span>` : ""}</div>`;
      effects = both;
    } else {
      actionBody = '<p class="ans-note">Agents are still investigating. An approvable action appears here as soon as one is proposed.</p>';
    }

    const decided = declined || approved;
    const status = declined ? '<span class="ans-pill">Rejected</span>' : (open ? App.chip(i.status) : App.chip(i.status, null, "quiet"));
    return card(`
      ${keyRow([["Service", App.svcTags(i.services, 2)], [open ? "Open since" : "Started", time(i.started)], ["Incident", App.ref(i.id)]])}
      <h4 class="ans-title">${esc(i.title)}</h4>
      <div class="ans-chips">${App.sev(i.severity)}${status}</div>
      <div class="ans-sec"><div class="ans-sub">Incident details</div>${details}</div>
      <div class="ans-sec"><div class="ans-sub">Action</div>${actionBody}</div>
      ${effects ? `<div class="ans-sec">${effects}</div>` : ""}
      ${howItHappened(i)}
      ${steps(i)}
      ${decided ? `<div class="ans-sec"><div class="ans-sub">Report of the action taken</div>${pdfBlock(i.id, dec)}</div>` : ""}`, "incident-act");
  };

  const serviceCard = (s) => {
    const H = App.health;
    const m = H.model(s);
    const tel = D().telemetry;
    const v = tel.services[s.id];
    let chart = "";
    if (v) {
      const n = 96;
      const i0 = tel.count - n;
      const x = v.p95.slice(i0).map((_, k) => App.ms(tel.start) + (i0 + k) * tel.step_min * 60e3);
      const fmt = (y) => `${App.fmt.int(y)} ms`;
      chart = App.chart("line", {
        x, series: [{ name: "p95 latency", values: v.p95.slice(i0), tone: "s1", fmt }], height: 140, yFmt: fmt, yTicks: 3,
        thresholds: [{ y: s.slo_p95_ms, label: `SLO ${App.fmt.int(s.slo_p95_ms)} ms` }],
        bands: App.incidentBands(x[0], x[x.length - 1], (i) => i.services.includes(s.id)),
        label: `p95 latency of ${s.name}, last 24 hours`, hint: "Shaded: incidents. Dashed: the latency SLO.",
      });
    }
    return card(`
      ${keyRow([["Service", App.svcTags([s.id])], ["As of", time(D().meta.now)], ["Status", App.chip(s.status)]])}
      ${facts([
        ["Availability", `${App.fmt.num(s.availability_7d, 2)}% over 7 days, SLO ${s.slo_availability}% (${esc(H.avail(s).label.toLowerCase())})`],
        ["p95 now", `${App.fmt.int(s.now.p95)} ms, SLO ${App.fmt.int(s.slo_p95_ms)} ms`],
        ["Errors now", `${s.now.err.toFixed(3)}%`],
        ["Traffic now", `${App.fmt.num(s.now.rps, 1)} requests/s`],
        m ? ["Model quality", esc(m.label)] : null,
        ["Owner", `${esc(s.owner)}, watched by ${esc(App.agentName(s.agent))}`],
        s.note ? ["Note", App.linkify(s.note)] : null,
      ])}
      ${chart ? `<div class="ans-chart"><div class="ans-chart-head"><b>Last 24 hours</b><span>p95 latency, 15-minute data</span></div>${chart}</div>` : ""}`);
  };

  const changeCard = (c) => card(`
    ${keyRow([["Service", App.svcTags([c.service])], ["Shipped", time(c.time)], ["Change", App.ref(c.id)]])}
    <h4 class="ans-title">${esc(c.title)}</h4>
    <div class="ans-chips">${App.chip(c.outcome)}</div>
    ${facts([
      ["Type", esc(App.cap(c.type))],
      ["From, to", `${esc(c.from)} to ${esc(c.to)}`],
      ["Author", `${esc(c.author)}${c.source ? ` via ${esc(c.source)}` : ""}`],
      c.risk != null ? ["Risk", App.fmt.num(c.risk, 2)] : null,
      c.incident ? ["Incident", App.ref(c.incident)] : null,
      c.rollback ? ["Rollback", `<code>${esc(c.rollback)}</code>`] : null,
    ])}`);

  const deploymentCard = (x) => {
    const checks = x.checks || [];
    const failed = checks.filter((c) => c.status !== "ok");
    return card(`
      ${keyRow([["Service", App.svcTags([x.service])], ["Started", time(x.started)], ["Deployment", App.ref(x.id)]])}
      <h4 class="ans-title">${esc(App.serviceName(x.service))} ${esc(x.from)} to ${esc(x.to)}</h4>
      <div class="ans-chips">${App.chip(x.verdict)}</div>
      ${facts([
        ["Strategy", esc(x.strategy)],
        ["Action", esc(x.action)],
        checks.length ? ["Checks", failed.length ? `${checks.length - failed.length} of ${checks.length} passed. Failed: ${failed.map((c) => `${esc(c.name)} ${esc(String(c.observed))} (limit ${esc(String(c.limit))})`).join("; ")}` : `All ${checks.length} passed`] : null,
        x.change_id ? ["Change", App.ref(x.change_id)] : null,
        x.incident ? ["Incident", App.ref(x.incident)] : null,
      ])}`);
  };

  const testCard = (t) => {
    const suite = D().test_suites.find((s) => s.id === t.suite);
    const sv = suiteService(suite);
    return card(`
      ${keyRow([["Service", sv ? App.svcTags([sv]) : esc(t.suiteName)], ["Last run", suite ? time(suite.last_run) : "–"], ["Test", App.ref(t.id)]])}
      <h4 class="ans-title">${esc(t.name)}</h4>
      <div class="ans-chips">${App.chip(t.status)}</div>
      ${facts([
        ["Suite", `${esc(t.suiteName)}${suite ? `, commit ${esc(suite.commit)}` : ""}`],
        t.error ? ["Error", esc(t.error)] : null,
        t.suggestion ? ["Suggested fix", esc(t.suggestion)] : null,
      ])}`);
  };

  const problemCard = (p) => {
    const svcs = [...new Set(p.incidents.flatMap((id) => (App.incident(id) || { services: [] }).services))];
    return card(`
      ${keyRow([["Service", App.svcTags(svcs, 2)], ["Opened", time(p.opened)], ["Problem", App.ref(p.id)]])}
      <h4 class="ans-title">${esc(p.title)}</h4>
      <div class="ans-chips">${App.chip(p.status)}</div>
      ${facts([["Incidents", p.incidents.map((id) => App.ref(id)).join(", ")], ["Owner", esc(p.owner)], ["Permanent fix", esc(p.fix)]])}`);
  };

  const runbookCard = (r) => {
    const svcs = [...new Set((r.sources || []).flatMap((id) => (App.incident(id) || { services: [] }).services))];
    return card(`
      ${keyRow([["Service", svcs.length ? App.svcTags(svcs, 2) : "–"], ["Updated", time(r.updated)], ["Runbook", App.ref(r.id)]])}
      <h4 class="ans-title">${esc(r.title)}</h4>
      <div class="ans-chips">${App.chip(r.status)}</div>
      ${facts([["When to use", esc(r.trigger || "")], ["Used", `${r.uses} times, ${Math.round((r.success_rate || 0) * 100)}% success`], ["Learned from", (r.sources || []).map((id) => App.ref(id)).join(", ")]])}`);
  };

  const modelCard = () => {
    const m = D().models;
    const val = (c) => `${Math.abs(c.observed) < 1 && c.observed !== 0 ? c.observed.toFixed(3) : c.observed}${c.unit || ""}`;
    const bad = m.checks.filter((c) => c.status !== "ok");
    const dr = m.drift && m.drift.daily;
    let chart = "";
    if (dr && dr.dates && dr.embedding_auc) {
      const x = dr.dates.map((t) => App.ms(t));
      const lim = (m.checks.find((c) => /embedding/i.test(c.metric)) || {}).value;
      chart = App.chart("line", {
        x, series: [{ name: "Embedding drift AUC", values: dr.embedding_auc, tone: "s1", fmt: (v) => App.fmt.num(v, 3) }], height: 140, yTicks: 3, yFmt: (v) => App.fmt.num(v, 2),
        yMin: 0.4, thresholds: lim ? [{ y: lim, label: `Limit ${lim}` }] : [], label: "Embedding drift AUC, daily", hint: "Dashed: the limit. Above it, live images no longer look like training images.",
      });
    }
    return card(`
      ${keyRow([["Service", App.svcTags([mlService()])], ["Checked", time(D().meta.now)], ["Model", `${esc(m.champion)} in production`]])}
      ${bad.length ? `<ul class="ans-checks">${bad.map((c) => `<li>${App.glyph(c.status === "breach" ? "critical" : "warning")}<span class="ans-check-name">${esc(c.metric)}</span><span class="ans-check-val">${esc(val(c))}, limit ${esc(c.op)} ${esc(String(c.value))}</span><span class="tr-label t-${c.status === "breach" ? "danger" : "warn"}">${c.status === "breach" ? "Breach" : "Warning"}</span></li>`).join("")}</ul>` : '<p class="ans-ok">All champion checks pass.</p>'}
      ${facts([["Challenger", `${esc(m.challenger)}: recall ${App.fmt.num(m.challenger_new_camera.macro.recall, 3)} on new-camera images, live recall now ${App.fmt.num(m.live.macro.recall, 3)}`]])}
      ${chart ? `<div class="ans-chart"><div class="ans-chart-head"><b>Drift, daily</b><span>Embedding drift AUC, Inference Service</span></div>${chart}</div>` : ""}`);
  };

  const kpiCard = () => {
    const k = D().kpis;
    return card(`
      ${keyRow([["Scope", "All services"], ["As of", time(D().meta.now)], ["Window", "7 and 30 days"]])}
      ${facts([
        ["Availability", `${k.availability}% over 7 days, SLO ${k.slo}%`],
        ["Error budget", `${(k.error_budget_remaining * 100).toFixed(1)}% left`],
        ["Time to detect", `${k.mttd_agents_min} min, was ${k.mttd_manual_min} min before agents`],
        ["Time to restore", `${k.mttr_agents_min} min, was ${k.mttr_manual_min} min`],
        ["Alert noise", `${App.fmt.int(k.raw_alerts_30d)} alerts became ${k.incidents_30d} incidents in 30 days`],
        ["Root cause", `${(k.agent_top1 * 100).toFixed(1)}% right on the first answer`],
      ])}`);
  };

  /* Lists use the same timeline rows as the overview: when and where first. */
  const ROWS = {
    attention: () => App.triage().attention,
    resolved: () => App.triage().resolved,
    incidents: (ids) => (ids ? ids.map(App.incident).filter(Boolean) : D().incidents.filter((i) => i.status !== "Resolved")).map((i) => ({
      tone: i.status === "Resolved" ? "ok" : App.sevGlyph(i.severity), t: i.started, svcs: i.services, title: `${i.id} ${i.title}`,
      meta: `${i.status}. ${i.status === "Resolved" ? `Restored in ${App.fmt.mins(i.mttr_min)}.` : `Next: ${i.fix}`}`, label: i.severity, action: "open-incident", id: i.id,
    })),
    tests: () => App.allTests().filter((t) => t.status === "failed").map((t) => {
      const suite = D().test_suites.find((s) => s.id === t.suite);
      const sv = suiteService(suite);
      return { tone: "critical", t: suite ? suite.last_run : D().meta.now, svcs: sv ? [sv] : [], title: `${t.id} ${t.name}`, meta: t.suggestion || t.error || t.suiteName, label: "Failed", action: "open-test", id: t.id };
    }),
    changes: (ids) => {
      const since = App.nowMs() - 24 * 3600e3;
      const list = ids ? ids.map(App.change).filter(Boolean) : (() => { const c = D().changes.filter((x) => App.ms(x.time) >= since); return (c.length ? c : D().changes.slice(-5)).slice().reverse(); })();
      return list.map((c) => ({ tone: /revert|rolled/i.test(c.outcome) ? "critical" : c.incident ? "warning" : "ok", t: c.time, svcs: [c.service], title: `${c.id} ${c.title}`, meta: `${App.cap(c.type)}, ${c.from} to ${c.to}, by ${c.author}`, label: c.outcome, action: "open-change", id: c.id }));
    },
    deployments: (ids) => (ids ? ids.map(App.deployment).filter(Boolean) : D().deployments.slice(-5).reverse()).map((x) => ({
      tone: x.verdict === "Regressed" ? "critical" : "ok", t: x.started, svcs: [x.service], title: `${x.id} ${App.serviceName(x.service)} ${x.from} to ${x.to}`, meta: `${x.strategy}. ${x.action}`, label: x.verdict, action: "open-deployment", id: x.id,
    })),
    services: () => D().services.map((s) => ({
      tone: App.statusKind(s.status), t: D().meta.now, svcs: [s.id], title: `${s.name}: ${s.status}`,
      meta: `Availability ${App.fmt.num(s.availability_7d, 2)}%, p95 ${App.fmt.int(s.now.p95)} ms of ${App.fmt.int(s.slo_p95_ms)}, errors ${s.now.err.toFixed(3)}%`, label: s.status, action: "open-service", id: s.id,
    })),
    runbooks: () => D().runbooks.map((r) => ({ tone: r.status === "Draft" ? "info" : "ok", t: r.updated, svcs: [...new Set((r.sources || []).flatMap((id) => (App.incident(id) || { services: [] }).services))], title: `${r.id} ${r.title}`, meta: `${r.status}, used ${r.uses} times`, label: r.status, action: "open-runbook", id: r.id })),
    problems: () => D().problems.map((p) => ({ tone: p.status === "Resolved" ? "ok" : "warning", t: p.opened, svcs: [...new Set(p.incidents.flatMap((id) => (App.incident(id) || { services: [] }).services))], title: `${p.id} ${p.title}`, meta: `${p.incidents.length} incidents, owner ${p.owner}`, label: p.status, action: "open-problem", id: p.id })),
  };
  const LIST_TITLE = { attention: "Needs attention", resolved: "Resolved in the last 7 days", incidents: "Incidents", tests: "Failing tests", changes: "Changes", deployments: "Deployments", services: "Services now", runbooks: "Runbooks", problems: "Problem records" };
  const listCard = (kind, ids) => {
    const rows = (ROWS[kind] ? ROWS[kind](ids) : []);
    if (!rows.length) return "";
    const max = 8;
    return card(`<div class="ans-card-head"><b>${esc(LIST_TITLE[kind] || "Records")}</b><span>${rows.length} ${rows.length === 1 ? "item" : "items"}, time and service first</span></div>
      <ul class="triage-list tline">${rows.slice(0, max).map(App.triageRow).join("")}</ul>${rows.length > max ? `<div class="ans-more">${rows.length - max} more on the page</div>` : ""}`, "list");
  };

  const CARD = {
    incident: (c) => { const i = App.incident(c.id); if (!i) return ""; return (i.status !== "Resolved" || decisions[i.id] || i.cause_type === "Declined") ? incidentActionCard(i) : incidentCard(i); },
    service: (c) => { const s = D().services.find((x) => x.id === c.id); return s ? serviceCard(s) : ""; },
    change: (c) => { const x = App.change(c.id); return x ? changeCard(x) : ""; },
    deployment: (c) => { const x = App.deployment(c.id); return x ? deploymentCard(x) : ""; },
    test: (c) => { const x = App.allTests().find((y) => y.id === c.id); return x ? testCard(x) : ""; },
    problem: (c) => { const x = D().problems.find((y) => y.id === c.id); return x ? problemCard(x) : ""; },
    runbook: (c) => { const x = D().runbooks.find((y) => y.id === c.id); return x ? runbookCard(x) : ""; },
    model: () => modelCard(),
    kpis: () => kpiCard(),
    list: (c) => listCard(c.kind, c.ids),
  };
  const renderCard = (c) => { try { return (CARD[c && c.t] || (() => ""))(c); } catch (e) { return ""; } };

  /* ---------------------------------------------------- offline answers
     Deterministic answers built from the same data the pages show. */
  const SVC_WORDS = [[/\bfrontend|web\b/, "web-frontend"], [/\bprediction api|\bapi\b|backend/, "prediction-api"], [/inference/, "inference-service"], [/registry|mlflow/, "model-registry"], [/database|\bdb\b|postgres/, "app-db"], [/flags?\b/, "feature-flags"]];
  const offline = (q) => {
    const d = D();
    const t = q.toLowerCase();
    // A recommended next action: what it is, why, and what approving it does.
    const rec = d.recommendations.find((r) => t.includes(r.title.toLowerCase()));
    if (rec) {
      const ref = (rec.detail.match(/\b(INC|PRB)-\d{4}\b/) || [])[0];
      const runs = /^(mlflow|flagd|make|terraform)\b/.test(rec.action);
      return {
        text: `**${rec.title}** (${rec.impact.toLowerCase()} impact, proposed by ${rec.source}).\n\n- **Why:** ${rec.detail}\n- **What it does:** ${runs ? `the action runner executes \`${rec.action}\` after an approver confirms in Teams. Nothing runs without that approval.` : `${rec.action}. It is a review step, nothing is executed.`}\n- **If you do nothing:** the issue it addresses stays open and the agents keep reporting it on the overview.`,
        cards: ref ? [{ t: ref.startsWith("INC") ? "incident" : "problem", id: ref }] : [],
      };
    }
    const idm = q.match(/\b(INC-\d{4}|CHG-\d{4}|DEP-\d{4}|RB-\d{3}|PRB-\d{4}|[FBMA]-\d{2}|S[1-8])\b/i);
    if (idm) {
      const id = idm[1].toUpperCase();
      const i = App.incident(id);
      if (i) return { text: `${i.id} is ${i.severity} and ${i.status.toLowerCase()}. It hit ${names(i.services)} on ${App.fmt.dateTime(i.started)} UTC${i.status === "Resolved" ? ` and was restored in ${App.fmt.mins(i.mttr_min)}` : ""}.${i.status !== "Resolved" ? ` Next step: ${i.fix}` : ""}`, cards: [{ t: "incident", id }] };
      const c = App.change(id);
      if (c) return { text: `${c.id} was a ${c.type} change on ${App.serviceName(c.service)}, shipped ${App.fmt.dateTime(c.time)} UTC. Outcome: ${c.outcome}.`, cards: [{ t: "change", id }] };
      const x = App.deployment(id);
      if (x) return { text: `${x.id} deployed ${App.serviceName(x.service)} ${x.from} to ${x.to} on ${App.fmt.dateTime(x.started)} UTC. Verdict: ${x.verdict}.`, cards: [{ t: "deployment", id }] };
      const r = d.runbooks.find((y) => y.id === id);
      if (r) return { text: `${r.id} is ${r.status.toLowerCase()}, used ${r.uses} times.`, cards: [{ t: "runbook", id }] };
      const p = d.problems.find((y) => y.id === id);
      if (p) return { text: `${p.id} is ${p.status.toLowerCase()} and groups ${p.incidents.length} incidents.`, cards: [{ t: "problem", id }] };
      const tt = App.allTests().find((y) => y.id === id);
      if (tt) return { text: `${tt.id} ${tt.status} in ${tt.suiteName}.`, cards: [{ t: "test", id }] };
      const sc = d.scenarios.find((y) => y.id === id);
      if (sc) return { text: `${sc.id}, ${sc.title}: ${sc.story}`, cards: sc.incident ? [{ t: "incident", id: sc.incident }] : [] };
      return { text: `I could not find ${id} in the dashboard data.`, cards: [] };
    }
    if (/attention|priorit|what should|to ?do|focus|urgent|worr|problem now|look at/.test(t)) {
      const a = App.triage().attention;
      const inc = a.filter((r) => r.action === "open-incident");
      if (!a.length) return { text: "Nothing needs attention right now. All services are Healthy.", cards: [] };
      return { text: `${a.length} things need attention.${inc.length ? ` ${inc.length === 1 ? "The open incident comes" : `The ${inc.length} open incidents come`} first, and ${inc.length === 1 ? "it is" : "the first is"} shown in detail below.` : ""}`, cards: [{ t: "list", kind: "attention" }, ...inc.slice(0, 1).map((r) => ({ t: "incident", id: r.id }))] };
    }
    if (/resolved|closed|fixed|recover/.test(t)) {
      const r = App.triage().resolved;
      return r.length ? { text: `${r.length} incidents were resolved in the last 7 days. The newest is first.`, cards: [{ t: "list", kind: "resolved" }] } : { text: "No incidents were resolved in the last 7 days.", cards: [] };
    }
    if (/incident|open|active|outage|down|sev\d?/.test(t)) {
      const o = d.incidents.filter((i) => i.status !== "Resolved");
      if (!o.length) return { text: "No incidents are open.", cards: [{ t: "list", kind: "resolved" }] };
      return { text: `${o.length === 1 ? "One incident is" : `${o.length} incidents are`} open.`, cards: [...o.slice(0, 2).map((i) => ({ t: "incident", id: i.id })), ...(o.length > 2 ? [{ t: "list", kind: "incidents", ids: o.slice(2).map((i) => i.id) }] : [])] };
    }
    if (/test|failing|suite|\bci\b/.test(t)) {
      const f = App.allTests().filter((x) => x.status === "failed");
      return f.length ? { text: `${f.length} tests are failing. Each one shows its service, when it last ran, and the suggested fix.`, cards: [{ t: "list", kind: "tests" }, { t: "test", id: f[0].id }] } : { text: "All tests passed in the latest runs.", cards: [] };
    }
    if (/model|drift|recall|psi|challenger|champion|promot|accuracy|calibrat|camera/.test(t)) {
      const m = d.models;
      const bad = m.checks.filter((c) => c.status !== "ok");
      const reco = d.recommendations.find((r) => r.link === "models");
      return { text: `Model ${m.champion} is in production with ${bad.length} ${bad.length === 1 ? "check" : "checks"} outside or near the limit.${reco ? ` Recommended: ${reco.title}.` : ""}`, cards: [{ t: "model" }] };
    }
    if (/deploy|release|rollback|canary/.test(t)) {
      return { text: `These are the latest deployments. Change failure rate is ${(d.dora.change_failure_rate * 100).toFixed(1)}%.`, cards: [{ t: "list", kind: "deployments" }] };
    }
    if (/change|config|flag|commit|last 24|yesterday|recent/.test(t)) {
      const since = App.nowMs() - 24 * 3600e3;
      const n = d.changes.filter((x) => App.ms(x.time) >= since).length;
      return { text: n ? `${n} ${n === 1 ? "change" : "changes"} shipped in the last 24 hours.` : "No changes shipped in the last 24 hours. These are the latest ones.", cards: [{ t: "list", kind: "changes" }] };
    }
    if (/mttr|mttd|restore|detect|kpi|dora|availability|budget|slo|noise|alert/.test(t)) {
      const k = d.kpis;
      return { text: `Availability over 7 days is ${k.availability}% against a ${k.slo}% SLO, with ${(k.error_budget_remaining * 100).toFixed(1)}% of the error budget left.`, cards: [{ t: "kpis" }] };
    }
    const named = SVC_WORDS.find(([re]) => re.test(t));
    if (named && d.services.some((s) => s.id === named[1])) {
      const s = d.services.find((x) => x.id === named[1]);
      return { text: `${s.name} is ${s.status.toLowerCase()}.${s.note ? ` ${s.note}` : ""}`, cards: [{ t: "service", id: s.id }] };
    }
    if (/service|health|status|latency|error/.test(t)) {
      const bad = d.services.filter((s) => s.status !== "Healthy");
      return { text: bad.length ? `${bad.length} of ${d.services.length} services are not healthy: ${bad.map((s) => `${s.name} (${s.status})`).join(", ")}.` : `All ${d.services.length} services are healthy.`, cards: [{ t: "list", kind: "services" }] };
    }
    if (/runbook/.test(t)) return { text: `There are ${d.runbooks.length} runbooks. Drafts need approval before agents suggest them.`, cards: [{ t: "list", kind: "runbooks" }] };
    if (/problem|recurring|re-?index/.test(t)) return { text: "Problem records group incidents that keep coming back.", cards: [{ t: "list", kind: "problems" }] };
    if (/recommend|next|should|action/.test(t)) return { text: `Recommended next actions:\n${d.recommendations.map((r, n) => `${n + 1}. **${r.title}** (${r.impact} impact, ${r.source}): ${r.detail}`).join("\n")}`, cards: [] };
    if (/agent|token|cost|llm/.test(t)) return { text: `Agents over 30 days:\n${d.agents.map((a) => `- **${a.name}**: ${a.llm_calls_30d} LLM calls, ${a.avg_tokens} tokens on average, $${a.cost_30d}`).join("\n")}`, cards: [] };
    return { text: "I answer from the dashboard data about incidents, services, models, deployments, changes, tests and runbooks. Try asking what needs attention, or name a record such as INC-2050.", cards: [] };
  };

  /* Cards for a live answer: the records the model mentioned, in order, plus
     the list the question asked for. The model writes the summary; the cards
     come from the dashboard data, so their numbers are always the real ones. */
  const cardsFor = (q, reply) => {
    const ids = [...new Set(String(reply || "").match(/\b(INC-\d{4}|CHG-\d{4}|DEP-\d{4}|RB-\d{3}|PRB-\d{4}|[FBMA]-\d{2})\b/g) || [])];
    const intent = offline(q).cards;
    if (!ids.length) return intent;
    const out = intent.filter((c) => c.t === "list" || c.t === "model" || c.t === "kpis" || c.t === "service").slice(0, 1);
    const inc = ids.filter((id) => id.startsWith("INC-") && App.incident(id));
    inc.slice(0, 2).forEach((id) => out.push({ t: "incident", id }));
    if (inc.length > 2) out.push({ t: "list", kind: "incidents", ids: inc.slice(2) });
    const group = (re, one, many) => {
      const list = ids.filter((id) => re.test(id));
      if (list.length === 1) out.push({ t: one, id: list[0] });
      else if (list.length > 1 && many) out.push({ t: "list", kind: many, ids: list });
    };
    group(/^CHG-/, "change", "changes");
    group(/^DEP-/, "deployment", "deployments");
    group(/^[FBMA]-\d{2}$/, "test", null);
    group(/^PRB-/, "problem", null);
    group(/^RB-/, "runbook", null);
    const seen = new Set();
    return out.filter((c) => { const k = `${c.t}:${c.id || c.kind}:${(c.ids || []).join(",")}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 4);
  };

  /* ---------------------------------------------------------- rendering */
  const hideSlash = () => { if (el.slash) el.slash.hidden = true; st.slashFiltered = []; };
  const updateSlash = () => {
    if (!el.input || !el.slash) return;
    const m = el.input.value.match(/^(\/[a-zA-Z0-9_-]*)$/);
    if (!m) { hideSlash(); return; }
    const prefix = m[1].toLowerCase();
    const list = slashItems().filter((x) => x.cmd.startsWith(prefix) || x.agent.toLowerCase().includes(prefix.slice(1)));
    if (!list.length) { hideSlash(); return; }
    st.slashFiltered = list;
    st.slashSel = Math.min(st.slashSel, list.length - 1);
    el.slash.hidden = false;
    el.slashList.innerHTML = list.map((x, i) => `<button type="button" class="slash-item" data-si="${i}" aria-selected="${i === st.slashSel}">
      <span class="slash-cmd">${esc(x.cmd)}</span>
      <span class="slash-desc">${esc(x.desc)}</span>
      <span class="slash-agent">${esc(x.agent)}</span>
    </button>`).join("");
  };
  const applySlash = (idx) => {
    const it = st.slashFiltered[idx];
    if (!it) return;
    el.input.value = `${it.cmd} `;
    hideSlash();
    el.input.focus();
  };

  const renderLog = (keep) => {
    if (!el.log) return;
    const prevTop = el.log.scrollTop;
    if (!messages.length) {
      el.log.innerHTML = `<div class="chat-empty">
        <div class="chat-welcome">
          <span class="chat-welcome-ico">${App.icon("spark")}</span>
          <h3>How can I help?</h3>
          <p>Ask about service health, incidents, or type <code>/</code> to target an agent.</p>
        </div>
        <div class="chat-prompts">${PROMPTS.map((p) => `<button type="button" class="chat-chip" data-prompt="${esc(p.text)}">${p.cmd ? `<span class="chat-cmd-tag">${esc(p.cmd)}</span>` : ""}<span class="chat-chip-lbl">${esc(p.label)}</span><span class="chat-chip-go" aria-hidden="true">${App.icon("next")}</span></button>`).join("")}</div></div>`;
      return;
    }
    el.log.innerHTML = messages.map((m) => {
      if (m.role === "user") return `<div class="chat-msg user"><div class="chat-bubble">${esc(m.content).replace(/\n/g, "<br>")}</div></div>`;
      const routePill = m.routed_agent ? `<span class="chat-route-pill">${esc(m.routed_agent)}</span>` : "";
      const pdfCard = m.pdf_url ? `<div class="chat-pdf-card"><div class="chat-pdf-info"><b>PDF Report Ready</b><span class="mono">${esc(m.pdf_filename || "report.pdf")}</span></div><a class="chat-pdf-btn" href="${esc(m.pdf_url)}" target="_blank" download>${App.icon("download")}<span>Download</span></a></div>` : "";
      return `<div class="chat-msg assistant${m.error ? " error" : ""}"><div class="ans"><div class="ans-text">${md(m.content)}${pdfCard}</div>${(m.cards || []).map(renderCard).join("")}</div>${routePill ? `<div class="chat-meta">${routePill}</div>` : ""}</div>`;
    }).join("")
      + (st.busy ? '<div class="chat-msg assistant"><div class="ans"><span class="chat-typing" aria-label="Thinking"><i></i><i></i><i></i></span></div></div>' : "");
    App.mountCharts(el.log);
    if (keep === true) { el.log.scrollTop = prevTop; return; }
    const users = el.log.querySelectorAll(".chat-msg.user");
    const last = users[users.length - 1];
    el.log.scrollTop = last ? Math.max(0, last.offsetTop - 12) : el.log.scrollHeight;
  };

  const renderMode = () => {};

  /* ------------------------------------------------------- live answers */
  const call = (path, opts) => fetch(`${API}${path}`, opts);
  const probe = async () => {
    st.checked = true;
    try {
      const r = await call("/api/health", { signal: AbortSignal.timeout(2500) });
      const j = await r.json();
      st.mode = j.live ? "live" : "offline";
      st.model = j.model || "DeepSeek";
    } catch (e) {
      st.mode = "offline";
    }
    renderMode();
  };

  /* Compact plain-text snapshot of the dashboard for the model. Every line
     leads with the service and the time, the way answers should. */
  const context = () => {
    const d = App.data;
    const H = App.health;
    const L = [];
    const k = d.kpis;
    const when = (iso) => `${App.fmt.dateTime(iso)} UTC`;
    L.push(`Now: ${when(d.meta.now)}. Agents live since ${App.fmt.date(d.meta.agents_live_at)}.`);
    L.push(`KPIs: availability 7d ${k.availability}% (SLO ${k.slo}%), error budget left ${(k.error_budget_remaining * 100).toFixed(1)}%, MTTD ${k.mttd_agents_min} min (manual ${k.mttd_manual_min}), MTTR ${k.mttr_agents_min} min (manual ${k.mttr_manual_min}), alerts ${k.raw_alerts_30d} -> ${k.incidents_30d} incidents in 30 days, top-1 root cause ${(k.agent_top1 * 100).toFixed(1)}%, tokens per incident ${k.tokens_per_incident}.`);
    L.push(`DORA: ${d.dora.deploys} deploys, ${d.dora.failed_deploys} failed, change failure rate ${(d.dora.change_failure_rate * 100).toFixed(1)}%, lead time ${d.dora.lead_time_h} h.`);
    L.push("Services:");
    for (const s of d.services) {
      const m = H.model(s);
      L.push(`- ${s.name} (${s.id}, ${s.kind}, ${s.stack}): ${s.status}. Availability ${s.availability_7d}% vs ${s.slo_availability}% (${H.avail(s).label}); p95 ${s.now.p95} ms vs ${s.slo_p95_ms} ms; errors ${s.now.err}%; ${s.now.rps} req/s${m ? `; model quality ${m.label}` : ""}${s.note ? `; note: ${s.note}` : ""}. Agent ${App.agentName(s.agent)}, owner ${s.owner}.`);
    }
    const tri = App.triage();
    L.push("Needs attention, in priority order:");
    for (const r of tri.attention) L.push(`- ${names(r.svcs) || "All services"}, ${when(r.t)}: ${r.title} [${r.label}]: ${r.meta}`);
    L.push("Incidents, newest first:");
    for (const i of d.incidents.slice(0, 14)) L.push(`- ${names(i.services)}, started ${when(i.started)}: ${i.id} ${i.severity} ${i.status}: ${i.title}. Cause (${i.cause_type}): ${i.cause}. Fix: ${i.fix}.${i.change_id ? ` Change ${i.change_id}.` : ""}${i.runbook ? ` Runbook ${i.runbook}.` : ""} Detected in ${i.mttd_min} min, ${i.mttr_min == null ? "still open" : `restored in ${i.mttr_min} min at ${when(i.resolved)}`}, handled by ${i.handled_by}.`);
    L.push("Recent changes, newest first:");
    for (const c of d.changes.slice(-10).reverse()) L.push(`- ${App.serviceName(c.service)}, ${when(c.time)}: ${c.id} ${c.type}: ${c.title} (${c.from} -> ${c.to}) by ${c.author}, outcome ${c.outcome}${c.incident ? `, incident ${c.incident}` : ""}.`);
    L.push("Recent deployments, newest first:");
    for (const x of d.deployments.slice(-6).reverse()) L.push(`- ${App.serviceName(x.service)}, ${when(x.started)}: ${x.id} ${x.from} -> ${x.to} (${x.strategy}): ${x.verdict}, ${x.action}${x.incident ? `, incident ${x.incident}` : ""}.`);
    const mo = d.models;
    L.push(`Model on Inference Service, checked ${when(d.meta.now)}: champion ${mo.champion}, challenger ${mo.challenger}. Checks: ${mo.checks.map((c) => `${c.metric} ${c.observed} (limit ${c.op} ${c.value}) ${c.status}`).join("; ")}.`);
    L.push(`Live macro: ${JSON.stringify(mo.live.macro)}. Challenger on new-camera images: ${JSON.stringify(mo.challenger_new_camera.macro)}.`);
    L.push(`Versions: ${mo.versions.map((v) => `${v.version} ${v.stage}, registered ${when(v.registered)}, gate ${v.gate}${v.note ? ` (${v.note})` : ""}`).join("; ")}.`);
    L.push(`Problems: ${d.problems.map((p) => `${p.id} ${p.status}, opened ${when(p.opened)}: ${p.title}, ${p.incidents.length} incidents, owner ${p.owner}, fix ${p.fix}`).join("; ")}.`);
    L.push(`Recommendations: ${d.recommendations.map((r, n) => `${n + 1}. ${r.title} (${r.impact} impact, ${r.source}): ${r.detail}`).join(" ")}`);
    L.push("Tests not passing:");
    for (const s of d.test_suites) {
      const sv = suiteService(s);
      for (const t of s.tests.filter((x) => x.status !== "passed")) L.push(`- ${sv ? App.serviceName(sv) : s.name}, last run ${when(s.last_run)}: ${t.id} ${t.status} in ${s.name} (${s.commit}): ${t.name}.${t.error ? ` Error: ${t.error}.` : ""}${t.suggestion ? ` Suggestion: ${t.suggestion}.` : ""}`);
    }
    L.push(`Runbooks: ${d.runbooks.map((r) => `${r.id} ${r.title} (${r.status}, v${r.version}, updated ${when(r.updated)}, used ${r.uses} times, success ${Math.round((r.success_rate || 0) * 100)}%)`).join("; ")}.`);
    L.push(`Agents: ${d.agents.map((a) => `${a.name} (${a.kind}, ${a.tier} tier, ${a.llm_calls_30d} LLM calls, ${a.avg_tokens} avg tokens, $${a.cost_30d})`).join("; ")}.`);
    L.push(`Scenario evaluation: ${d.evaluation.runs} runs, top-1 ${d.evaluation.top1}, top-3 ${d.evaluation.top3}, false blame ${d.evaluation.false_blame}.`);
    return L.join("\n");
  };

  /* ------------------------------------------------ incident decisions */
  const buildReport = async (id) => {
    const dec = (decisions[id] = decisions[id] || {});
    dec.pdf_busy = true;
    dec.pdf_err = "";
    saveDec();
    renderLog(true);
    try {
      const r = await call("/api/reports/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: `Incident ${id} - action report`, scope: id, incident_id: id, thread_id: threadId, include_qa: true }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.detail || `HTTP ${r.status}`);
      dec.pdf_url = j.url;
      dec.pdf_filename = j.filename;
    } catch (e) {
      dec.pdf_err = e.message || "Report failed";
    }
    dec.pdf_busy = false;
    saveDec();
    renderLog(true);
  };

  const incAction = async (kind, id) => {
    const dec = (decisions[id] = decisions[id] || {});
    if (dec.busy) return;
    if (kind === "report") { await buildReport(id); return; }
    if (kind === "reject-open") {
      dec.kind = "rejecting";
      dec.err = "";
      saveDec();
      renderLog(true);
      const ta = el.log.querySelector(`[data-ia-reason="${id}"]`);
      if (ta) ta.focus();
      return;
    }
    if (kind === "reject-cancel") { dec.kind = ""; dec.err = ""; saveDec(); renderLog(true); return; }
    if (kind === "approve") {
      const i = App.incident(id);
      if (!i) return;
      dec.busy = true;
      dec.err = "";
      saveDec();
      renderLog(true);
      try {
        await App.live.approveIncident(id, i.proposed_action);
        dec.kind = "approved";
        dec.at = new Date().toISOString();
      } catch (e) {
        dec.err = e.message || "Approval failed";
        dec.busy = false;
        saveDec();
        renderLog(true);
        return;
      }
      dec.busy = false;
      saveDec();
      renderLog(true);
      await buildReport(id);
      return;
    }
    if (kind === "reject-confirm") {
      const reason = (dec.draft || "").trim();
      if (reason.length < 3) { dec.err = "Enter a reason (at least 3 characters)."; saveDec(); renderLog(true); return; }
      dec.busy = true;
      dec.err = "";
      saveDec();
      renderLog(true);
      try {
        await App.live.declineIncident(id, reason);
        dec.kind = "rejected";
        dec.reason = reason;
      } catch (e) {
        dec.err = e.message || "Rejection failed";
        dec.busy = false;
        saveDec();
        renderLog(true);
        return;
      }
      dec.busy = false;
      saveDec();
      renderLog(true);
      await buildReport(id);
    }
  };

  /* ------------------------------------------------------------ sending */
  const send = async (text) => {
    const q = String(text || "").trim();
    if (!q || st.busy) return;
    hideSlash();
    messages.push({ role: "user", content: q });
    save();
    el.input.value = "";
    el.input.style.height = "";
    if (!st.checked) await probe();
    st.busy = true;
    el.send.disabled = true;
    renderLog();
    const t0 = performance.now();
    try {
      const r = await call("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: q, thread_id: threadId, view: App.current || "overview" }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.detail || j.error || `HTTP ${r.status}`);
      messages.push({
        role: "assistant",
        content: j.reply,
        routed_agent: j.routed_agent || "",
        tools: j.tools_used || [],
        pdf_url: j.pdf_url || null,
        pdf_filename: j.pdf_filename || null,
        cards: j.pdf_url ? [] : cardsFor(q, j.reply),
        meta: "",
      });
    } catch (e) {
      const a = offline(q);
      messages.push({ role: "assistant", content: a.text, cards: a.cards, meta: `Live LangGraph unavailable (${e.message}). Answered from live dashboard state.` });
      st.mode = "offline";
      renderMode();
    } finally {
      st.busy = false;
      el.send.disabled = !el.input.value.trim();
      save();
      renderLog();
      el.input.focus();
    }
  };

  /* ------------------------------------------------------ open and close */
  const setExpanded = (on) => {
    st.expanded = on;
    el.panel.classList.toggle("expanded", on);
    el.size.innerHTML = svg(on ? ICON.collapse : ICON.expand);
    el.size.setAttribute("aria-label", on ? "Make the chat smaller" : "Make the chat bigger");
    el.size.dataset.tip = on ? "Smaller" : "Bigger";
    // Charts redraw at the new width once the panel has resized.
    if (st.open) setTimeout(renderLog, 240);
  };
  const open = () => {
    st.open = true;
    document.body.classList.add("ai-open");
    el.panel.hidden = false;
    requestAnimationFrame(() => el.panel.classList.add("on"));
    el.launcher.classList.add("away");
    el.launcher.setAttribute("aria-expanded", "true");
    renderLog();
    if (!st.checked) probe();
    setTimeout(() => el.input.focus(), 60);
  };
  const close = () => {
    if (!st.open) return;
    st.open = false;
    document.body.classList.remove("ai-open");
    el.panel.classList.remove("on");
    el.launcher.classList.remove("away");
    el.launcher.setAttribute("aria-expanded", "false");
    setTimeout(() => { if (!st.open) el.panel.hidden = true; }, 180);
  };

  const mount = () => {
    if (el.panel) return;
    const launcher = document.createElement("button");
    launcher.type = "button";
    launcher.className = "chat-launcher";
    launcher.setAttribute("aria-label", "Ask AIOps, Ctrl J");
    launcher.setAttribute("aria-expanded", "false");
    launcher.innerHTML = `${App.icon("spark")}<span>Ask AIOps</span>`;
    const panel = document.createElement("section");
    panel.className = "chat";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "AIOps Assistant");
    panel.innerHTML = `<header class="chat-head">
        <div class="chat-id"><span class="chat-avatar">${App.icon("spark")}</span><div class="chat-title">AIOps Assistant</div></div>
        <div class="chat-actions">
          <button type="button" class="chat-clear-btn" data-chat="new" aria-label="Clear conversation">Clear</button>
          <button type="button" class="chat-btn" data-chat="size" data-tip-anchor></button>
          <button type="button" class="chat-btn" data-chat="close" aria-label="Close, Esc" data-tip="Close (Esc)" data-tip-anchor>${svg(ICON.close)}</button>
        </div></header>
      <div class="chat-log" aria-live="polite"></div>
      <div class="chat-compose">
        <div class="slash-pop" id="ch-slash-pop" hidden>
          <div class="slash-head"><span>Services &amp; Agents</span><span>↑↓ · Enter</span></div>
          <div class="slash-list" id="ch-slash-list"></div>
        </div>
        <form class="chat-form">
          <div class="chat-input-box">
            <textarea rows="1" placeholder="Ask anything, or type / for services…" aria-label="Message AIOps Assistant"></textarea>
            <button type="submit" class="chat-send" aria-label="Send message">${svg(ICON.send)}</button>
          </div>
        </form>
      </div>`;
    const fade = document.createElement("div");
    fade.className = "chat-bottom-fade";
    fade.setAttribute("aria-hidden", "true");
    document.body.append(fade, launcher, panel);
    el = { launcher, panel, log: App.$(".chat-log", panel), input: App.$("textarea", panel), send: App.$(".chat-send", panel), size: App.$('[data-chat="size"]', panel), slash: App.$("#ch-slash-pop", panel), slashList: App.$("#ch-slash-list", panel) };
    setExpanded(false);

    const syncSendState = () => { if (el.send && !st.busy) el.send.disabled = !el.input.value.trim(); };
    syncSendState();

    launcher.addEventListener("click", open);
    el.size.addEventListener("click", () => setExpanded(!st.expanded));
    App.$('[data-chat="close"]', panel).addEventListener("click", close);
    App.$('[data-chat="new"]', panel).addEventListener("click", () => {
      threadId = `t_${Date.now()}`;
      try { localStorage.setItem(THREAD_KEY, threadId); } catch (e) { /* ignore */ }
      messages = []; decisions = {}; save(); saveDec(); renderLog(); syncSendState(); el.input.focus();
    });
    App.$("form", panel).addEventListener("submit", (e) => { e.preventDefault(); send(el.input.value); syncSendState(); });
    el.input.addEventListener("keydown", (e) => {
      if (el.slash && !el.slash.hidden && st.slashFiltered.length) {
        if (e.key === "ArrowDown") { e.preventDefault(); st.slashSel = (st.slashSel + 1) % st.slashFiltered.length; updateSlash(); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); st.slashSel = (st.slashSel - 1 + st.slashFiltered.length) % st.slashFiltered.length; updateSlash(); return; }
        if (e.key === "Tab" || e.key === "Enter") { e.preventDefault(); applySlash(st.slashSel); syncSendState(); return; }
        if (e.key === "Escape") { e.preventDefault(); hideSlash(); return; }
      }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(el.input.value); syncSendState(); }
    });
    el.input.addEventListener("input", () => {
      el.input.style.height = "auto";
      el.input.style.height = `${Math.min(120, Math.max(24, el.input.scrollHeight))}px`;
      st.slashSel = 0;
      updateSlash();
      syncSendState();
    });
    el.slashList.addEventListener("click", (e) => {
      const it = e.target.closest("[data-si]");
      if (it) { applySlash(+it.dataset.si); syncSendState(); }
    });
    el.log.addEventListener("input", (e) => {
      const ta = e.target.closest("[data-ia-reason]");
      if (!ta) return;
      const d = (decisions[ta.dataset.iaReason] = decisions[ta.dataset.iaReason] || {});
      d.draft = ta.value;
      if (d.err) { d.err = ""; const er = ta.parentElement.querySelector(".ans-err"); if (er) er.remove(); }
      saveDec();
    });
    el.log.addEventListener("click", (e) => {
      const ia = e.target.closest("[data-ia]");
      if (ia) { e.preventDefault(); incAction(ia.dataset.ia, ia.dataset.id); return; }
      const chip = e.target.closest("[data-prompt]");
      if (chip) { send(chip.dataset.prompt); return; }
      // Opening a record from an answer: get out of the way, keep the conversation.
      if (e.target.closest("[data-action]")) setTimeout(close, 0);
    });
    // Outside click minimizes the compact panel; the expanded panel stays until closed.
    document.addEventListener("pointerdown", (e) => {
      if (!st.open || st.expanded) return;
      if (panel.contains(e.target) || launcher.contains(e.target)) return;
      if (e.target.closest(".drawer, .modal, .palette, .tt, .scrim")) return;
      close();
    });
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") { e.preventDefault(); if (st.open) close(); else open(); return; }
      if (e.key === "Escape" && st.open && (panel.contains(document.activeElement) || !document.querySelector(".drawer.on, .modal.on, .palette.on"))) {
        close();
        launcher.focus();
      }
    });
  };

  return { mount, open, close, send, offline, cardsFor, context, get state() { return st; }, get threadId() { return threadId; } };
})();
