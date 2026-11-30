/* Core helpers shared by every module. The build wraps all modules in one
   IIFE that defines `App`, so nothing leaks into the page's global scope
   except window.App (used by the tests and the console). */

const App = (window.App = window.App || {});
App.data = null;
App.views = {};
App.actions = {};

App.esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
App.$ = (sel, root) => (root || document).querySelector(sel);
App.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
App.on = (name, fn) => { App.actions[name] = fn; };
App.uid = (() => { let n = 0; return (p) => `${p || "u"}${++n}`; })();

/* ------------------------------------------------------------ formatting */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n) => String(n).padStart(2, "0");

App.fmt = {
  int: (n) => (n == null || isNaN(n) ? "–" : Math.round(n).toLocaleString("en-US")),
  num: (n, d = 1) => (n == null || isNaN(n) ? "–" : Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })),
  pct: (x, d = 1) => (x == null || isNaN(x) ? "–" : `${(x * 100).toFixed(d)}%`),
  pctv: (v, d = 2) => (v == null || isNaN(v) ? "–" : `${Number(v).toFixed(d)}%`),
  compact: (n) => {
    if (n == null || isNaN(n)) return "–";
    const a = Math.abs(n);
    if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
    if (a >= 1e4) return `${(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
    return Math.round(n).toLocaleString("en-US");
  },
  ms: (v) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`),
  secs: (s) => {
    if (s == null || isNaN(s)) return "–";
    if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
    const m = Math.floor(s / 60);
    const r = Math.round(s % 60);
    return r ? `${m}m ${r}s` : `${m} min`;
  },
  mins: (m) => {
    if (m == null || isNaN(m)) return "–";
    if (m < 1) return `${Math.round(m * 60)} s`;
    if (m < 60) return `${m < 10 ? Number(m).toFixed(1).replace(/\.0$/, "") : Math.round(m)} min`;
    const h = Math.floor(m / 60);
    const r = Math.round(m % 60);
    return r ? `${h} h ${r} min` : `${h} h`;
  },
  date: (iso) => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; },
  day: (iso) => { const d = new Date(iso); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()}`; },
  time: (iso) => { const d = new Date(iso); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; },
  dateTime: (iso) => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; },
  // Full date and time, for timelines: "Sun 29 Nov 2026, 02:51".
  stamp: (iso) => App.fmt.full(iso).replace(/ UTC$/, ""),
  // Short numeric date, dd/mm/yy, and the time on its own.
  dmy: (iso) => { const d = new Date(iso); return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).slice(2)}`; },
  full: (iso) => { const d = new Date(iso); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`; },
  rel: (iso, nowIso) => {
    const diff = (new Date(nowIso) - new Date(iso)) / 60000;
    if (diff < 1) return "just now";
    if (diff < 60) return `${Math.round(diff)} min ago`;
    if (diff < 60 * 24) return `${Math.round(diff / 60)} h ago`;
    const d = Math.round(diff / 1440);
    return d === 1 ? "yesterday" : `${d} days ago`;
  },
  signed: (v, d = 1, unit = "") => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(d)}${unit}`,
  plural: (n, one, many) => `${App.fmt.int(n)} ${n === 1 ? one : many || one + "s"}`,
  value: (v, unit) => {
    if (v == null || isNaN(v)) return "–";
    if (unit === "ms") return `${App.fmt.int(v)} ms`;
    if (unit === "%") return v < 1 ? `${v.toFixed(2)}%` : `${v.toFixed(1)}%`;
    if (unit === "rps") return `${v.toFixed(1)} rps`;
    if (Math.abs(v) < 2 && v % 1 !== 0) return v.toFixed(3);
    return Math.abs(v) >= 100 ? App.fmt.int(v) : Number(v).toFixed(1).replace(/\.0$/, "");
  },
};

App.serviceName = (id) => {
  const s = App.data && App.data.services.find((x) => x.id === id);
  return s ? s.name : id;
};

/* ------------------------------------------------------------------ icons
   Line icons on a 24px grid, 1.6px stroke, drawn for this product. */
App.iconPaths = {
  overview: '<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>',
  services: '<rect x="3.5" y="4" width="17" height="6" rx="2"/><rect x="3.5" y="14" width="17" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
  topology: '<circle cx="12" cy="12" r="3"/><circle cx="4.5" cy="5.5" r="2"/><circle cx="19.5" cy="5.5" r="2"/><circle cx="4.5" cy="18.5" r="2"/><circle cx="19.5" cy="18.5" r="2"/><path d="M6.2 7l3.6 3M17.8 7l-3.6 3M6.2 17l3.6-3M17.8 17l-3.6-3"/>',
  incidents: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  changes: '<circle cx="12" cy="12" r="3.2"/><path d="M3 12h5.8M15.2 12H21"/>',
  deployments: '<path d="M5 15c-1.5 1.5-2 4-2 6 2 0 4.5-.5 6-2"/><path d="M9 15l-3-3c1.5-4 5-8 13-9-1 8-5 11.5-9 13z"/><circle cx="15" cy="9" r="1.6"/>',
  models: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  agents: '<rect x="4" y="7" width="16" height="12" rx="4"/><path d="M12 3v4M9 12.5h.01M15 12.5h.01M9.5 16h5"/>',
  runbooks: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19M9 7h6M9 10.5h6"/>',
  tests: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/>',
  scenarios: '<path d="M9 3h6M10 3v6l-5.5 9.5A1.6 1.6 0 0 0 5.9 21h12.2a1.6 1.6 0 0 0 1.4-2.5L14 9V3"/><path d="M7.5 15h9"/>',
  phases: '<path d="M3 12h18"/><circle cx="6" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v3M12 7v3M18 7v3"/>',
  docs: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 15.5h6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  monitor: '<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20.5h7M12 16.5v4"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor"/>',
  pause: '<rect x="6.5" y="5" width="3.6" height="14" rx="1" fill="currentColor"/><rect x="13.9" y="5" width="3.6" height="14" rx="1" fill="currentColor"/>',
  prev: '<path d="M15 6l-6 6 6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  pin: '<path d="M9 4h6l-1 6 4 3v2H6v-2l4-3z"/><path d="M12 15v5"/>',
  maximize: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
  minimize2: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2H4.5z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  calendar: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  next: '<path d="M9 6l6 6-6 6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8h.01"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  // topology icons
  user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c.8-3.8 3.8-6 7.5-6s6.7 2.2 7.5 6"/>',
  rocket: '<path d="M5.5 15.5c-1.3 1.3-1.8 3.6-1.8 4.8 1.2 0 3.5-.5 4.8-1.8"/><path d="M9.3 14.7l-2-2c1.5-4.1 4.7-7.6 11.7-8.7-1.1 7-4.6 10.2-8.7 11.7z"/><circle cx="14.8" cy="9.2" r="1.5"/>',
  flask: '<path d="M9.5 3.5h5M10.5 3.5v5.5l-5 8.6a1.6 1.6 0 0 0 1.4 2.4h10.2a1.6 1.6 0 0 0 1.4-2.4l-5-8.6V3.5"/><path d="M7.8 14.5h8.4"/>',
  browser: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9h18M6.5 6.8h.01M9 6.8h.01"/>',
  server: '<rect x="4" y="3.5" width="16" height="7" rx="2"/><rect x="4" y="13.5" width="16" height="7" rx="2"/><path d="M8 7h.01M8 17h.01M12 7h4M12 17h4"/>',
  database: '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  chip: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3M10 10h4v4h-4z"/>',
  toggle: '<rect x="3" y="7" width="18" height="10" rx="5"/><circle cx="16" cy="12" r="3"/>',
  package: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9M8 5.3l8 4.4"/>',
  funnel: '<path d="M3.5 5h17l-6.5 7.5V19l-4 1.5v-8z"/>',
  activity: '<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>',
  history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4v4.5H8M12 7.5V12l3 2"/>',
  hub: '<circle cx="12" cy="12" r="2.8"/><circle cx="12" cy="4" r="1.6"/><circle cx="19" cy="16" r="1.6"/><circle cx="5" cy="16" r="1.6"/><path d="M12 5.6v3.6M17.6 15.2l-3.2-1.8M6.4 15.2l3.2-1.8"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l2.8-2.8a4.5 4.5 0 0 0-6.4-6.4L11.5 6"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-2.8 2.8a4.5 4.5 0 0 0 6.4 6.4l1.3-1.2"/>',
  compare: '<circle cx="6" cy="6" r="2.3"/><circle cx="18" cy="18" r="2.3"/><path d="M6 8.3V14a4 4 0 0 0 4 4h5.7M18 15.7V10a4 4 0 0 0-4-4H8.3"/><path d="M13.5 15.5L15.7 18l-2.2 2.5M10.5 3.5L8.3 6l2.2 2.5"/>',
  book: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v15.5H5.5A1.5 1.5 0 0 0 4 21zM20 5.5A1.5 1.5 0 0 0 18.5 4H13v15.5h5.5A1.5 1.5 0 0 1 20 21z"/>',
  vector: '<ellipse cx="12" cy="5.5" rx="7" ry="2.5"/><path d="M5 5.5v13c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-13"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="11" r="1"/><circle cx="13" cy="16" r="1"/>',
  spark: '<path d="M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9-1.9 5.1-1.9-5.1-5.1-1.9 5.1-1.9z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>',
  dashboard: '<rect x="3" y="3.5" width="18" height="17" rx="2.5"/><path d="M3 9h18M9 9v11.5M12.5 13.5h5M12.5 17h3"/>',
  chat: '<path d="M4.5 5.5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5V17.5h-1A1.5 1.5 0 0 1 3 16V7a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M8 10.5h8M8 13.5h5"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M7 9.5l3 2.5-3 2.5M12.5 15h4.5"/>',
  download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M4 19h16"/>',
};

App.icon = (name, cls) => `<svg class="${cls || ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${App.iconPaths[name] || ""}</svg>`;

/* ---------------------------------------------------- status glyphs/chips
   Semantic color plus a distinct shape, and the label always names the state,
   so status never depends on color alone. */
App.glyph = (kind) => {
  const k = {
    critical: '<circle cx="5" cy="5" r="4.2" fill="currentColor"/>',
    high: '<path d="M5 .8l4.2 4.2L5 9.2.8 5z" fill="currentColor"/>',
    warning: '<circle cx="5" cy="5" r="3.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5 1.2a3.8 3.8 0 0 1 0 7.6z" fill="currentColor"/>',
    ok: '<circle cx="5" cy="5" r="3.8" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3.2 5.1l1.3 1.3 2.4-2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
    info: '<circle cx="5" cy="5" r="3.8" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="5" cy="5" r="1.5" fill="currentColor"/>',
    brand: '<path d="M5 .9l1.1 2.9 3 1.2-3 1.1L5 9.1 3.9 6.1.9 5l3-1.2z" fill="currentColor"/>',
    unknown: '<circle cx="5" cy="5" r="3.8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="1.6 1.4"/>',
  }[kind] || "";
  return `<svg class="glyph g-${kind || "unknown"}" viewBox="0 0 10 10" aria-hidden="true">${k}</svg>`;
};

const CHIP = {
  danger: ["Open", "Missing", "Critical", "failed", "Failed", "Regressed", "breach", "Breach", "bypassed", "Missed", "Rolled back", "Reverted", "SEV1", "Down", "ERROR", "Error"],
  high: ["SEV2"],
  warn: ["Mitigating", "Degraded", "flaky", "Flaky", "warning", "Warning", "Fix in progress", "Draft", "Fixed forward", "medium", "In review", "SEV3", "Pending", "Awaiting approval", "At risk", "WARN", "Warn"],
  ok: ["Resolved", "Healthy", "passed", "Passed", "Verified", "Promoted", "Approved", "ok", "OK", "Correct", "Champion", "high", "Met", "Completed"],
  info: ["Challenger", "Investigating", "Processing", "Running", "Executing", "Canary", "INFO", "Info"],
  ghost: ["Suppressed", "SEV4", "low", "Skipped", "skipped", "Standby", "Inactive", "Archived", "Unknown"],
};
App.chipKind = (status) => {
  for (const [k, list] of Object.entries(CHIP)) if (list.includes(status)) return k;
  return "ghost";
};
const GLYPH_FOR = { danger: "critical", high: "high", warn: "warning", ok: "ok", info: "info", brand: "brand", ghost: "unknown" };
App.glyphFor = (status) => GLYPH_FOR[App.chipKind(status)];
App.toneFor = (status) => ({ danger: "danger", high: "high", warn: "warn", ok: "ok", info: "info", ghost: "muted" }[App.chipKind(status)]);
const LABEL = { ok: "OK", breach: "Breach", warning: "Warning", passed: "Passed", failed: "Failed", flaky: "Flaky", skipped: "Skipped",
  high: "High", medium: "Medium", low: "Low", bypassed: "Bypassed", ERROR: "Error", WARN: "Warning", INFO: "Info" };
App.chip = (status, label, extra) => {
  const kind = App.chipKind(status);
  return `<span class="chip ${kind}${extra ? ` ${extra}` : ""}">${App.glyph(GLYPH_FOR[kind])}${App.esc(label || LABEL[status] || status)}</span>`;
};
App.sev = (s) => (s && s !== "—" ? App.chip(s) : '<span class="chip ghost">None</span>');

/* --------------------------------------------------------- tooltip content */
App.lineKey = (tone, dashed) => `<svg class="k" viewBox="0 0 14 8" aria-hidden="true"><line x1="1" y1="4" x2="13" y2="4" stroke="var(--${tone || "s1"})" stroke-width="2" stroke-linecap="round" ${dashed || tone === "s3" ? 'stroke-dasharray="3 2.5"' : ""}/></svg>`;
App.dotKey = (kind) => `<span class="k" style="display:grid;place-items:center">${App.glyph(kind || "critical")}</span>`;

/* Tooltip content in sections, split by hairlines so each kind of information
   reads as its own group: what and when, the values, each event (incident,
   deployment), details, and the note on how to read the chart.
   text items may be strings or events: { kind, text, meta, glyph }. */
/* A moment in time, read three ways: the clock (UTC, as the data), the date,
   and the same moment in the viewer's own time zone. */
App.whenHtml = (iso) => {
  const d = new Date(iso);
  let local = "";
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz !== "UTC" && tz !== "Etc/UTC") {
      const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
      const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
      const z = (d.toLocaleTimeString("en-US", { timeZoneName: "short" }).split(" ").pop()) || "local";
      local = `${day}, ${t} ${z} your time`;
    }
  } catch (e) { /* no Intl */ }
  // Date and time together, as one stamp; your own time zone underneath.
  return `<div class="tt-when"><div class="tt-stamp">${App.esc(App.fmt.stamp(iso))} <small>UTC</small></div>${local ? `<div class="tt-date">${App.esc(local)}</div>` : ""}</div>`;
};
App.tt = ({ head, when, title, rows, text, list, foot } = {}) => {
  const items = [].concat(text || []).filter(Boolean);
  const plain = items.filter((t) => typeof t === "string");
  const events = items.filter((t) => typeof t === "object");
  const hasRows = rows && rows.length;
  const sec = [];
  let top = "";
  if (when) top += App.whenHtml(when);
  else if (head) top += `<div class="tt-head">${App.esc(head)}</div>`;
  if (title) top += `<div class="tt-title">${App.esc(title)}</div>`;
  if (!hasRows) top += plain.map((t) => `<div class="tt-text">${App.esc(t)}</div>`).join("");
  if (top) sec.push(top);
  if (hasRows) {
    let h = '<div class="tt-rows">';
    for (const r of rows) {
      const key = r.key === undefined || r.key === null ? "<span></span>" : r.key.startsWith("<") ? r.key : App.lineKey(r.key);
      h += `${key}<span class="l">${App.esc(r.label)}</span><span class="v">${App.esc(r.value)}</span>`;
    }
    sec.push(`${h}</div>`);
    if (plain.length) sec.push(plain.map((t) => `<div class="tt-text">${App.esc(t)}</div>`).join(""));
  }
  for (const e of events) {
    sec.push(`<div class="tt-event">${App.glyph(e.glyph || "info")}<div><div class="tt-kind">${App.esc(e.kind || "")}</div><div class="tt-ev-text">${App.esc(e.text || "")}</div>${e.meta ? `<div class="tt-ev-meta">${App.esc(e.meta)}</div>` : ""}</div></div>`);
  }
  if (list && list.length) sec.push(`<ul class="tt-list">${list.map(([k, v]) => `<li><b>${App.esc(k)}</b><span>${App.esc(v)}</span></li>`).join("")}</ul>`);
  if (foot) sec.push(`<div class="tt-foot">${App.esc(foot)}</div>`);
  return sec.map((x) => `<div class="tt-sec">${x}</div>`).join("");
};

/* Tooltip registry: rich tooltips are stored by key so attributes stay small. */
App.tips = new Map();
App.tip = (html) => { const k = App.uid("t"); App.tips.set(k, html); return `data-tipk="${k}"`; };
App.tipText = (text) => `data-tip="${App.esc(text)}"`;

/* ----------------------------------------------------------- small blocks */
App.copyBtn = (text, label) => `<button class="btn sm quiet copy" data-action="copy" data-copy="${App.esc(text)}" aria-label="Copy ${App.esc(label || "to clipboard")}">${App.icon("copy")}Copy</button>`;
App.cmd = (text) => `<span class="cmd"><span>${App.esc(text)}</span><button class="btn sm icon quiet" data-action="copy" data-copy="${App.esc(text)}" aria-label="Copy command">${App.icon("copy")}</button></span>`;
App.codeBlock = (text) => `<div class="code-wrap"><pre class="code">${App.esc(text)}</pre>${App.copyBtn(text, "code")}</div>`;
App.infoTip = (html) => `<span class="info-tip" tabindex="0" role="img" aria-label="More about this metric" ${App.tip(html)}>${App.icon("info")}</span>`;

App.meter = ({ label, value, max = 100, mark, valueText, markLabel, tone }) => {
  const w = Math.max(0, Math.min(100, (value / max) * 100));
  const m = mark != null ? `<span class="meter-mark" style="left:calc(${(mark / max) * 100}% - 1px)" ${App.tipText(markLabel || `Target ${mark}`)}></span>` : "";
  const g = tone ? App.glyph({ ok: "ok", warn: "warning", danger: "critical", muted: "unknown" }[tone] || "info") : "";
  return `<div class="meter"><div class="meter-row"><span class="muted">${App.esc(label)}</span><span class="num strong meter-val${tone && tone !== "ok" ? ` t-${tone}` : ""}">${g}${App.esc(valueText != null ? valueText : value)}</span></div>
    <div class="meter-track"><span class="meter-fill${tone ? ` ${tone}` : ""}" style="width:${w}%"></span>${m}</div></div>`;
};

App.historyStrip = (h) => `<span class="hist" aria-label="Last ${h.length} runs: ${h.split("").map((c) => ({ P: "pass", F: "fail", S: "skipped" }[c])).join(", ")}">${h.split("").map((c) => `<i class="${{ P: "p", F: "f", S: "s" }[c]}"></i>`).join("")}</span>`;

App.panel = ({ title, sub, actions, body, cls, foot, id, style }) => `<section class="panel ${cls || ""}" ${id ? `id="${id}"` : ""} ${style ? `style="${style}"` : ""}>
  ${title ? `<div class="panel-head"><div><h2 class="panel-title">${App.esc(title)}</h2>${sub ? `<p class="panel-sub">${sub}</p>` : ""}</div>${actions ? `<div class="panel-actions">${actions}</div>` : ""}</div>` : ""}
  ${body}${foot ? `<div class="panel-foot">${foot}</div>` : ""}</section>`;

App.stat = ({ label, value, unit, delta, info, spark, cls, valueTone }) => `<div class="stat ${cls || ""}">
  <div class="stat-label">${App.esc(label)}${info ? App.infoTip(info) : ""}</div>
  <div class="stat-value${valueTone ? ` t-${valueTone}` : ""}">${value}${unit ? `<small>${App.esc(unit)}</small>` : ""}</div>
  ${delta ? `<div class="stat-delta">${delta}</div>` : ""}
  ${spark ? `<div class="stat-spark">${spark}</div>` : ""}</div>`;

App.pageHead = (title, desc, actions) => `<header class="page-head"><div><h1 class="page-title">${App.esc(title)}</h1>${desc ? `<p class="page-desc">${desc}</p>` : ""}</div>${actions ? `<div class="page-actions">${actions}</div>` : ""}</header>`;

App.seg = (name, options, value, cls) => `<div class="seg ${cls || ""}" role="group" data-seg="${name}">${options.map(([v, l]) => `<button type="button" data-value="${App.esc(v)}" aria-pressed="${v === value}">${App.esc(l)}</button>`).join("")}</div>`;

/* Date first, big: "28/11/26" with the time beside it. Used at the top of
   every record and at the start of every timeline row. */
App.dateBig = (iso, label) => `<span class="date-big">${label ? `<span class="db-l">${App.esc(label)}</span>` : ""}<b>${App.fmt.dmy(iso)}</b><span class="db-t">${App.fmt.time(iso)} UTC</span></span>`;

/* A two-way switch with a sliding thumb: [ A | B ]. Emits segchange like App.seg. */
App.switch2 = (name, options, value, cls) => {
  const i = Math.max(0, options.findIndex(([v]) => v === value));
  return `<div class="switch2 ${cls || ""}" role="group" data-seg="${name}" style="--i:${i};--n:${options.length}"><span class="sw-thumb" aria-hidden="true"></span>${options.map(([v, l]) => `<button type="button" data-value="${App.esc(v)}" aria-pressed="${v === value}">${l}</button>`).join("")}</div>`;
};

/* Service tag in the service's own colour. */
App.svcChip = (id) => `<span class="svc-chip" style="${App.svcPalette ? App.svcPalette(id) : ""}"><i></i>${App.esc(App.serviceName(id))}</span>`;

/* Place each switch's sliding thumb exactly under its pressed option.
   Pass animate=true only on explicit user clicks so live refreshes never replay the slide. */
App.syncSwitches = (root, animate = false) => {
  for (const g of App.$$(".switch2", root || document)) {
    const b = g.querySelector('button[aria-pressed="true"]') || g.querySelector("button");
    if (!b || !b.offsetWidth) continue;
    g.classList.toggle("anim", !!animate);
    g.style.setProperty("--x", `${b.offsetLeft}px`);
    g.style.setProperty("--w", `${b.offsetWidth}px`);
    g.classList.add("ready");
  }
};
