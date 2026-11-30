/* Notification centre: a bell in the top-right corner. Emergencies (open
   incidents, breached model checks, failing tests) are counted on the bell;
   the panel lists them and recent activity, newest first. The live stream
   pushes into it with App.notify.push(item). */
App.notify = (() => {
  const SEEN = "aiops-notify-seen";
  const CLEARED = "aiops-notify-cleared";
  let items = [];
  let tab = "all";
  let el = {};
  let seen = 0;
  let clearedAt = 0;
  try { seen = +(localStorage.getItem(SEEN) || 0); } catch (e) { /* storage unavailable */ }
  try { clearedAt = +(localStorage.getItem(CLEARED) || 0); } catch (e) { /* storage unavailable */ }

  const build = () => {
    const d = App.data;
    const now = App.nowMs();
    const since = now - 3 * 864e5;
    const out = [];
    const tri = App.triage();
    for (const r of tri.attention) {
      out.push({ t: r.t, emergency: r.tone === "critical" || r.tone === "high" || r.action === "open-incident", tone: r.tone, svcs: r.svcs, title: r.title, meta: r.meta, action: r.action, id: r.id, to: r.to, kind: r.action === "open-incident" ? "Incident open" : r.label || "Attention" });
    }
    for (const i of d.incidents) {
      const det = (i.timeline || []).find((s) => s.kind === "detect");
      const act = (i.timeline || []).find((s) => s.kind === "action");
      if (det && App.ms(det.t) >= since && i.handled_by === "Agents") out.push({ t: det.t, tone: "ai", svcs: i.services, title: `AI detected ${i.id}: ${i.title}`, meta: `${i.alerts} alerts grouped, found in ${App.fmt.mins(i.mttd_min)}`, action: "open-incident", id: i.id, kind: "AI" });
      if (act && App.ms(act.t) >= since) out.push({ t: act.t, tone: "ok", svcs: i.services, title: `Fix executed for ${i.id}`, meta: act.text, action: "open-incident", id: i.id, kind: "Fix" });
      if (i.resolved && App.ms(i.resolved) >= since) out.push({ t: i.resolved, tone: "ok", svcs: i.services, title: `${i.id} resolved`, meta: `Restored in ${App.fmt.mins(i.mttr_min)}. ${i.fix}`, action: "open-incident", id: i.id, kind: "Resolved" });
    }
    for (const x of d.deployments) if (App.ms(x.started) >= since) out.push({ t: x.started, tone: x.verdict === "Regressed" ? "critical" : "info", emergency: x.verdict === "Regressed", svcs: [x.service], title: `${x.id} ${App.serviceName(x.service)} ${x.from} → ${x.to}`, meta: `${x.verdict}, ${x.action.toLowerCase()}`, action: "open-deployment", id: x.id, kind: "Deploy" });
    for (const c of d.changes) if (App.ms(c.time) >= since && !d.deployments.some((x) => x.change_id === c.id)) out.push({ t: c.time, tone: "info", svcs: [c.service], title: `${c.id} ${c.title}`, meta: `${App.cap(c.type)} change by ${c.author}, ${c.outcome.toLowerCase()}`, action: "open-change", id: c.id, kind: "Change" });
    return out
      .filter((x) => !clearedAt || App.ms(x.t) > clearedAt)
      .sort((a, b) => App.ms(b.t) - App.ms(a.t));
  };

  const emergencies = () => items.filter((x) => x.emergency);
  const unread = () => emergencies().filter((x) => App.ms(x.t) > seen).length || 0;

  const row = (x) => `<button type="button" class="nt-item tone-${x.tone}${App.ms(x.t) > seen ? " new" : ""}" ${x.to ? `data-action="go" data-to="${x.to}"` : `data-action="${x.action}" data-id="${App.esc(x.id)}"`}>
      <span class="nt-dot"></span>
      <span class="nt-main"><span class="nt-top">${App.dateBig(x.t)}<span class="nt-kind">${App.esc(x.kind)}</span></span>
      <span class="nt-title">${App.esc(x.title)}</span>
      <span class="nt-meta">${(x.svcs || []).slice(0, 2).map(App.svcChip).join("")}<span>${App.esc(x.meta || "")}</span></span></span></button>`;

  const draw = () => {
    const list = tab === "em" ? emergencies() : items;
    el.list.innerHTML = list.length ? list.map(row).join("") : '<p class="nt-empty">Nothing here right now.</p>';
    const n = unread();
    const em = emergencies().length;
    el.badge.textContent = em;
    el.badge.hidden = !em;
    el.btn.classList.toggle("alarm", n > 0);
    el.btn.setAttribute("aria-label", `Notifications, ${em} need attention`);
    App.$$("[data-nt-tab]", el.panel).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.ntTab === tab)));
    el.count.textContent = `${em}`;
  };

  const open = () => {
    el.panel.hidden = false;
    document.body.classList.add("nt-open");
    requestAnimationFrame(() => el.panel.classList.add("on"));
    el.btn.setAttribute("aria-expanded", "true");
    draw();
    // Opening marks the current emergencies as seen.
    seen = Math.max(seen, ...items.map((x) => App.ms(x.t)), 0);
    try { localStorage.setItem(SEEN, String(seen)); } catch (e) { /* storage unavailable */ }
    el.btn.classList.remove("alarm");
  };
  const close = () => {
    el.panel.classList.remove("on");
    document.body.classList.remove("nt-open");
    el.btn.setAttribute("aria-expanded", "false");
    setTimeout(() => { if (!el.panel.classList.contains("on")) el.panel.hidden = true; }, 160);
  };

  const mount = () => {
    items = build();
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "notif-btn";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = `${App.icon("bell")}<span class="notif-badge"></span>`;
    const panel = document.createElement("section");
    panel.className = "notif";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Notifications");
    panel.innerHTML = `<header class="nt-head"><div><b>Notifications</b><span class="nt-head-right"><span class="nt-live" title="The live stream is off: this is the latest snapshot."><i></i>Snapshot</span><button type="button" class="nt-clear-btn" data-nt-clear aria-label="Clear all notifications">Clear</button></span></div>
        <div class="nt-tabs"><button type="button" data-nt-tab="all">All</button><button type="button" data-nt-tab="em">Emergencies <span class="nt-count"></span></button></div></header>
      <div class="nt-list"></div>`;
    document.body.appendChild(btn);
    document.body.appendChild(panel);
    el = { btn, panel, list: App.$(".nt-list", panel), badge: App.$(".notif-badge", btn), count: App.$(".nt-count", panel), live: App.$(".nt-live", panel) };
    btn.addEventListener("click", (e) => { e.stopPropagation(); if (panel.hidden) open(); else close(); });
    panel.addEventListener("click", (e) => {
      if (e.target.closest("[data-nt-clear]")) {
        clearedAt = Math.max(Date.now(), App.data ? App.nowMs() : 0, ...items.map((x) => App.ms(x.t)), 0);
        seen = Math.max(seen, clearedAt);
        try { localStorage.setItem(CLEARED, String(clearedAt)); localStorage.setItem(SEEN, String(seen)); } catch (err) { /* ignore */ }
        items = [];
        draw();
        return;
      }
      const t = e.target.closest("[data-nt-tab]");
      if (t) { tab = t.dataset.ntTab; draw(); return; }
      if (e.target.closest(".nt-item")) close();
    });
    document.addEventListener("click", (e) => { if (!panel.hidden && !panel.contains(e.target) && e.target !== btn) close(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) close(); });
    draw();
  };

  /* For the live stream: add an event; emergencies also raise a toast. */
  const push = (x) => {
    items.unshift(x);
    if (el.list) draw();
    if (x.emergency && App.toast) App.toast(`${x.kind}: ${x.title}`);
  };
  const setLive = (on) => { if (!el.live) return; el.live.classList.toggle("on", on); el.live.lastChild.textContent = on ? "Live" : "Snapshot"; el.live.title = on ? "Receiving the live stream." : "The live stream is off: this is the latest snapshot."; };

  const rebuildFromState = () => {
    if (!App.data) return;
    items = build();
    if (el.list) draw();
  };

  return { mount, push, setLive, rebuildFromState, open, close, get items() { return items; } };
})();
