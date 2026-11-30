/* Agent orchestration diagram.
   Hover a node: its inputs and outputs stay lit, everything else fades and blurs.
   Click a node: a popup explains it. Play (top right): walks through a workflow. */

App.orch = (() => {
  const W = 1280;
  const H = 828;
  const TOP = 80;

  const ZONES = {
    "z-target": { x: 136, y: 96, w: 300, h: 524 },
    "z-obs": { x: 476, y: 96, w: 160, h: 524 },
    "z-orch": { x: 676, y: 96, w: 420, h: 680 },
    "z-domain": { x: 696, y: 142, w: 380, h: 148 },
    "z-capability": { x: 696, y: 470, w: 380, h: 162, tagBottom: true },
    "z-ops": { x: 1136, y: 96, w: 120, h: 680 },
  };
  const POS = {
    users: [64, 190], cicd: [64, 360],
    "web-frontend": [216, 190], "backend-api": [356, 190],
    "mlops-inference": [356, 360], "model-registry": [356, 530],
    "otel-collector": [556, 190], "telemetry-store": [556, 360], "change-log": [556, 530],
    "frontend-agent": [746, 212], "backend-agent": [886, 212], "ml-agent": [1026, 212],
    orchestrator: [886, 375],
    "incident-correlation": [746, 538], "change-correlation": [886, 538], "runbook-intelligence": [1026, 538],
    "knowledge-store": [816, 700], "llm-gateway": [956, 700],
    "command-center": [1196, 190], engineer: [1196, 460], "action-runner": [1196, 700],
  };
  // One colour per group, like a cloud architecture diagram.
  const ZONE_COLOR = { "z-target": "#3b82f6", "z-obs": "#14b8a6", "z-orch": "#d946ef", "z-domain": "#8b5cf6", "z-capability": "#f59e0b", "z-ops": "#22c55e" };
  const SOURCE_COLOR = "#06b6d4";
  const colorOf = (n) => (n.zone ? ZONE_COLOR[n.zone] : SOURCE_COLOR);
  const GROUPS = [
    ["sources", "Sources", SOURCE_COLOR], ["z-target", "Target product", ZONE_COLOR["z-target"]], ["z-obs", "Observability", ZONE_COLOR["z-obs"]],
    ["z-domain", "Domain agents", ZONE_COLOR["z-domain"]], ["z-orch", "Orchestration", ZONE_COLOR["z-orch"]], ["z-capability", "Capability agents", ZONE_COLOR["z-capability"]], ["z-ops", "Operations", ZONE_COLOR["z-ops"]],
  ];
  // Each step belongs to a phase, coloured so the story reads at a glance.
  const PHASES = [
    ["detect", "Detected", "#ef4444", /alert|signals move|incident opened|anomal|fires|breach|spike/i],
    ["resolve", "Resolved", "#22c55e", /remediat|\bact\b|rollback|learn|recover|resolv|fix|restor/i],
    ["inform", "Informed", "#a855f7", /notify|teams|card|approv|inform/i],
    ["investigate", "Investigated", "#f59e0b", /correlat|agents report|gather|evidence|watch|suspect/i],
    ["run", "Running", "#3b82f6", /.*/],
  ];
  const phaseOf = (step) => PHASES.find((p) => p[3].test(step.title));
  const TWO_LINE = { "incident-correlation": ["Incident", "Correlation"], "change-correlation": ["Change", "Correlation"], "runbook-intelligence": ["Runbook", "Intelligence"] };
  const PATHS = {
    "e-users-fe": [[90, 190], [188, 190]],
    "e-fe-api": [[242, 190], [328, 190]],
    "e-api-inf": [[356, 258], [356, 332]],
    "e-api-db": [[326, 258], [326, 292], [216, 292], [216, 332]],
    "e-inf-reg": [[356, 428], [356, 502]],
    "e-flags-inf": [[242, 530], [286, 530], [286, 360], [328, 360]],
    "e-cicd-target": [[90, 360], [131, 360]],
    "e-scen-target": [[90, 530], [131, 530]],
    "e-target-otel": [[441, 190], [528, 190]],
    "e-target-chg": [[441, 530], [528, 530]],
    "e-otel-store": [[556, 258], [556, 332]],
    "e-store-domain": [[584, 350], [646, 350], [646, 212], [691, 212]],
    "e-store-orch": [[584, 372], [853, 372]],
    "e-chg-orch": [[584, 530], [656, 530], [656, 392], [857, 392]],
    "e-fea-orch": [[746, 278], [746, 312], [862, 312], [862, 343]],
    "e-bea-orch": [[886, 278], [886, 341]],
    "e-mla-orch": [[1026, 278], [1026, 312], [910, 312], [910, 343]],
    "e-orch-ic": [[862, 450], [862, 486], [746, 486], [746, 510]],
    "e-orch-cc": [[886, 450], [886, 510]],
    "e-orch-ri": [[910, 450], [910, 486], [1026, 486], [1026, 510]],
    "e-cap-llm": [[956, 637], [956, 672]],
    "e-ks-cap": [[816, 672], [816, 637]],
    "e-orch-cmd": [[916, 362], [1086, 362], [1086, 190], [1168, 190]],
    "e-cmd-eng": [[1196, 258], [1196, 432]],
    "e-eng-runner": [[1196, 526], [1196, 672]],
    "e-runner-target": [[1222, 700], [1268, 700], [1268, 800], [286, 800], [286, 625]],
  };

  let topo = null;
  let byId = {};
  let edgesById = {};
  let root = null;
  let svg = null;
  let player = { steps: [], i: 0, playing: false, timer: null, flow: "lifecycle", active: false };
  let hovering = false;

  const parentsOf = (id) => {
    const out = [];
    const n = byId[id];
    let z = n && n.zone;
    while (z) { out.push(z); z = byId[z] && byId[z].parent; }
    return out;
  };
  const membersOf = (zoneId) => topo.nodes.filter((n) => parentsOf(n.id).includes(zoneId)).map((n) => n.id);

  /* --------------------------------------------------------------- render */
  const roundedPath = (pts, r = 10) => {
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[i + 1];
      const d1 = Math.hypot(x1 - x0, y1 - y0);
      const d2 = Math.hypot(x2 - x1, y2 - y1);
      const rr = Math.min(r, d1 / 2, d2 / 2);
      const ax = x1 - ((x1 - x0) / d1) * rr;
      const ay = y1 - ((y1 - y0) / d1) * rr;
      const bx = x1 + ((x2 - x1) / d2) * rr;
      const by = y1 + ((y2 - y1) / d2) * rr;
      d += `L${ax.toFixed(1)},${ay.toFixed(1)}Q${x1},${y1} ${bx.toFixed(1)},${by.toFixed(1)}`;
    }
    const last = pts[pts.length - 1];
    return `${d}L${last[0]},${last[1]}`;
  };
  const chevron = (a, b) => {
    const dx = Math.sign(b[0] - a[0]);
    const dy = Math.sign(b[1] - a[1]);
    const [x, y] = b;
    const s = 6;
    if (dx) return `M${x - dx * s},${y - s}L${x},${y}L${x - dx * s},${y + s}`;
    return `M${x - s},${y - dy * s}L${x},${y}L${x + s},${y - dy * s}`;
  };

  const nodeShape = (n) => {
    const [cx, cy] = POS[n.id];
    if (n.kind === "hub") return `<circle class="ring" cx="${cx}" cy="${cy}" r="36"/><circle class="disc" cx="${cx}" cy="${cy}" r="30"/>`;
    if (n.kind === "agent") return `<rect class="disc" x="${cx - 24}" y="${cy - 24}" width="48" height="48" rx="14"/>`;
    return `<circle class="disc" cx="${cx}" cy="${cy}" r="24"/>`;
  };
  const radius = (n) => (n.kind === "hub" ? 30 : 24);

  const statusFor = (n) => {
    const d = App.data;
    if (!d) return null;
    const svc = d.services.find((s) => s.id === n.id);
    if (svc && svc.status !== "Healthy") return `${svc.status}: ${svc.note || "active incident"}`;
    if (n.id === "ml-agent" && d.kpis.active_incidents.length) return `Reporting drift on inference (${d.kpis.active_incidents[0]})`;
    return null;
  };

  const render = () => {
    const parts = [];
    // zones (outer first, then sub-zones)
    for (const z of topo.zones) {
      const g = ZONES[z.id];
      const sub = !!z.parent;
      const tw = z.label.length * 7.1 + 18;
      const ty = g.tagBottom ? g.y + g.h - 30 : g.y + 12;
      parts.push(`<g class="zone ${sub ? "sub" : ""}" data-id="${z.id}" style="--zc:${ZONE_COLOR[z.id] || "#888"}">
        <rect class="frame" x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="${sub ? 12 : 16}"/>
        <rect class="tag-box" x="${g.x + 12}" y="${ty}" width="${tw.toFixed(0)}" height="20" rx="4"/>
        <text class="tag-text" x="${g.x + 21}" y="${ty + 14}">${App.esc(z.label)}</text></g>`);
    }
    // edges
    for (const e of topo.edges) {
      const pts = PATHS[e.id];
      if (!pts) continue;
      const d = roundedPath(pts);
      const n = pts.length;
      let heads = `<path class="head" d="${chevron(pts[n - 2], pts[n - 1])}"/>`;
      if (e.both) heads += `<path class="head" d="${chevron(pts[1], pts[0])}"/>`;
      parts.push(`<g class="edge ${e.style === "dashed" ? "dashed" : ""} ${e.both ? "both" : ""}" data-id="${e.id}" tabindex="-1">
        <path class="hit" d="${d}"/><path class="base" d="${d}"/><path class="flow" d="${d}"/>${heads}</g>`);
    }
    // nodes
    for (const n of topo.nodes) {
      const [cx, cy] = POS[n.id];
      const r = radius(n);
      const status = statusFor(n);
      const nameY = cy + r + 20;
      const labels = TWO_LINE[n.id]
        ? `<text class="name" x="${cx}" y="${nameY}">${TWO_LINE[n.id][0]}</text><text class="name" x="${cx}" y="${nameY + 14}">${TWO_LINE[n.id][1]}</text>`
        : `<text class="name" x="${cx}" y="${nameY}">${App.esc(n.label)}</text><text class="sub" x="${cx}" y="${nameY + 16}">${App.esc(n.sub)}</text>`;
      const io = (cls, label, w) => `<g class="io ${cls}"><rect x="${cx + r - 6}" y="${cy - r - 14}" width="${w}" height="16" rx="8"/><text x="${cx + r - 6 + w / 2}" y="${cy - r - 2.5}">${label}</text></g>`;
      parts.push(`<g class="node ${n.kind}" data-id="${n.id}" data-group="${n.zone || "sources"}" style="--nc:${colorOf(n)}" tabindex="0" role="button" aria-label="${App.esc(n.label)}: ${App.esc(n.role)}">
        ${nodeShape(n)}
        <g class="icon" transform="translate(${cx - 12},${cy - 12})">${App.iconPaths[n.icon] || ""}</g>
        ${status ? `<circle class="status" cx="${cx + r * 0.72}" cy="${cy - r * 0.72}" r="5" stroke="var(--surface)" stroke-width="2"/>` : ""}
        ${labels}${io("io-in", "in", 26)}${io("io-out", "out", 32)}${io("io-both", "in/out", 46)}</g>`);
    }
    return `<svg viewBox="0 ${TOP} ${W} ${H - TOP}" role="group" aria-label="Agent orchestration diagram">${parts.join("")}</svg>`;
  };

  /* ---------------------------------------------------------- relations */
  const endpointNodes = (id) => (byId[id] && byId[id].isZone ? [id, ...membersOf(id)] : [id]);
  const touches = (edgeEnd, nodeId) => edgeEnd === nodeId || parentsOf(nodeId).includes(edgeEnd);

  const relations = (nodeId) => {
    const inputs = [];
    const outputs = [];
    for (const e of topo.edges) {
      const fromHit = touches(e.from, nodeId);
      const toHit = touches(e.to, nodeId);
      if (fromHit && !toHit) outputs.push(e);
      if (toHit && !fromHit) inputs.push(e);
    }
    return { inputs, outputs };
  };

  const clear = () => {
    root.classList.remove("focusing");
    App.$$(".lit,.self,.in,.out,.both-io", svg).forEach((x) => x.classList.remove("lit", "self", "in", "out", "both-io"));
    App.$$(".io", svg).forEach((x) => x.style.opacity = "");
  };
  const lightNode = (id, cls) => {
    const el = svg.querySelector(`.node[data-id="${id}"], .zone[data-id="${id}"]`);
    if (!el) return;
    el.classList.add("lit");
    if (cls) el.classList.add(cls);
  };
  const markIO = (id, dir) => {
    const el = svg.querySelector(`.node[data-id="${id}"]`);
    if (!el) return;
    const prev = el.dataset.io;
    const next = prev && prev !== dir ? "both" : dir;
    el.dataset.io = next;
    el.querySelectorAll(".io").forEach((g) => { g.style.opacity = g.classList.contains(next === "both" ? "io-both" : `io-${next}`) ? 1 : 0; });
  };

  const focusNode = (id) => {
    clear();
    App.$$(".node", svg).forEach((n) => delete n.dataset.io);
    root.classList.add("focusing");
    lightNode(id, "self");
    parentsOf(id).forEach((z) => lightNode(z));
    const { inputs, outputs } = relations(id);
    for (const e of inputs) {
      svg.querySelector(`.edge[data-id="${e.id}"]`).classList.add("lit");
      for (const n of endpointNodes(e.from)) { lightNode(n); if (!byId[n].isZone) markIO(n, e.both ? "both" : "in"); }
    }
    for (const e of outputs) {
      svg.querySelector(`.edge[data-id="${e.id}"]`).classList.add("lit");
      for (const n of endpointNodes(e.to)) { lightNode(n); if (!byId[n].isZone) markIO(n, e.both ? "both" : "out"); }
    }
  };
  const focusEdge = (id) => {
    clear();
    root.classList.add("focusing");
    const e = edgesById[id];
    svg.querySelector(`.edge[data-id="${id}"]`).classList.add("lit");
    for (const n of endpointNodes(e.from)) lightNode(n);
    for (const n of endpointNodes(e.to)) lightNode(n);
  };
  const focusStep = (step) => {
    clear();
    root.classList.add("focusing");
    for (const n of step.nodes) { lightNode(n); for (const z of parentsOf(n)) lightNode(z); }
    for (const e of step.edges) { const el = svg.querySelector(`.edge[data-id="${e}"]`); if (el) el.classList.add("lit"); }
  };
  const restore = () => {
    if (player.active && player.steps[player.i]) focusStep(player.steps[player.i]);
    else clear();
  };

  /* ------------------------------------------------------------ tooltips */
  const nodeTip = (id) => {
    const n = byId[id];
    const { inputs, outputs } = relations(id);
    const name = (x) => (byId[x] ? (byId[x].isZone ? byId[x].label.charAt(0) + byId[x].label.slice(1).toLowerCase() : byId[x].label) : x);
    const list = [
      ...inputs.slice(0, 4).map((e) => [e.both ? "Both" : "In", `${name(e.from)}: ${e.label}`]),
      ...outputs.slice(0, 4).map((e) => [e.both ? "Both" : "Out", `${name(e.to)}: ${e.label}`]),
    ];
    const status = statusFor(n);
    return App.tt({ head: kindLabel(n), title: n.label, text: [n.role].concat(status ? [`Now: ${status}`] : []), list, foot: "Click for full details" });
  };
  const edgeTip = (id) => {
    const e = edgesById[id];
    const name = (x) => (byId[x].isZone ? byId[x].label.charAt(0) + byId[x].label.slice(1).toLowerCase() : byId[x].label);
    return App.tt({ head: e.both ? "Two-way flow" : e.style === "dashed" ? "Configuration or feedback path" : "Data flow", title: `${name(e.from)} to ${name(e.to)}`, text: e.label });
  };
  const kindLabel = (n) => ({ hub: "Orchestrator", agent: n.zone === "z-domain" ? "Domain agent" : "Capability agent", service: "Service", store: "Data store", pipeline: "Pipeline", source: "Source", person: "Person", ui: "Interface", config: "Configuration" }[n.kind] || n.kind);

  /* ---------------------------------------------------------- node modal */
  const example = (id) => {
    const d = App.data;
    const inc = d.incidents.find((i) => i.scenario === "S1");
    const ch = d.changes.find((c) => c.incident === "INC-2047") || d.changes[0];
    switch (id) {
      case "frontend-agent": case "backend-agent": case "ml-agent": {
        const svcId = { "frontend-agent": "web-frontend", "backend-agent": "prediction-api", "ml-agent": "inference-service" }[id];
        const s = d.services.find((x) => x.id === svcId);
        const ev = (inc.evidence || []).filter((e) => e.service === svcId).slice(0, 3);
        return { title: id === "backend-agent" ? "Health card during INC-2047" : "Health card right now", code: JSON.stringify({
          agent: id, service: svcId, status: id === "backend-agent" ? "degraded" : s.status.toLowerCase(),
          now: s.now, slo: { availability: s.slo_availability, p95_ms: s.slo_p95_ms },
          evidence: id === "backend-agent" ? ev.map((e) => ({ id: e.id, signal: e.signal, baseline: +e.baseline.toFixed(3), now: +e.now.toFixed(3), since_min: e.since_min })) : [],
          note: s.note || undefined,
        }, null, 2) };
      }
      case "change-correlation": return { title: "Exact prompt for INC-2047 (about 450 tokens)", code: inc.prompts.change_correlation };
      case "incident-correlation": return { title: "Prompt for INC-2047", code: inc.prompts.incident_correlation };
      case "orchestrator": return { title: "The fixed path every incident follows", code: "triage -> gather health cards (parallel)\n       -> incident correlation || change correlation\n       -> merge -> propose action -> wait for approval\n       -> act -> verify recovery (5 min) -> learn (runbook)" };
      case "runbook-intelligence": { const rb = d.runbooks.find((r) => r.id === "RB-001"); return { title: `${rb.id} v${rb.version}: suggested edits`, code: rb.diff.map((x) => `${x.op === "add" ? "+" : "~"} ${x.text}`).join("\n") }; }
      case "change-log": return { title: "Change event from CHANGE.md front matter", code: JSON.stringify({ id: ch.id, ...ch.note.front_matter, time: ch.time }, null, 2) };
      case "telemetry-store": return { title: "Alert webhook payload", code: JSON.stringify({ rule: "api_p95_latency_slo", service: "prediction-api", state: "firing", value_ms: 2300, threshold_ms: 300, started: inc.detected, labels: { "service.version": "1.5.0" } }, null, 2) };
      case "otel-collector": return { title: "Resource attributes on every signal", code: JSON.stringify({ "service.name": "inference-service", "service.version": "0.10.2", "model.version": "2.1", "deployment.environment": "demo" }, null, 2) };
      case "model-registry": return { title: "Versions and gate results", code: d.models.versions.map((v) => `${v.version.padEnd(4)} ${v.stage.padEnd(24)} recall ${v.golden.macro.recall.toFixed(3)}  gate ${v.gate}`).join("\n") };
      case "teams": return { title: "Adaptive Card posted for INC-2047", code: `INC-2047  SEV2  ${inc.title}\n${inc.summary}\n\nEvidence\n${(inc.evidence || []).slice(0, 3).map((e) => `  ${e.id} ${e.signal}: ${App.fmt.value(e.baseline, e.unit)} -> ${App.fmt.value(e.now, e.unit)}`).join("\n")}\n\n[ Approve rollback ]  [ Wrong cause ]  [ Open dashboard ]` };
      case "action-runner": return { title: "Allowlist", code: "make deploy SERVICE=<service> VERSION=<previous>\nmlflow models set-alias vision champion <version>\nflagd set <flag> <previous value>\nterraform apply -var <name>=<previous value>\nmake db-failover TARGET=standby" };
      case "knowledge-store": return { title: "Tables", code: "incidents(id, fingerprint, embedding vector(384), ...)\nchanges(id, type, service, front_matter jsonb, ...)\nrunbooks(id, version, steps jsonb, status)\ncheckpoints(thread_id, step, state jsonb)" };
      case "llm-gateway": return { title: "Budget per call (tokens in / out)", code: "router              300 /  50  small\nservice chat        800 / 200  small\nincident corr.    1,500 / 300  large\nchange corr.      1,200 / 300  large\nmerge               800 / 200  small\nrunbook           2,000 / 600  large" };
      case "cicd": return { title: "Pipeline", code: "build -> unit + contract tests -> image -> canary 20%\n      -> validate CHANGE.md -> POST /changes -> deployment watch" };
      case "scenario-runner": return { title: "Scenarios", code: d.scenarios.map((s) => `${s.id}  ${s.title}`).join("\n") };
      default: return null;
    }
  };

  const liveFacts = (id) => {
    const d = App.data;
    const a = d.agents.find((x) => x.id === id);
    if (a) return [["Runs, 30 days", App.fmt.int(a.runs_30d)], ["LLM calls, 30 days", App.fmt.int(a.llm_calls_30d)], ["Average tokens per call", App.fmt.int(a.avg_tokens)], ["Median latency", App.fmt.ms(a.p50_latency_ms)], ["Estimated cost, 30 days", `$${a.cost_30d.toFixed(2)}`], ["Quality", a.quality]];
    const s = d.services.find((x) => x.id === id);
    if (s) return [["Status", s.status + (s.note ? ` (${s.note})` : "")], ["Availability, 7 days", `${s.availability_7d.toFixed(2)}% (SLO ${s.slo_availability}%)`], ["p95 latency now", `${App.fmt.int(s.now.p95)} ms (SLO ${s.slo_p95_ms} ms)`], ["Error rate now", App.fmt.pctv(s.now.err, 3)], ["Incidents, 30 days", s.incidents_30d], ["Changes, 30 days", s.changes_30d]];
    if (id === "change-log") return [["Changes, 30 days", d.changes.length], ["Notes complete", `${d.changes.filter((c) => c.note.complete).length} of ${d.changes.length}`], ["Linked to incidents", d.changes.filter((c) => c.incident).length]];
    if (id === "telemetry-store") return [["Raw alerts, 30 days", App.fmt.int(d.kpis.raw_alerts_30d)], ["Incidents opened", d.kpis.incidents_30d], ["Noise removed", App.fmt.pct(d.kpis.noise_reduction)]];
    if (id === "teams") return d.chat.map((c) => [c.command, `${App.fmt.dateTime(c.time)}, ${c.tokens} tokens`]);
    return null;
  };

  const openNode = (id) => {
    const n = byId[id];
    const { inputs, outputs } = relations(id);
    const name = (x) => (byId[x].isZone ? byId[x].label.charAt(0) + byId[x].label.slice(1).toLowerCase() : byId[x].label);
    const ioRows = (list, side) => (list.length ? `<table class="io-table"><tbody>${list.map((e) => `<tr><td>${App.esc(name(side === "in" ? e.from : e.to))}${e.both ? '<span class="tag">Two-way</span>' : ""}</td><td>${App.esc(e.label)}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">None</p>');
    const facts = liveFacts(id);
    const ex = example(id);
    const scenarios = App.data.scenarios.filter((s) => s.trace.some((st) => st.nodes.includes(id)));
    const body = `
      <p class="lead">${App.esc(n.role)}</p>
      <div class="section"><h3 class="section-title">What it does</h3><ul class="prose" style="padding-left:18px;margin:0">${n.duties.map((x) => `<li>${App.esc(x)}</li>`).join("")}</ul></div>
      <div class="grid section" style="gap:20px"><div class="c-6 keep"><h3 class="section-title">Inputs</h3>${ioRows(inputs, "in")}</div><div class="c-6 keep"><h3 class="section-title">Outputs</h3>${ioRows(outputs, "out")}</div></div>
      <div class="section"><h3 class="section-title">Built with</h3><dl class="kv"><dt>Technology</dt><dd>${App.esc(n.tech)}</dd><dt>On AWS</dt><dd>${App.esc(n.aws)}</dd></dl></div>
      ${facts ? `<div class="section"><h3 class="section-title">In this simulation</h3><dl class="kv">${facts.map(([k, v]) => `<dt>${App.esc(k)}</dt><dd class="num">${App.esc(v)}</dd>`).join("")}</dl></div>` : ""}
      ${ex ? `<div class="section"><h3 class="section-title">${App.esc(ex.title)}</h3>${App.codeBlock(ex.code)}</div>` : ""}
      ${scenarios.length ? `<div class="section"><h3 class="section-title">Plays a part in</h3><div style="display:flex;flex-wrap:wrap;gap:8px">${scenarios.map((s) => `<button class="btn sm" data-action="orch-play" data-flow="${s.id}">${App.icon("play")}${s.id} ${App.esc(s.title)}</button>`).join("")}</div></div>` : ""}`;
    App.modal.open({
      meta: `<span class="chip ghost">${App.esc(kindLabel(n))}</span>${n.zone && n.kind !== "agent" ? `<span>${App.esc(name(n.zone))}</span>` : ""}`,
      title: `<span class="node-head"><span class="node-badge ${n.kind === "agent" ? "agent" : ""}">${App.icon(n.icon)}</span><span>${App.esc(n.label)}</span></span>`,
      label: n.label,
      body,
    });
  };

  /* -------------------------------------------------------------- player */
  /* A real incident has no recorded scenario, but its timeline says what the
     agents did. Each timeline entry becomes one step that lights the services,
     agents and paths involved, so the row's play button can replay it. */
  const AGENT_OF = { "web-frontend": "frontend-agent", "backend-api": "backend-agent", "mlops-inference": "ml-agent" };
  const AGENT_EDGE = { "frontend-agent": "e-fea-orch", "backend-agent": "e-bea-orch", "ml-agent": "e-mla-orch" };
  const incidentSteps = (inc) => {
    const svcs = (inc.services || []).filter((s) => byId[s]);
    const agents = svcs.map((s) => AGENT_OF[s]).filter(Boolean);
    return (inc.timeline || []).map((s) => {
      const text = s.text || "";
      let title; let nodes; let edges;
      if (["start", "anomaly", "alert"].includes(s.kind)) {
        title = "Anomaly confirmed"; nodes = [...svcs, "otel-collector", "telemetry-store"]; edges = ["e-otel-store"];
      } else if (s.kind === "detect") {
        title = "Incident opened"; nodes = ["telemetry-store", "orchestrator", ...agents]; edges = ["e-store-orch", ...agents.map((a) => AGENT_EDGE[a])];
      } else if (/reject|declin/i.test(text)) {
        title = "Approval declined"; nodes = ["orchestrator", "command-center", "engineer"]; edges = ["e-orch-cmd", "e-cmd-eng"];
      } else if (s.kind === "approve") {
        title = "Approval granted"; nodes = ["orchestrator", "command-center", "engineer"]; edges = ["e-orch-cmd", "e-cmd-eng"];
      } else if (s.kind === "action") {
        title = "Fix executed"; nodes = ["engineer", "action-runner", ...svcs]; edges = ["e-eng-runner", "e-runner-target"];
      } else if (["resolve", "recover"].includes(s.kind)) {
        title = "Recovery verified"; nodes = ["telemetry-store", "orchestrator", "runbook-intelligence", ...svcs]; edges = ["e-store-orch", "e-orch-ri"];
      } else if (/approval|propos/i.test(text)) {
        title = "Approval requested"; nodes = ["orchestrator", "change-correlation", "command-center", "engineer"]; edges = ["e-chg-orch", "e-orch-cc", "e-orch-cmd", "e-cmd-eng"];
      } else {
        title = "Agents correlate the evidence"; nodes = ["orchestrator", "incident-correlation", "change-correlation", "change-log", "llm-gateway"]; edges = ["e-orch-ic", "e-orch-cc", "e-chg-orch", "e-cap-llm"];
      }
      return { title, detail: text, nodes: [...new Set(nodes)], edges: [...new Set(edges)] };
    });
  };
  const incidentFlows = () => App.data.incidents
    .filter((i) => !i.scenario && (i.timeline || []).length)
    .sort((a, b) => App.ms(b.started) - App.ms(a.started))
    .slice(0, 12)
    .map((i) => ({ id: i.id, title: `${i.id} ${i.title}`, steps: incidentSteps(i) }));

  const flows = () => [{ id: "lifecycle", title: topo.lifecycle.title, steps: topo.lifecycle.steps }]
    .concat((App.data.scenarios || []).map((s) => ({ id: s.id, title: `${s.id} ${s.title}`, steps: s.trace })))
    .concat(incidentFlows());

  const playerHtml = () => `<div class="orch-bar">
      <div class="ob-top">
        <label class="ob-left"><span>Workflow</span><select aria-label="Workflow to walk through">${flows().map((f) => `<option value="${f.id}">${App.esc(f.title)}</option>`).join("")}</select></label>
        <div class="ob-mid"><div class="orch-phases">${["detect", "investigate", "inform", "resolve"].map((k) => PHASES.find((p) => p[0] === k)).map((p) => `<span class="ph" data-ph="${p[0]}" style="--pc:${p[2]}"><i></i>${p[1]}</span>`).join('<span class="ph-arrow">→</span>')}</div><span class="counter"></span></div>
        <div class="orch-controls">
          <button class="btn icon quiet prev" aria-label="Previous step">${App.icon("prev")}</button>
          <button class="play" aria-label="Play walkthrough">${App.icon("play")}</button>
          <button class="btn icon quiet next" aria-label="Next step">${App.icon("next")}</button>
          <button class="btn icon quiet stop" aria-label="Clear">${App.icon("close")}</button>
        </div>
      </div>
      <div class="orch-step" aria-live="polite">
        <div class="step-title"></div>
        <div class="step-detail"></div>
      </div>
      <div class="progress" aria-hidden="true"></div></div>`;

  /* The parts that matter in a step (services, agents, tools) are coloured
     and written with capitals, so the sentence scans at a glance. */
  const keyTerms = (text) => {
    const terms = [...new Set(topo.nodes.map((n) => n.label).concat(["Users", "API", "Teams", "SLO", "PagerDuty", "OpenTelemetry", "Metrics", "Logs", "Traces", "Images", "Alerts", "Incident", "Rollback", "Runbook", "Deploy", "Canary", "Approval"]))]
      .filter((t) => t && t.length > 2).sort((a, b) => b.length - a.length);
    const re = new RegExp(`\\b(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "gi");
    const proper = Object.fromEntries(terms.map((t) => [t.toLowerCase(), t]));
    return App.esc(String(text || "")).replace(re, (m) => `<b class="orch-key">${App.esc(proper[m.toLowerCase()] || m)}</b>`);
  };
  const showStep = () => {
    const p = App.$(".orch-bar", root);
    const step = player.steps[player.i];
    if (!step) return;
    const ph = phaseOf(step);
    p.style.setProperty("--pc", ph[2]);
    App.$(".counter", p).textContent = `Step ${player.i + 1} of ${player.steps.length}`;
    App.$(".step-title", p).textContent = step.title;
    App.$(".step-detail", p).innerHTML = keyTerms(step.detail);
    App.$$(".ph", p).forEach((x) => x.classList.toggle("on", x.dataset.ph === ph[0]));
    App.$(".progress", p).innerHTML = player.steps.map((st, i) => `<i class="${i < player.i ? "done" : i === player.i ? "now" : ""}" style="--sc:${phaseOf(st)[2]}" data-i="${i}" title="Step ${i + 1}: ${App.esc(st.title)}"></i>`).join("");
    if (!hovering) focusStep(step);
  };
  const setPlaying = (on) => {
    player.playing = on;
    const btn = App.$(".play", root);
    btn.innerHTML = App.icon(on ? "pause" : "play");
    btn.setAttribute("aria-label", on ? "Pause walkthrough" : "Play walkthrough");
    clearInterval(player.timer);
    if (on) {
      player.timer = setInterval(() => {
        if (hovering) return;
        if (player.i >= player.steps.length - 1) { setPlaying(false); return; }
        player.i += 1;
        showStep();
      }, 3400);
    }
  };
  const loadFlow = (id) => {
    const f = flows().find((x) => x.id === id) || flows()[0];
    player.flow = f.id;
    player.steps = f.steps;
    player.i = 0;
    App.$("select", root).value = f.id;
  };
  const start = (id) => {
    if (id) loadFlow(id);
    player.active = true;
    if (root) root.scrollIntoView({ behavior: "smooth", block: "start" });
    if (player.i >= player.steps.length - 1) player.i = 0;
    showStep();
    setPlaying(true);
  };
  const stop = () => {
    setPlaying(false);
    player.active = false;
    clear();
    const p = App.$(".orch-bar", root);
    App.$(".counter", p).textContent = "";
    p.style.removeProperty("--pc");
    App.$$(".ph", p).forEach((x) => x.classList.remove("on"));
    App.$(".step-title", p).textContent = "";
    App.$(".step-detail", p).textContent = "";
    App.$(".progress", p).innerHTML = "";
  };

  /* ---------------------------------------------------------------- mount */
  const html = () => { init(); return markup(); };
  const markup = () => `<div class="orch" id="orch">
      ${playerHtml()}
      <div class="orch-canvas">${render()}</div>
      <div class="orch-legend">
        <div class="lg-groups" role="group" aria-label="Highlight a group">${GROUPS.map(([id, label, c]) => `<button type="button" class="lg-g" data-lg="${id}" style="--nc:${c}" aria-pressed="false"><i></i>${label}</button>`).join("")}</div>
        <div class="lg-lines">
          <span><svg viewBox="0 0 22 14"><path class="ln" d="M1 7h20"/></svg>Data flow</span>
          <span><svg viewBox="0 0 22 14"><path class="ln" d="M1 7h20" stroke-dasharray="4 3"/></svg>Config, fault injection or approved action</span>
          <span><svg viewBox="0 0 22 14"><circle cx="11" cy="7" r="4.5" fill="#ef4444"/></svg>Active incident</span>
        </div>
      </div></div>`;

  const init = () => {
    topo = App.data.topology;
    byId = {};
    for (const z of topo.zones) byId[z.id] = { ...z, isZone: true };
    for (const n of topo.nodes) byId[n.id] = n;
    edgesById = Object.fromEntries(topo.edges.map((e) => [e.id, e]));
  };

  const mount = (container, opts = {}) => {
    init();
    root = App.$("#orch", container);
    svg = App.$(".orch-canvas > svg", root);
    player = { steps: [], i: 0, playing: false, timer: null, flow: "lifecycle", active: false };
    loadFlow("lifecycle");

    App.$$(".node", svg).forEach((g) => {
      const id = g.dataset.id;
      g.addEventListener("pointerenter", (e) => { hovering = true; focusNode(id); App.Tip.show(nodeTip(id), e.clientX, e.clientY); });
      g.addEventListener("pointermove", (e) => App.Tip.move(e.clientX, e.clientY));
      g.addEventListener("pointerleave", () => { hovering = false; App.Tip.hide(); restore(); });
      g.addEventListener("focus", () => { focusNode(id); App.Tip.show(nodeTip(id), 0, 0, g); });
      g.addEventListener("blur", () => { App.Tip.hide(); restore(); });
      g.addEventListener("click", () => { App.Tip.hide(); openNode(id); });
      g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openNode(id); } });
    });
    App.$$(".edge", svg).forEach((g) => {
      const id = g.dataset.id;
      g.addEventListener("pointerenter", (e) => { hovering = true; focusEdge(id); App.Tip.show(edgeTip(id), e.clientX, e.clientY); });
      g.addEventListener("pointermove", (e) => App.Tip.move(e.clientX, e.clientY));
      g.addEventListener("pointerleave", () => { hovering = false; App.Tip.hide(); restore(); });
    });
    App.$$("[data-lg]", root).forEach((b) => b.addEventListener("click", () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      App.$$("[data-lg]", root).forEach((x) => x.setAttribute("aria-pressed", "false"));
      clear();
      if (!on) return;
      b.setAttribute("aria-pressed", "true");
      if (player.playing) setPlaying(false);
      root.classList.add("focusing");
      const g = b.dataset.lg;
      App.$$(`.node[data-group="${g}"]`, svg).forEach((n) => n.classList.add("lit", "self"));
      if (g !== "sources") { lightNode(g); App.$$(`.zone`, svg).forEach((z) => { if (byId[z.dataset.id] && byId[z.dataset.id].parent === g) z.classList.add("lit"); }); }
      const ids = new Set(App.$$(`.node[data-group="${g}"]`, svg).map((n) => n.dataset.id));
      for (const e of topo.edges) if ([...ids].some((id) => touches(e.from, id) || touches(e.to, id))) { const el = svg.querySelector(`.edge[data-id="${e.id}"]`); if (el) el.classList.add("lit"); }
    }));
    const p = App.$(".orch-bar", root);
    App.$(".play", p).addEventListener("click", () => (player.playing ? setPlaying(false) : start()));
    App.$("select", p).addEventListener("change", (e) => { loadFlow(e.target.value); start(); });
    App.$(".next", p).addEventListener("click", () => { player.active = true; setPlaying(false); player.i = Math.min(player.steps.length - 1, player.i + 1); showStep(); });
    App.$(".prev", p).addEventListener("click", () => { player.active = true; setPlaying(false); player.i = Math.max(0, player.i - 1); showStep(); });
    App.$(".stop", p).addEventListener("click", stop);
    App.$(".progress", p).addEventListener("click", (e) => { const i = e.target.dataset.i; if (i != null) { player.active = true; setPlaying(false); player.i = +i; showStep(); } });
    const onKey = (e) => {
      if (!document.body.contains(root)) { document.removeEventListener("keydown", onKey); return; }
      if (App.modal.isOpen || App.drawer.isOpen) return;
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (["INPUT", "SELECT", "TEXTAREA"].includes(tag)) return;
      if (e.key === " " && !(document.activeElement && document.activeElement.closest(".node"))) { e.preventDefault(); player.playing ? setPlaying(false) : start(); }
      if (e.key === "ArrowRight" && player.active) { player.i = Math.min(player.steps.length - 1, player.i + 1); showStep(); }
      if (e.key === "ArrowLeft" && player.active) { player.i = Math.max(0, player.i - 1); showStep(); }
      if (e.key === "Escape" && player.active) stop();
    };
    document.addEventListener("keydown", onKey);
    if (opts.autoplay) setTimeout(() => start(opts.autoplay), 250);
  };
  const destroy = () => { clearInterval(player.timer); };
  const focus = (id) => {
    if (!byId[id] || byId[id].isZone) return;
    focusNode(id);
    const el = svg.querySelector(`.node[data-id="${id}"]`);
    if (el) App.Tip.show(nodeTip(id), 0, 0, el);
  };
  const applyLive = (st) => {
    if (!root || !svg || !st || !st.nodes || !st.nodes.length) return;
    clear();
    root.classList.add("focusing");
    for (const id of st.nodes) lightNode(id);
    for (const eid of st.edges || []) { const el = svg.querySelector(`.edge[data-id="${eid}"]`); if (el) el.classList.add("lit"); }
  };
  return { html, mount, destroy, start: (id) => start(id), focus, applyLive };
})();

App.on("orch-play", (el) => {
  App.modal.close();
  App.drawer.close();
  const flow = el.dataset.flow;
  if (App.current === "orchestration") { App.orch.start(flow); const o = document.getElementById("orch"); if (o && el.closest(".otrace")) o.scrollIntoView({ behavior: "smooth", block: "start" }); }
  else App.go("orchestration", { autoplay: flow });
});
