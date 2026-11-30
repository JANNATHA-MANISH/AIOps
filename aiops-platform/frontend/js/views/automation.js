/* Agents and runbooks. */

App.agentTag = { orchestrator: "/pdf", "frontend-agent": "/frontend", "backend-agent": "/backend", "ml-agent": "/mlops", "incident-correlation": "/incidents", "change-correlation": "/changes", "runbook-intelligence": "/runbooks" };
const AGENT_EXAMPLES = {
  orchestrator: ["/pdf all services last 2 days", "/frontend last 2 days report"],
  "frontend-agent": ["/frontend cpu updates last 1 hr", "/frontend last 2 days report"],
  "backend-agent": ["/backend p95 last 1 hr", "/backend logs errors"],
  "ml-agent": ["/mlops parallel DAG latency and drift metrics", "/model confidence last 2 days report"],
  "incident-correlation": ["/incidents open", "/incidents last 2 days"],
  "change-correlation": ["/changes last 24h"],
  "runbook-intelligence": ["/runbooks draft"],
};

App.views.agents = {
  render() {
    const d = App.data;
    const a = d.agents;
    const calls = a.reduce((s, x) => s + x.llm_calls_30d, 0);
    const cost = a.reduce((s, x) => s + x.cost_30d, 0);
    const band = `<div class="band">
      ${App.stat({ label: "LLM calls, 30 days", value: App.fmt.int(calls), delta: `health cards are computed, not generated`, info: App.tt({ title: "Why so few calls", text: "Domain agents produce health cards with code every minute. A model is called only for a diagnosis, a chat question or a runbook draft." }) })}
      ${App.stat({ label: "Tokens per incident", value: App.fmt.int(d.kpis.tokens_per_incident), delta: `budget <b>${App.fmt.int(d.meta.token_budget)}</b>, hard cap` })}
      ${App.stat({ label: "Model cost, 30 days", value: `$${cost.toFixed(2)}`, delta: "simulated list prices", info: App.tt({ title: "Pricing used", rows: [{ key: null, label: "Small tier, per M in / out", value: `$${d.meta.pricing.small.in} / $${d.meta.pricing.small.out}` }, { key: null, label: "Large tier, per M in / out", value: `$${d.meta.pricing.large.in} / $${d.meta.pricing.large.out}` }] }) })}
      ${App.stat({ label: "Time to suggestion", value: App.fmt.num(d.evaluation.median_tts_s, 1), unit: "s", delta: "median, incident opened to first answer" })}
    </div>`;
    const rows = a.map((x) => ({ action: "open-agent", id: x.id, label: x.name, cells: [
      `<span class="strong nowrap">${App.esc(x.name)}</span><span class="sub mono">${App.esc(App.agentTag[x.id])}</span>`,
      `<span class="nowrap">${App.esc(x.kind)}</span>`, App.esc(App.cap(x.tier)), App.fmt.int(x.runs_30d), App.fmt.int(x.llm_calls_30d), App.fmt.int(x.avg_tokens),
      App.fmt.ms(x.p50_latency_ms), `$${x.cost_30d.toFixed(2)}`, `<span class="muted">${App.esc(x.quality)}</span>`, App.chip(x.status),
    ] }));

    const inc = d.incidents.find((i) => i.usage && i.usage.runbook_intelligence) || d.incidents[0];
    const steps = [["incident_correlation", "Incident Correlation"], ["change_correlation", "Change Correlation"], ["orchestrator_merge", "Merge and propose"], ["runbook_intelligence", "Runbook update"]].filter(([k]) => inc && inc.usage && inc.usage[k]);
    const used = steps.reduce((s, [k]) => s + inc.usage[k].in + inc.usage[k].out, 0);
    const budget = inc ? App.chart("hbars", {
      label: `Tokens per step for ${inc.id}`, labelW: 150, valueName: "Tokens", fmt: (v) => App.fmt.int(v),
      rows: steps.map(([k, label]) => ({ label, value: inc.usage[k].in + inc.usage[k].out, sub: `${App.fmt.int(inc.usage[k].in)} in, ${App.fmt.int(inc.usage[k].out)} out, ${inc.usage[k].tier} tier` })),
    }) : '<p class="empty-note">No incident traces yet.</p>';
    const callsChart = App.chart("hbars", {
      label: "LLM calls by agent, 30 days", labelW: 150, valueName: "LLM calls", fmt: (v) => App.fmt.int(v),
      rows: a.slice().sort((x, y) => y.llm_calls_30d - x.llm_calls_30d).map((x) => ({ label: x.name, value: x.llm_calls_30d, tone: x.tier === "large" ? "s1" : "s2", sub: `${App.cap(x.tier)} model tier, ${App.fmt.int(x.avg_tokens)} tokens per call` })),
    });
    const chat = d.chat.map((c) => {
      const ag = a.find((x) => x.id === c.agent);
      return `<div class="msg"><div class="msg-q"><span class="msg-who">Engineer</span><span class="mono">${App.esc(c.command)}</span><time>${App.fmt.dateTime(c.time)}</time></div>
        <div class="msg-a"><span class="msg-who">${App.esc(ag.name)}</span><p>${App.linkify(c.answer)}</p><span class="muted small">${App.fmt.int(c.tokens)} tokens</span></div></div>`;
    }).join("");

    return `${App.pageHead("Agents", "Seven agents with fixed jobs. Domain agents watch one area each, capability agents do one kind of reasoning, and the orchestrator runs the same incident path every time.")}
      ${band}
      ${App.panel({ cls: "flush", title: "Agents", sub: "Tag any agent in Teams to ask it directly", body: App.table({ caption: "Agents", columns: [{ label: "Agent" }, { label: "Kind" }, { label: "Model tier" }, { label: "Runs", num: true }, { label: "LLM calls", num: true }, { label: "Tokens per call", num: true }, { label: "Median latency", num: true }, { label: "Cost", num: true }, { label: "Quality" }, { label: "Status" }], rows }) })}
      <div class="grid">
        <div class="c-6">${App.panel({ title: "Context for one incident", sub: inc ? `${App.ref(inc.id)} used ${App.fmt.int(used)} of ${App.fmt.int(d.meta.token_budget)} tokens` : "Token budget", body: `${budget}
          <div class="section">${App.meter({ label: "Share of the incident budget", value: used, max: d.meta.token_budget, valueText: App.fmt.pct(used / d.meta.token_budget) })}</div>
          <p class="panel-foot">Domain agents turn telemetry into compact evidence cards. Capability agents see cards, scored suspects, and SQLite history.</p>
          <div class="section"><h3 class="section-title">LLM calls by agent, 30 days</h3>${callsChart}<div class="chart-foot">${App.legend([{ kind: "bar", tone: "s1", label: "Large model tier" }, { kind: "bar", tone: "s2", label: "Small model tier" }])}</div></div>` })}</div>
        <div class="c-6">${App.panel({ title: "AI Assistant Slash Queries", sub: "Recent questions routed by LangGraph Orchestrator", body: `<div class="chat">${chat}</div>` })}</div>
      </div>`;
  },
};

App.openAgent = (id) => {
  const d = App.data;
  const a = d.agents.find((x) => x.id === id);
  if (!a) return;
  const node = d.topology.nodes.find((n) => n.id === id);
  App.drawer.open({
    recordKey: `agent:${a.id}`,
    reopen: () => App.openAgent(a.id),
    meta: `${App.chip(a.status)}<span>${App.esc(a.kind)}, ${App.esc(a.tier)} model tier</span>`,
    title: App.esc(a.name),
    body: `<p class="lead">${App.esc(a.role)}</p>
      ${node ? `<div class="section"><h3 class="section-title">What it does</h3><ul class="prose plain-list">${node.duties.map((x) => `<li>${App.esc(x)}</li>`).join("")}</ul></div>` : ""}
      <div class="section">${App.kv([
        ["Watches", a.watches.length ? a.watches.map((s) => (d.services.find((x) => x.id === s) ? `<a class="link" href="#" data-action="open-service" data-id="${s}">${App.esc(App.serviceName(s))}</a>` : App.esc(s))).join(", ") : "Called by the orchestrator"],
        ["Teams tag", `<span class="mono">${App.esc(App.agentTag[id])}</span>`], ["Runs, 30 days", App.fmt.int(a.runs_30d)], ["LLM calls, 30 days", App.fmt.int(a.llm_calls_30d)],
        ["Tokens per call", App.fmt.int(a.avg_tokens)], ["Median latency", App.fmt.ms(a.p50_latency_ms)], ["Cost, 30 days", `$${a.cost_30d.toFixed(2)}`], ["Quality", App.esc(a.quality)],
        ["Last run", App.fmt.full(a.last_run)], node ? ["Runs on", App.esc(node.aws)] : null,
      ])}</div>
      <div class="section"><h3 class="section-title">Try in Teams</h3><div class="cmd-list">${(AGENT_EXAMPLES[id] || []).map((c) => App.cmd(c)).join("")}</div></div>
      <div class="section"><button class="btn" data-action="orch-focus" data-id="${id}">${App.icon("topology")}Show on the orchestration diagram</button></div>`,
  });
};
App.on("orch-focus", (el) => { App.drawer.close(); App.go("orchestration", { focus: el.dataset.id }); });

/* --------------------------------------------------------------- runbooks */
App.views.runbooks = {
  render() {
    const d = App.data;
    const rb = d.runbooks;
    const approved = rb.filter((r) => r.status === "Approved").length;
    const uses = rb.reduce((s, r) => s + r.uses, 0);
    const saved = rb.reduce((s, r) => s + (r.minutes_saved || 0) * r.uses, 0);
    const band = `<div class="band">
      ${App.stat({ label: "Runbooks", value: rb.length, delta: `<b>${approved}</b> approved, ${rb.length - approved} awaiting review` })}
      ${App.stat({ label: "Written by agents", value: rb.filter((r) => r.created_by === "Runbook Intelligence").length, unit: `of ${rb.length}`, delta: "drafted from resolved incidents" })}
      ${App.stat({ label: "Used in incidents", value: uses, delta: "suggested and followed, 30 days" })}
      ${App.stat({ label: "Time saved", value: App.fmt.mins(saved), delta: "against the median manual fix", info: App.tt({ title: "Time saved", text: "For each use, the median manual time to restore for that kind of incident minus the time with the runbook." }) })}
    </div>`;
    const rows = rb.map((r) => ({ action: "open-runbook", id: r.id, label: `${r.id} ${r.title}`, cells: [
      `<div class="title-cell"><span class="id">${r.id}</span> <span class="strong">${App.esc(r.title)}</span><span class="sub">When ${App.esc(App.lowerFirst(r.trigger))}</span></div>`,
      App.chip(r.status), `v${r.version}`, r.uses, r.success_rate != null ? App.fmt.pct(r.success_rate, 0) : null, r.minutes_saved != null ? App.fmt.mins(r.minutes_saved) : null,
      r.sources.map((s) => App.ref(s)).join(", "), `<span class="nowrap">${App.fmt.date(r.updated)}</span>`,
    ] }));
    return `${App.pageHead("Runbooks", "Verified allowlisted recoveries automatically reuse or approve matching runbooks without manual gating. Only novel non-allowlisted procedures stay Draft for admin review.")}
      ${band}
      ${App.panel({ cls: "flush", title: "All runbooks", body: App.table({ caption: "Runbooks", columns: [{ label: "Runbook" }, { label: "Status" }, { label: "Version" }, { label: "Uses", num: true }, { label: "Success", num: true }, { label: "Saved per use", num: true }, { label: "Learned from" }, { label: "Updated", time: true }], rows }) })}`;
  },
};

App.openRunbook = (id) => {
  const r = App.data.runbooks.find((x) => x.id === id);
  if (!r) return;
  const isDraft = r.status === "Draft";
  const approveBar = isDraft
    ? `<div class="live-action-bar"><div><b>Novel Runbook Draft — Optional Review</b><div class="small muted">Standard allowlisted fixes auto-verify; review or dismiss this novel draft below.</div></div>
        <div class="live-action-btns"><button type="button" class="btn sm primary" id="rb-approve-btn">${App.icon("check")}Approve</button><button type="button" class="btn sm" id="rb-dismiss-btn">Dismiss</button></div></div>`
    : (r.status === "Approved"
      ? `<div class="live-action-bar ok"><div><b>Active Runbook · ${App.esc(r.approved_by || "Auto-verified")}</b><div class="small muted">Reused automatically on matching incidents without requiring repeated admin approval.</div></div>
          <div class="live-action-btns"><button type="button" class="btn sm quiet" id="rb-dismiss-btn">Archive</button></div></div>`
      : "");
  const tabs = [
    { id: "steps", label: "Steps", span: 8, render: () => `${approveBar}<div class="callout section-gap" style="margin-top:10px"><div class="callout-title">Trigger</div>${App.esc(r.trigger)}</div>
      <div class="steps">${r.steps.map((s) => `<div class="step"><div><div class="step-title">${App.esc(s.title)}</div><div class="step-detail">${App.esc(s.detail)}</div>${s.command ? App.cmd(s.command) : ""}</div></div>`).join("")}</div>`,
      mount: (b) => {
        const ap = App.$("#rb-approve-btn", b);
        if (ap) ap.addEventListener("click", async () => { ap.disabled = true; try { await App.live.approveRunbook(r.id); } catch (e) { App.toast(e.message); ap.disabled = false; } });
        const dm = App.$("#rb-dismiss-btn", b);
        if (dm) dm.addEventListener("click", async () => { dm.disabled = true; try { await App.live.dismissRunbook(r.id); } catch (e) { App.toast(e.message); dm.disabled = false; } });
      } },
    { id: "about", label: "About", span: 4, render: () => App.kv([
      ["Status", App.chip(r.status)], ["Version", `v${r.version}`], ["Created", `${App.fmt.full(r.created)} by ${App.esc(r.created_by)}`], ["Updated", App.fmt.full(r.updated)],
      ["Approved by", r.approved_by ? App.esc(r.approved_by) : "Not yet"], ["Learned from", r.sources.map((s) => App.ref(s)).join(", ")],
      ["Uses", r.uses], ["Success", r.success_rate != null ? App.fmt.pct(r.success_rate, 0) : "No uses yet"], ["Saved per use", r.minutes_saved != null ? App.fmt.mins(r.minutes_saved) : "–"],
    ]) },
  ];
  if (r.diff.length) tabs.push({ id: "diff", label: `Suggested edits (${r.diff.length})`, span: 12, render: () => `<p class="muted small" style="margin-bottom:12px">Proposed by Runbook Intelligence after the latest incident. Edits apply only after review.</p>
    <div class="diff">${r.diff.map((x) => `<div class="diff-row ${x.op}"><span class="diff-op">${x.op === "add" ? "Add" : "Change"}</span><span>${App.linkify(x.text)}</span></div>`).join("")}</div>` });
  App.drawer.open({ recordKey: `runbook:${r.id}`, reopen: () => App.openRunbook(r.id), when: { label: "Updated", t: r.updated }, meta: `${App.chip(r.status)}<span>v${r.version}</span>`, title: `${r.id} ${App.esc(r.title)}`, tabs });
};
