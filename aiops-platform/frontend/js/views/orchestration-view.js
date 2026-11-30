/* Orchestration page: the diagram, how agents are assigned to a deployment,
   and the Teams tags. */

App.views.orchestration = {
  render() {
    const d = App.data;
    const agentOf = (sid) => d.agents.find((a) => a.id === (d.services.find((s) => s.id === sid) || {}).agent);
    const rows = d.services.map((s) => {
      const own = agentOf(s.id);
      const radius = [...new Set(s.consumers.map((c) => agentOf(c)).filter((a) => a && a.id !== own.id).map((a) => a.name))];
      return { action: "open-service", id: s.id, label: s.name, cells: [
        `<span class="strong">${App.esc(s.name)}</span>`,
        `<a class="link" href="#" data-action="open-agent" data-id="${own.id}">${App.esc(own.name)}</a>`,
        radius.length ? radius.map((r) => `<span class="tag">${App.esc(r)}</span>`).join(" ") : '<span class="muted">None</span>',
        `<span class="mono">${App.esc(App.agentTag[own.id])}</span>`,
      ] };
    });
    const sec = Math.round((d.meta && d.meta.scrape_interval_sec) || 15);
    const rules = [
      [`${sec}-second metrics monitoring`, `Live Scraper polls /metrics on every service port every ${sec} seconds (adjustable 5s–60s from Overview). Three consecutive SLO or Z-score breaches (${sec * 3}s) confirm a sustained anomaly.`],
      ["The change names its service", "Deploys, model switches, and Git hooks post change events into the Change Log. The service catalog automatically routes them to the owning agent."],
      ["Blast radius adds observers", "Agents of upstream and downstream services along the dependency graph watch together so symptoms are not mistaken for root cause."],
      ["Parallel correlation & allowlisted recovery", "Incident and Change Correlation run in parallel in LangGraph; verified recoveries automatically reuse or promote approved runbooks."],
    ];
    return `${App.pageHead("Agent orchestration", "How alerts, changes and chat questions reach the agents. Hover any node to trace its inputs and outputs, select it for details, or press play to walk through a workflow.")}
      ${App.orchTrace.html()}
      ${App.orch.html()}
      <div class="grid orch-below">
        <div class="c-5">${App.panel({ title: "How agents are assigned to a new deployment", body: `<ol class="walk">${rules.map(([t, x]) => `<li><div class="strong">${App.esc(t)}</div><div class="muted">${App.esc(x)}</div></li>`).join("")}</ol>` })}</div>
        <div class="c-7">${App.panel({ cls: "flush", title: "Routing", sub: "From the live service catalog. Type / in AI Assistant to route directly to any agent.", body: App.table({ caption: "Agent routing", columns: [{ label: "Service" }, { label: "Owner agent" }, { label: "Also watching" }, { label: "Chat slash command" }], rows }) })}</div>
      </div>`;
  },
  mount(root, params) {
    App.orch.mount(root, { autoplay: params && params.autoplay });
    App.orchTrace.mount(root);
    if (params && params.focus) setTimeout(() => App.orch.focus(params.focus), 200);
  },
};

/* Trace one incident through the agents: a compact list; an incident opens
   its timeline in place. Play runs its path on the diagram. */
const TRACE_TONE = { start: "raised", anomaly: "raised", alert: "raised", detect: "inform", agent: "inform", approve: "fixed", action: "fixed", resolve: "fixed", recover: "fixed" };
App.orchTrace = {
  state: { day: "", svc: "all", inc: null },
  list() {
    const { day, svc } = this.state;
    return App.data.incidents
      .filter((i) => (!day || i.started.slice(0, 10) === day) && (svc === "all" || i.services.includes(svc)))
      .sort((a, b) => App.ms(b.started) - App.ms(a.started));
  },
  html() {
    const d = App.data;
    const now = App.nowMs();
    const lo = new Date(now - (d.meta.history_days - 1) * 864e5).toISOString().slice(0, 10);
    const hi = new Date(now).toISOString().slice(0, 10);
    return `<section class="panel otrace">
      <div class="panel-head"><div><h2 class="panel-title">Trace an incident through the agents</h2><p class="panel-sub">Select an incident to see how it was found, reported and fixed.</p></div>
        <div class="panel-actions ot-controls">
          <label class="pg-date">${App.icon("calendar")}<input type="date" min="${lo}" max="${hi}" value="${this.state.day}" data-ot="day" aria-label="Day"></label>
          ${this.state.day ? '<button type="button" class="btn sm icon quiet" data-ot-clear aria-label="All dates">' + App.icon("close") + "</button>" : ""}
          ${App.ddHtml("ot-svc", [["all", "All services", null], ...d.services.map((x, i) => [x.id, x.name, `var(--svc${i + 1}-a)`])], this.state.svc, 180)}
        </div></div>
      <div class="ot-vp"><div class="ot-list" id="ot-list"></div></div></section>`;
  },
  row(i) {
    const on = i.id === this.state.inc;
    const steps = i.timeline || [];
    const body = on ? `<div class="ot-open">
        <ol class="ot-tl">${steps.map((s) => `<li class="t-${TRACE_TONE[s.kind] || "neutral"}"><i></i><time>${App.fmt.time(s.t)}</time><span>${App.esc(s.text)}</span></li>`).join("")}</ol>
        ${i.answers ? `<div class="ot-ans2"><p><b>Incident Correlation</b> ${App.linkify(i.answers.incident_correlation)}</p><p><b>Change Correlation</b> ${App.linkify(i.answers.change_correlation)}</p></div>` : ""}
        <div class="ot-actions">${(i.scenario || steps.length) ? "" : '<span class="muted small">No recorded agent trace (handled before agents went live, or manually).</span>'}<button class="btn sm" data-action="open-incident" data-id="${i.id}">Open the incident</button></div></div>` : "";
    const flow = i.scenario || (steps.length ? i.id : null);
    const play = flow ? `<button type="button" class="ot-playbtn" data-action="orch-play" data-flow="${flow}" aria-label="Play ${App.esc(i.id)} on the diagram">${App.icon("play")}</button>` : '<span class="ot-playbtn none" aria-hidden="true"></span>';
    return `<div class="ot-item${on ? " on" : ""}"><div class="ot-row" role="button" tabindex="0" data-ot-inc="${i.id}" aria-expanded="${on}">${App.dateBig(i.started)}<span class="ot-t"><b>${App.esc(i.id)}</b> ${App.esc(i.title)}</span><span class="ot-m">${i.services.slice(0, 1).map(App.svcChip).join("")}${App.chip(i.status)}${play}</span><span class="ot-chev">${App.icon("next")}</span></div>${body}</div>`;
  },
  drawList(root) {
    const items = this.list();
    const box = App.$("#ot-list", root);
    box.innerHTML = items.length ? items.map((i) => this.row(i)).join("") : '<p class="empty-note">No incidents for this day and service.</p>';
    const vp = box.parentElement;
    const fade = () => vp.classList.toggle("more", vp.scrollTop + vp.clientHeight < vp.scrollHeight - 4);
    vp.onscroll = fade;
    fade();
  },
  mount(root) {
    this.drawList(root);
    const day = App.$('[data-ot="day"]', root);
    const redraw = () => { App.$(".otrace", root).outerHTML = this.html(); this.mount(root); };
    day.addEventListener("change", () => { this.state.day = day.value; redraw(); });
    const clr = App.$("[data-ot-clear]", root);
    if (clr) clr.addEventListener("click", () => { this.state.day = ""; redraw(); });
    App.ddBind(root, "ot-svc", (v) => { this.state.svc = v; this.drawList(root); if (v !== "all") App.orch.focus(v); });
    App.$("#ot-list", root).addEventListener("click", (e) => {
      const b = e.target.closest("[data-ot-inc]");
      if (!b || e.target.closest("[data-action]")) return;
      this.state.inc = this.state.inc === b.dataset.otInc ? null : b.dataset.otInc;
      this.drawList(root);
    });
    App.$("#ot-list", root).addEventListener("keydown", (e) => { const b = e.target.closest("[data-ot-inc]"); if (b && (e.key === "Enter" || e.key === " ") && e.target === b) { e.preventDefault(); b.click(); } });
  },
};
