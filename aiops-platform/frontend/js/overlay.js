/* Tooltip, side drawer, modal, command palette, toast, clipboard. */

/* -------------------------------------------------------------- tooltip */
App.Tip = (() => {
  let el = null;
  let owner = null;
  const ensure = () => {
    if (!el) {
      el = document.createElement("div");
      el.className = "tt";
      el.setAttribute("role", "tooltip");
      el.id = "app-tooltip";
      document.body.appendChild(el);
    }
    return el;
  };
  const place = (x, y, anchorRect) => {
    const t = ensure();
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left;
    let top;
    if (anchorRect && anchorRect.side) {
      // Sidebar items: open to the side, beside the item, never over the menu.
      left = anchorRect.right + 12;
      top = anchorRect.top + anchorRect.height / 2 - h / 2;
    } else if (anchorRect) {
      left = anchorRect.left + anchorRect.width / 2 - w / 2;
      top = anchorRect.top - h - 10;
      if (top < 8) top = anchorRect.bottom + 10;
    } else {
      left = x + 16;
      top = y + 16;
      if (left + w > vw - 8) left = x - w - 16;
      if (top + h > vh - 8) top = y - h - 16;
    }
    left = Math.max(8, Math.min(vw - w - 8, left));
    top = Math.max(8, Math.min(vh - h - 8, top));
    t.style.left = `${Math.round(left)}px`;
    t.style.top = `${Math.round(top)}px`;
  };
  return {
    show(html, x, y, anchor) {
      const t = ensure();
      t.innerHTML = html;
      t.classList.add("on");
      let r = null;
      if (anchor) {
        const b = anchor.getBoundingClientRect();
        r = { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height, side: !!anchor.closest(".sidebar") || anchor.dataset.tipSide !== undefined };
      }
      place(x, y, r);
    },
    move(x, y) { if (el && el.classList.contains("on")) place(x, y); },
    hide() { if (el) el.classList.remove("on"); owner = null; },
    set owner(v) { owner = v; },
    get owner() { return owner; },
  };
})();

App.initTooltips = () => {
  const content = (target) => {
    // Nav tooltips only help when the sidebar shows icons without labels.
    // Nav labels only need a tooltip when the rail shows icons alone.
    if (target.hasAttribute("data-tip-narrow") && !document.body.classList.contains("nav-collapsed")) return "";
    if (target.dataset.tipk) return App.tips.get(target.dataset.tipk) || "";
    if (target.dataset.tip) return `<div class="tt-text">${App.esc(target.dataset.tip)}</div>`;
    return "";
  };
  const find = (node) => (node && node.closest ? node.closest("[data-tip],[data-tipk]") : null);
  document.addEventListener("pointerover", (e) => {
    const t = find(e.target);
    if (!t || t === App.Tip.owner) return;
    App.Tip.owner = t;
    const html = content(t);
    if (!html) return;
    const anchored = t.dataset.tipAnchor !== undefined;
    App.Tip.show(html, e.clientX, e.clientY, anchored ? t : null);
  });
  document.addEventListener("pointermove", (e) => {
    const t = find(e.target);
    if (t && t === App.Tip.owner && t.dataset.tipAnchor === undefined) App.Tip.move(e.clientX, e.clientY);
  });
  document.addEventListener("pointerout", (e) => {
    const t = find(e.target);
    if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) App.Tip.hide();
  });
  document.addEventListener("focusin", (e) => {
    const t = find(e.target);
    if (!t) return;
    const html = content(t);
    if (html) { App.Tip.owner = t; App.Tip.show(html, 0, 0, t); }
  });
  document.addEventListener("focusout", () => App.Tip.hide());
  window.addEventListener("scroll", () => App.Tip.hide(), true);
};

/* --------------------------------------------------- drawer and modal
   The drawer is a full-page slider over the content: date first, then every
   section on one page (no tabs), Back at the top left. Opening a record from
   inside it stacks, so Back returns to the record you came from. */
const makeOverlay = (kind) => {
  let root = null;
  let scrim = null;
  let lastFocus = null;
  let onClose = null;
  let stack = [];
  let curOpts = null;

  const close = () => {
    if (!root) return;
    const r = root;
    const s = scrim;
    r.classList.remove("on");
    s.classList.remove("on");
    root = null;
    scrim = null;
    stack = [];
    curOpts = null;
    setTimeout(() => { r.remove(); s.remove(); }, 260);
    document.removeEventListener("keydown", onKey);
    App.Tip.hide();
    if (onClose) onClose();
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  };
  const back = () => {
    if (kind === "drawer" && stack.length) {
      const prev = stack.pop();
      if (prev.reopen) {
        curOpts = null;
        prev.reopen();
      } else {
        paint(prev);
      }
      return;
    }
    close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); back(); }
    if (e.key === "Tab" && root) {
      const f = App.$$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', root).filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };

  const plain = (t) => (typeof t === "string" ? t.replace(/<[^>]+>/g, "") : "Details");
  const paint = (opts) => {
    curOpts = opts;
    const { meta, title, body, tabs, onMount, label, when } = opts;
    root.setAttribute("aria-label", label || plain(title));
    root.classList.toggle("wide", !!opts.wide);
    const backLabel = stack.length ? `Back to ${App.esc(plain(stack[stack.length - 1].title).split(" ")[0])}` : "Back";
    const page = kind === "drawer";
    // Sections: every tab becomes a titled section on the same page.
    // Non-tab drawers wrap their body in a full-width 12-column section so grid children never collapse.
    const secs = tabs && tabs.length
      ? tabs.map((t) => `<section class="ov-sec${t.plain ? " plain" : ""}" data-sec="${App.esc(t.id)}" style="--span:${t.span || 12}">${t.label ? `<h3 class="ov-sec-title">${t.label}</h3>` : ""}<div class="ov-sec-body"></div></section>`).join("")
      : (page ? `<section class="ov-sec" style="--span:12"><div class="ov-sec-body"></div></section>` : `<div class="ov-sec-body"></div>`);
    const jump = "";
    root.innerHTML = `<div class="overlay-head">
        ${page ? `<button class="btn ov-back" aria-label="${backLabel}">${App.icon("prev")}<span>${backLabel}</span></button>` : ""}
        ${when ? `<div class="ov-when">${App.dateBig(when.t, when.label)}</div>` : ""}
        ${meta ? `<div class="overlay-meta">${meta}</div>` : ""}
        <h2 class="overlay-title">${title}</h2>
        ${jump}
        ${page ? "" : `<button class="btn icon quiet overlay-close" aria-label="Close">${App.icon("close")}</button>`}
      </div>
      <div class="overlay-body"><div class="overlay-content"></div></div>`;
    const contentEl = App.$(".overlay-content", root);
    contentEl.innerHTML = secs;
    if (tabs && tabs.length) {
      App.$$(".ov-sec", contentEl).forEach((sec, i) => {
        const b = App.$(".ov-sec-body", sec);
        b.innerHTML = tabs[i].render();
        App.mountCharts(b);
        if (tabs[i].mount) tabs[i].mount(b);
      });
    } else {
      const b = App.$(".ov-sec-body", contentEl);
      b.innerHTML = body;
      App.mountCharts(b);
      if (onMount) onMount(b);
    }
    App.$$("[data-jump]", root).forEach((a) => a.addEventListener("click", (e) => {
      e.preventDefault();
      const t = App.$(`.ov-sec[data-sec="${a.dataset.jump}"]`, root);
      if (t) App.$(".overlay-body", root).scrollTo({ top: t.offsetTop - 8, behavior: "smooth" });
    }));
    const cl = App.$(".overlay-close", root);
    if (cl) cl.addEventListener("click", close);
    const bk = App.$(".ov-back", root);
    if (bk) bk.addEventListener("click", back);
    App.$(".overlay-body", root).scrollTop = 0;
    App.syncSwitches(root, false);
    requestAnimationFrame(() => (bk || cl || root).focus({ preventScroll: true }));
  };

  const open = (opts) => {
    if (root) {
      const sameRecord = curOpts && (
        opts.replace
        || (opts.recordKey && curOpts.recordKey === opts.recordKey)
        || (plain(curOpts.title) === plain(opts.title))
      );
      if (kind === "drawer" && curOpts && !sameRecord) stack.push(curOpts);
      onClose = opts.close || onClose;
      paint(opts);
      return root;
    }
    lastFocus = document.activeElement;
    onClose = opts.close || null;
    stack = [];
    scrim = document.createElement("div");
    scrim.className = "scrim";
    scrim.addEventListener("click", close);
    root = document.createElement("div");
    root.className = kind;
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    document.body.appendChild(scrim);
    document.body.appendChild(root);
    paint(opts);
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() => { scrim.classList.add("on"); root.classList.add("on"); });
    return root;
  };
  return { open, close, back, get isOpen() { return !!root; } };
};
App.drawer = makeOverlay("drawer");
App.modal = makeOverlay("modal");

/* --------------------------------------------------------- toast, copy */
App.toast = (msg) => {
  let t = App.$(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(App.toast._t);
  App.toast._t = setTimeout(() => t.classList.remove("on"), 1600);
};
App.copy = async (text) => {
  try { await navigator.clipboard.writeText(text); }
  catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (err) { /* ignore */ }
    ta.remove();
  }
  App.toast("Copied to clipboard");
};

/* ------------------------------------------------------ command palette */
App.palette = (() => {
  let root = null;
  let scrim = null;
  let items = [];
  let sel = 0;
  const index = () => {
    const d = App.data;
    const out = [];
    for (const v of App.nav.flatMap((g) => g.items)) out.push({ label: v.label, type: "Page", go: () => App.go(v.id) });
    for (const i of d.incidents) out.push({ label: `${i.id} ${i.title}`, type: "Incident", go: () => { App.go("incidents"); App.openIncident(i.id); } });
    for (const c of d.changes) out.push({ label: `${c.id} ${c.title}`, type: "Change", go: () => { App.go("changes"); App.openChange(c.id); } });
    for (const s of d.services) out.push({ label: s.name, type: "Service", go: () => { App.go("services"); App.openService(s.id); } });
    for (const r of d.runbooks) out.push({ label: `${r.id} ${r.title}`, type: "Runbook", go: () => { App.go("runbooks"); App.openRunbook(r.id); } });
    for (const s of d.scenarios) out.push({ label: `${s.id} ${s.title}`, type: "Scenario", go: () => { App.go("scenarios"); App.openScenario(s.id); } });
    for (const s of d.test_suites) for (const t of s.tests) out.push({ label: `${t.id} ${t.name}`, type: "Test", go: () => { App.go("tests"); App.openTest(t.id); } });
    return out;
  };
  const render = (q) => {
    const all = index();
    const query = q.trim().toLowerCase();
    items = (query ? all.filter((x) => x.label.toLowerCase().includes(query) || x.type.toLowerCase().includes(query)) : all.filter((x) => x.type === "Page")).slice(0, 40);
    sel = 0;
    const ul = App.$("ul", root);
    ul.innerHTML = items.length
      ? items.map((x, i) => `<li role="option" data-i="${i}" aria-selected="${i === 0}"><span>${App.esc(x.label)}</span><span class="type">${App.esc(x.type)}</span></li>`).join("")
      : '<div class="empty">No matches. Try an incident ID, a service or a test name.</div>';
  };
  const highlight = () => App.$$("li", root).forEach((li, i) => { li.setAttribute("aria-selected", String(i === sel)); if (i === sel) li.scrollIntoView({ block: "nearest" }); });
  const close = () => {
    if (!root) return;
    root.classList.remove("on"); scrim.classList.remove("on");
    const r = root; const s = scrim; root = null; scrim = null;
    setTimeout(() => { r.remove(); s.remove(); }, 180);
  };
  const open = () => {
    if (root) return;
    scrim = document.createElement("div"); scrim.className = "scrim"; scrim.addEventListener("click", close);
    root = document.createElement("div"); root.className = "palette"; root.setAttribute("role", "dialog"); root.setAttribute("aria-label", "Search");
    root.innerHTML = '<input type="text" placeholder="Search pages, incidents, changes, services, runbooks" aria-label="Search" /><ul role="listbox"></ul>';
    document.body.append(scrim, root);
    const input = App.$("input", root);
    render("");
    input.addEventListener("input", () => render(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); highlight(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(0, sel - 1); highlight(); }
      else if (e.key === "Enter" && items[sel]) { const it = items[sel]; close(); it.go(); }
      else if (e.key === "Escape") close();
    });
    root.addEventListener("click", (e) => { const li = e.target.closest("li"); if (li) { const it = items[+li.dataset.i]; close(); it.go(); } });
    requestAnimationFrame(() => { scrim.classList.add("on"); root.classList.add("on"); input.focus(); });
  };
  return { open, close };
})();
