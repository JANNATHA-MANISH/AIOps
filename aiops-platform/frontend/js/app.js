/* Shell: navigation, hash router, theme, delegated actions, boot. */

App.nav = [
  { label: "Monitor", items: [
    { id: "overview", label: "Overview", icon: "overview" },
    { id: "services", label: "Services", icon: "services" },
    { id: "orchestration", label: "Orchestration", icon: "topology" },
  ] },
  { label: "Respond", items: [
    { id: "incidents", label: "Incidents", icon: "incidents" },
    { id: "changes", label: "Changes", icon: "changes" },
    { id: "deployments", label: "Deployments", icon: "deployments" },
  ] },
  { label: "Machine learning", items: [
    { id: "models", label: "Models", icon: "models" },
  ] },
  { label: "Automation", items: [
    { id: "agents", label: "Agents", icon: "agents" },
    { id: "runbooks", label: "Runbooks", icon: "runbooks" },
  ] },
];

/* The navigation with one entry per service under "Services". */
App.navAll = () => {
  const d = App.data;
  const svcItems = d.services.map((x, i) => ({ id: `service/${x.id}`, label: x.name, dot: `var(--svc${(i % 6) + 1}-a)`, svc: x.id }));
  const out = [];
  for (const g of App.nav) {
    if (g.label === "Monitor") {
      out.push({ label: "Monitor", items: g.items.filter((it) => it.id !== "services") });
      out.push({ label: "Services", items: [{ id: "services", label: "All services", icon: "services" }, ...svcItems] });
    } else out.push(g);
  }
  return out;
};

App.counts = () => {
  const d = App.data;
  const breaches = (d.models.checks || []).filter((c) => c.status === "breach").length;
  const open = d.incidents.filter((i) => i.status !== "Resolved");
  const worst = open.some((i) => i.severity === "SEV1") ? "danger" : open.some((i) => i.severity === "SEV2") ? "high" : "warn";
  const drafts = d.runbooks.filter((r) => r.status === "Draft").length;
  const svc = {};
  for (const x of d.services) {
    const o = open.filter((i) => i.services.includes(x.id));
    if (o.length || !x.up) svc[`service/${x.id}`] = { n: o.length || "!", cls: !x.up || o.some((i) => i.severity === "SEV1") ? "danger" : o.some((i) => i.severity === "SEV2") ? "high" : "warn", tip: o.length === 1 ? "open incident" : "open incidents" };
  }
  return {
    ...svc,
    incidents: open.length ? { n: open.length, cls: worst, tip: open.length === 1 ? "open incident" : "open incidents" } : null,
    models: breaches ? { n: breaches, cls: "danger", tip: breaches === 1 ? "threshold breached" : "thresholds breached" } : null,
    runbooks: drafts ? { n: drafts, cls: "warn", tip: drafts === 1 ? "draft runbook" : "draft runbooks" } : null,
  };
};

/* ------------------------------------------------------------------ theme */
App.theme = (() => {
  const KEY = "aiops-theme";
  const mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  let pref = "dark";
  try { pref = localStorage.getItem(KEY) || "dark"; } catch (e) { /* storage unavailable */ }
  const apply = () => {
    const dark = pref === "dark" || (pref === "system" && mq && mq.matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    App.$$('[data-seg="theme"] button').forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === pref)));
    const cyc = App.$(".theme-cycle");
    if (cyc) {
      const name = { dark: "Dark", light: "Light", system: "Auto" }[pref];
      cyc.innerHTML = App.icon(pref === "light" ? "sun" : pref === "dark" ? "moon" : "monitor");
      cyc.setAttribute("aria-label", `Theme: ${name}. Select to switch.`);
    }
  };
  if (mq && mq.addEventListener) mq.addEventListener("change", apply);
  return {
    get: () => pref,
    cycle() { this.set({ dark: "light", light: "system", system: "dark" }[pref] || "dark"); },
    set(v) { pref = v; try { localStorage.setItem(KEY, v); } catch (e) { /* ignore */ } apply(); },
    apply,
  };
})();

/* ------------------------------------------------------------ sidebar rail
   Collapsed by the menu button (remembered), or automatically between 761 and
   1060 px. Below 761 px the sidebar is a drawer opened from the top bar. */
App.sidebar = (() => {
  const KEY = "aiops-nav-collapsed";
  // Collapsed by default; it opens while the mouse is over it.
  let user = true;
  try { const v = localStorage.getItem(KEY); if (v != null) user = v === "1"; } catch (e) { /* ignore */ }
  let peeking = false;
  const narrow = () => window.innerWidth <= 1060 && window.innerWidth > 760;
  const apply = () => {
    if (peeking) return;
    const on = window.innerWidth > 760 && (user || narrow());
    document.body.classList.toggle("nav-collapsed", on);
    const b = App.$(".nav-toggle");
    if (b) {
      b.setAttribute("aria-expanded", String(!on));
      b.setAttribute("aria-label", on ? "Expand menu" : "Collapse menu");
    }
  };
  window.addEventListener("resize", () => { apply(); });
  return {
    toggle() {
      if (narrow()) return;
      user = !user;
      try { localStorage.setItem(KEY, user ? "1" : "0"); } catch (e) { /* ignore */ }
      apply();
      // Charts re-measure through their ResizeObserver once the grid settles.
    },
    apply,
    // Hover: a collapsed rail opens over the page and closes when the mouse leaves.
    peek(on) {
      if (window.innerWidth <= 760) return;
      if (on && document.body.classList.contains("nav-collapsed")) { peeking = true; document.body.classList.remove("nav-collapsed"); document.body.classList.add("nav-peek"); }
      if (!on && peeking) { peeking = false; document.body.classList.remove("nav-peek"); apply(); }
    },
    get collapsed() { return document.body.classList.contains("nav-collapsed"); },
  };
})();

/* Mark a scroll area (or the page) as scrolling for a moment, so its thin
   scrollbar shows while it moves and fades at rest. */
App.scrollbars = () => {
  const timers = new WeakMap();
  document.addEventListener("scroll", (e) => {
    const el = e.target === document ? document.documentElement : e.target;
    if (!el || !el.classList) return;
    el.classList.add("is-scrolling");
    clearTimeout(timers.get(el));
    timers.set(el, setTimeout(() => el.classList.remove("is-scrolling"), 900));
  }, { capture: true, passive: true });
};

/* ------------------------------------------------------------------ shell */
const MOD = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl";
const brandMark = `<svg class="brand-mark" viewBox="0 0 26 26" aria-hidden="true"><rect x="0.5" y="0.5" width="25" height="25" rx="7" fill="var(--brand)"/><circle cx="13" cy="13" r="3" fill="#ffffff"/><circle cx="13" cy="13" r="7.2" fill="none" stroke="#ffffff" stroke-width="1.4" stroke-dasharray="2.6 2.4"/></svg>`;

App.shell = () => {
  const counts = App.counts();
  const d = App.data;
  return `<div class="app">
    <aside class="sidebar" id="sidebar" aria-label="Main navigation">
      <div class="side-top">
        <button class="nav-toggle" data-action="toggle-nav" aria-controls="sidebar" aria-expanded="true" aria-label="Collapse menu">${App.icon("menu")}</button>
        <a class="brand" href="#/overview" aria-label="AIOps ML, go to the overview">${brandMark}<span class="brand-text"><span class="brand-name">AIOps ML</span></span></a>
      </div>
      <button class="search-btn" data-action="palette" aria-label="Search, ${MOD} K">${App.icon("search")}<span class="label">Search</span><span class="kbd">${MOD === "Ctrl" ? "Ctrl K" : "⌘K"}</span></button>
      <nav>${App.navAll().map((g) => `<div class="nav-group"><div class="nav-label">${App.esc(g.label)}</div>
        ${g.items.map((it) => { const c = counts[it.id]; return `<a class="nav-item" href="#/${it.id}" data-nav="${it.id}" aria-label="${App.esc(c ? `${it.label}, ${c.n} ${c.tip}` : it.label)}">${it.dot ? `<span class="nav-svc-dot" style="background:${it.dot}" aria-hidden="true">${App.esc(it.label[0])}</span>` : App.icon(it.icon)}<span class="label">${App.esc(it.label)}</span>${c ? `<span class="count ${c.cls}" aria-label="${c.n} ${App.esc(c.tip)}">${c.n}</span>` : ""}</a>`; }).join("")}</div>`).join("")}</nav>
      <div class="sidebar-foot">
        <div class="env" id="side-env"><b>Live</b> · :8000<br>Updated ${App.fmt.dateTime(d.meta.now)} UTC</div>
        ${App.seg("theme", [["light", "Light"], ["dark", "Dark"], ["system", "Auto"]], App.theme.get(), "sm theme-seg")}
        <button class="theme-cycle" data-action="theme-cycle" aria-label="Switch theme"></button>
      </div>
    </aside>
    <div class="scrim nav-scrim" data-action="close-nav"></div>
    <main class="main" id="main" tabindex="-1">
      <div class="topbar"><button class="btn icon menu-btn" data-action="open-nav" aria-label="Open navigation">${App.icon("menu")}</button><span class="topbar-title"></span><button class="btn icon quiet" data-action="palette" aria-label="Search">${App.icon("search")}</button></div>
      <div class="page" id="page"></div>
    </main></div>`;
};

/* ----------------------------------------------------------------- router */
App.current = null;
App.params = {};
App.go = (id, params) => {
  App.params = params || {};
  const hash = `#/${id}`;
  if (location.hash !== hash) location.hash = hash;
  else App.render();
};
App.render = (soft = false) => {
  if (!App.data) return;
  const [id, sub] = location.hash.replace(/^#\/?/, "").split("/");
  const isSvc = id === "service" && App.data.services.some((x) => x.id === sub);
  const view = isSvc ? "service" : App.views[id] ? id : "overview";
  const navKey = isSvc ? `service/${sub}` : view;
  const page = App.$("#page");
  const prevScroll = soft ? window.scrollY : 0;
  if (App.orch && App.orch.destroy) App.orch.destroy();
  App.unmountCharts();
  App.Tip.hide();
  App.tips.clear();
  App.current = view;
  const v = App.views[view];
  if (isSvc) App.params = { ...App.params, id: sub };
  page.innerHTML = v.render(App.params);
  App.$$(".nav-item").forEach((a) => (a.dataset.nav === navKey ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  const item = App.navAll().flatMap((g) => g.items).find((x) => x.id === navKey) || { label: "AIOps ML" };
  document.title = view === "overview" ? "AIOps ML" : `${item.label} | AIOps ML`;
  App.$(".topbar-title").textContent = item.label;
  App.mountCharts(page);
  if (v.mount) v.mount(page, App.params);
  App.syncSwitches(page, false);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => App.syncSwitches(page, false));
  App.$("#sidebar").classList.remove("open");
  App.$(".nav-scrim").classList.remove("on");
  if (soft) {
    window.scrollTo(0, prevScroll);
  } else {
    window.scrollTo(0, 0);
    if (App.drawer.isOpen) App.drawer.close();
    if (App.modal.isOpen) App.modal.close();
  }
  if (!soft && sub && !isSvc) {
    const id2 = decodeURIComponent(sub);
    const opener = { incidents: App.openIncident, changes: App.openChange, deployments: App.openDeployment, services: App.openService, runbooks: App.openRunbook }[view];
    if (opener) setTimeout(() => opener(id2), 60);
  }
  App.params = {};
};

App.refreshChrome = () => {
  if (!App.data) return;
  const counts = App.counts();
  App.$$("#sidebar .nav-item").forEach((a) => {
    const c = counts[a.dataset.nav];
    let badge = a.querySelector(".count");
    if (c) {
      if (!badge) { badge = document.createElement("span"); a.appendChild(badge); }
      badge.className = `count ${c.cls}`;
      badge.textContent = String(c.n);
    } else if (badge) badge.remove();
  });
  const env = App.$("#side-env");
  if (env) env.innerHTML = `<b>${App.live && App.live.connected ? "Live SSE" : "Syncing"}</b> · :8000<br>Updated ${App.fmt.dateTime(App.data.meta.now)} UTC`;
  const calLive = App.$("#cal-live-pill");
  if (calLive) {
    const on = !!(App.live && App.live.connected);
    calLive.classList.toggle("off", !on);
    calLive.innerHTML = `<i></i>${on ? "Live" : "Syncing"}`;
  }
  if (App.notify && App.notify.rebuildFromState) App.notify.rebuildFromState();
};

App.refreshLiveUI = (force = false) => {
  App.refreshChrome();
  if (!force) {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (App.drawer.isOpen || App.modal.isOpen) return;
    if (document.body.classList.contains("ai-open")) return;
    if (App.cal && App.cal.pop) return;
    if (App.current === "orchestration") return;
  }
  App.render(true);
};

App.on("export-pdf", async (el) => {
  try {
    await App.live.generatePdf({
      title: el.dataset.inc ? `AIOps ML Incident Report - ${el.dataset.inc}` : "AIOps ML Live Operational & Q&A Report",
      scope: el.dataset.scope || el.dataset.inc || "live",
      incident_id: el.dataset.inc || "",
      service_id: el.dataset.svc || "",
      thread_id: (App.chat && App.chat.threadId) || "default",
      include_qa: true,
    });
  } catch (e) { App.toast(`PDF error: ${e.message}`); }
});

/* -------------------------------------------------------- delegated actions */
App.on("palette", () => App.palette.open());
App.on("toggle-nav", () => App.sidebar.toggle());
App.on("theme-cycle", () => App.theme.cycle());
App.on("copy", (el) => App.copy(el.dataset.copy));
App.on("go", (el) => App.go(el.dataset.to));
App.on("open-nav", () => { App.$("#sidebar").classList.add("open"); App.$(".nav-scrim").classList.add("on"); });
App.on("close-nav", () => { App.$("#sidebar").classList.remove("open"); App.$(".nav-scrim").classList.remove("on"); });
App.on("open-incident", (el) => App.openIncident(el.dataset.id));
App.on("open-change", (el) => App.openChange(el.dataset.id));
App.on("open-deployment", (el) => App.openDeployment(el.dataset.id));
App.on("open-service", (el) => App.openService(el.dataset.id));
App.on("open-runbook", (el) => App.openRunbook(el.dataset.id));
App.on("open-scenario", (el) => App.openScenario(el.dataset.id));
App.on("open-test", (el) => App.openTest(el.dataset.id));
App.on("open-agent", (el) => App.openAgent(el.dataset.id));
App.on("open-problem", (el) => App.openProblem(el.dataset.id));

/* An ID in running text becomes a link to its record. */
App.ref = (id, label) => {
  if (!id) return "";
  const kinds = [["INC-", "open-incident"], ["CHG-", "open-change"], ["DEP-", "open-deployment"], ["RB-", "open-runbook"], ["PRB-", "open-problem"]];
  const k = kinds.find(([p]) => id.startsWith(p));
  // A bare record ID never breaks across lines ("M-" / "11").
  const cls = label ? "link" : "link ref";
  if (k) return `<a class="${cls}" href="#" data-action="${k[1]}" data-id="${App.esc(id)}">${App.esc(label || id)}</a>`;
  if (/^S[1-8]$/.test(id)) return `<a class="${cls}" href="#" data-action="open-scenario" data-id="${id}">${App.esc(label || id)}</a>`;
  if (/^[FBMA]-\d+$/.test(id)) return `<a class="${cls}" href="#" data-action="open-test" data-id="${id}">${App.esc(label || id)}</a>`;
  return App.esc(label || id);
};
App.linkify = (text) => App.esc(text).replace(/\b(INC-\d{4}|CHG-\d{4}|DEP-\d{4}|RB-\d{3}|PRB-\d{4}|[FBMA]-\d{2})\b/g, (m) => App.ref(m).replace('class="link', 'class="link inline'));

App.boot = async () => {
  App.theme.apply();
  document.body.innerHTML = '<div style="padding:48px;text-align:center;color:var(--ink-2)">Connecting to AIOps_ML live server (:8000)...</div>';
  try {
    await App.live.fetchState();
  } catch (err) {
    document.body.innerHTML = `<div style="padding:48px;max-width:560px;margin:0 auto"><h2>AIOps_ML Server Unavailable</h2><p class="muted" style="margin-top:8px">Start the stack with <code>uv run python start_all.py</code> and reload. (${App.esc(err.message)})</p></div>`;
    return;
  }
  App.selftest = { python: null, node: null };
  document.body.innerHTML = App.shell();
  App.theme.apply();
  App.sidebar.apply();
  const side = App.$("#sidebar");
  let peekT = null;
  side.addEventListener("mouseenter", () => { clearTimeout(peekT); peekT = setTimeout(() => App.sidebar.peek(true), 120); });
  side.addEventListener("mouseleave", () => { clearTimeout(peekT); App.sidebar.peek(false); });
  App.initTooltips();
  App.scrollbars();

  document.addEventListener("click", (e) => {
    const seg = e.target.closest("[data-seg] button");
    if (seg) {
      const group = seg.closest("[data-seg]");
      App.$$("button", group).forEach((b) => b.setAttribute("aria-pressed", String(b === seg)));
      if (group.dataset.seg === "theme") App.theme.set(seg.dataset.value);
      group.dispatchEvent(new CustomEvent("segchange", { detail: seg.dataset.value, bubbles: true }));
      if (group.classList.contains("switch2")) App.syncSwitches(group.parentElement, true);
      return;
    }
    const el = e.target.closest("[data-action]");
    if (!el) return;
    const fn = App.actions[el.dataset.action];
    if (!fn) return;
    e.preventDefault();
    fn(el, e);
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); App.palette.open(); return; }
    if ((e.key === "Enter" || e.key === " ") && e.target.matches("tr[data-action], .tile[data-action], [role=button][data-action]")) {
      e.preventDefault();
      const fn = App.actions[e.target.dataset.action];
      if (fn) fn(e.target, e);
    }
  });
  window.addEventListener("hashchange", () => App.render(false));
  window.addEventListener("resize", () => App.syncSwitches());
  App.render(false);
  if (App.chat) App.chat.mount();
  if (App.notify) App.notify.mount();
  App.live.connect();
};
