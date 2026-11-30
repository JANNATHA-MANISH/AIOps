/* Hand-built SVG charts. Each chart renders at its container's real pixel
   width (so text stays crisp), redraws on resize, and ships a hover layer:
   a crosshair for lines, a per-mark tooltip for bars, dots and cells. */

App.scale = {
  linear(d0, d1, r0, r1) {
    const k = (r1 - r0) / ((d1 - d0) || 1);
    const f = (v) => r0 + (v - d0) * k;
    f.invert = (p) => d0 + (p - r0) / k;
    return f;
  },
  nice(min, max, count = 5) {
    if (min === max) { max = min + 1; }
    const span = max - min;
    let step = Math.pow(10, Math.floor(Math.log10(span / count)));
    const err = (count * step) / span;
    if (err <= 0.15) step *= 10; else if (err <= 0.35) step *= 5; else if (err <= 0.75) step *= 2;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step);
    return { min: lo, max: hi, step, ticks: ticks.map((t) => +t.toPrecision(12)) };
  },
  timeTicks(t0, t1, maxTicks = 7) {
    const H = 3600e3;
    const D = 24 * H;
    const M = 60e3;
    // Minute steps first, so short windows (an incident's 90 minutes) still get readable ticks.
    const steps = [5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 3 * H, 4 * H, 6 * H, 12 * H, D, 2 * D, 5 * D, 7 * D];
    const span = t1 - t0;
    const step = steps.find((s) => span / s <= maxTicks) || 14 * D;
    const out = [];
    let t = Math.ceil(t0 / step) * step;
    for (; t <= t1; t += step) {
      const iso = new Date(t).toISOString();
      out.push({ t, label: step >= D ? (step >= 5 * D ? App.fmt.date(iso) : App.fmt.day(iso)) : App.fmt.time(iso) });
    }
    return out;
  },
};

App.charts = { reg: new Map(), groups: new Map(), observers: [] };
App.draw = {};

App.chart = (type, opts) => {
  const id = App.uid("c");
  App.charts.reg.set(id, { type, opts });
  const h = opts.height || { line: 200, bars: 180, scatter: 220, hist: 180, spark: 30 }[type] || 0;
  return `<div class="chart chart-${type}" data-chart="${id}" ${h ? `style="min-height:${h}px"` : ""} role="img" aria-label="${App.esc(opts.label || "Chart")}"></div>`;
};

App.mountCharts = (root) => {
  App.$$(".chart[data-chart]", root).forEach((el) => {
    if (el._mounted) return;
    el._mounted = true;
    const spec = App.charts.reg.get(el.dataset.chart);
    if (!spec || !App.draw[spec.type]) return;
    const draw = () => {
      // Skip detached or hidden containers (a page change can land between a
      // resize and its debounced redraw).
      if (!el.isConnected || el.clientWidth === 0) return;
      const w = Math.max(160, Math.round(el.clientWidth));
      if (w === el._w) return;
      el._w = w;
      App.draw[spec.type](el, w, spec.opts);
      // Small charts open big in a popup.
      if (zoomable) el.insertAdjacentHTML("beforeend", `<button type="button" class="chart-zoom" aria-label="Open ${App.esc(spec.opts.label || "chart")} larger" data-zoom="${el.dataset.chart}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg></button>`);
    };
    const zoomable = spec.type !== "spark" && !spec.opts.noZoom && !!el.closest(".zoomable, .overlay-content") && !el.closest(".modal");
    if (zoomable) el.classList.add("can-zoom");
    draw();
    const ro = new ResizeObserver(() => { clearTimeout(el._rt); el._rt = setTimeout(draw, 80); });
    ro.observe(el);
    App.charts.observers.push(ro);
  });
};
App.unmountCharts = () => {
  App.charts.observers.forEach((o) => o.disconnect());
  App.charts.observers = [];
  App.charts.groups.clear();
};

const tickW = (labels) => Math.max(...labels.map((l) => String(l).length)) * 6.4 + 10;

const roundTop = (x, y, w, h, r = 4) => {
  if (h <= 0) return "";
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
};
const roundRight = (x, y, w, h, r = 4) => {
  if (w <= 0) return "";
  const rr = Math.min(r, w, h / 2);
  return `M${x},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h - rr}Q${x + w},${y + h} ${x + w - rr},${y + h}H${x}Z`;
};

/* ------------------------------------------------------------------ line */
App.draw.line = (el, w, o) => {
  const h = o.height || 200;
  const n = o.x.length;
  const all = o.series.flatMap((s) => s.values).filter((v) => v != null && !isNaN(v));
  const thrVals = (o.thresholds || []).map((t) => t.y);
  let lo = o.yMin != null ? o.yMin : Math.min(0, ...all, ...thrVals);
  let hi = o.yMax != null ? o.yMax : Math.max(...all, ...thrVals) * 1.08;
  if (hi <= lo) hi = lo + 1;
  const ny = App.scale.nice(lo, hi, o.yTicks || 4);
  if (o.yMin == null) lo = ny.min;
  if (o.yMax == null) hi = ny.max;
  const yFmt = o.yFmt || ((v) => App.fmt.compact(v));
  const ticks = ny.ticks.filter((t) => t >= lo - 1e-9 && t <= hi + 1e-9);
  const padL = o.padL || tickW(ticks.map(yFmt));
  const padR = o.endLabels ? 64 : 12;
  const labelRows = o.markers && !o.hideMarkerLabels && o.markers.some((m) => m.label) ? 2 : 0;
  const padT = 10 + labelRows * 12;
  const padB = 26;
  const x = App.scale.linear(o.x[0], o.x[n - 1], padL, w - padR);
  const y = App.scale.linear(lo, hi, h - padB, padT);
  const parts = [];

  for (const t of ticks) parts.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="tick end" x="${padL - 8}" y="${(y(t) + 3.5).toFixed(1)}">${App.esc(yFmt(t))}</text>`);
  parts.push(`<line class="base-line" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"/>`);

  const xt = o.xType === "num"
    ? App.scale.nice(o.x[0], o.x[n - 1], Math.max(3, Math.floor((w - padL) / 90))).ticks.filter((t) => t >= o.x[0] && t <= o.x[n - 1]).map((t) => ({ t, label: (o.xFmt || String)(t) }))
    : App.scale.timeTicks(o.x[0], o.x[n - 1], Math.max(3, Math.floor((w - padL) / 92)));
  for (const t of xt) parts.push(`<text class="tick mid" x="${x(t.t).toFixed(1)}" y="${h - 8}">${App.esc(t.label)}</text>`);

  // A time cursor: one vertical line at a chosen moment (from the day summary).
  if (o.cursor && o.cursor.x >= o.x[0] && o.cursor.x <= o.x[n - 1]) {
    const cx = x(o.cursor.x);
    parts.push(`<line class="cursor-line ${o.cursor.tone || ""}" x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${padT - 2}" y2="${h - padB}"/><circle class="cursor-dot ${o.cursor.tone || ""}" cx="${cx.toFixed(1)}" cy="${padT - 2}" r="3.5"/>`);
  }
  for (const b of o.bands || []) {
    const x0 = Math.max(padL, x(b.x0));
    const x1 = Math.min(w - padR, x(b.x1));
    if (x1 <= x0) continue;
    parts.push(`<rect class="inc-band ${b.tone || ""}" x="${x0.toFixed(1)}" y="${padT}" width="${Math.max(2, x1 - x0).toFixed(1)}" height="${h - padB - padT}"/>`);
    if (b.label && x1 - x0 > 24) parts.push(`<text class="inc-label ${b.tone || ""}" x="${(x0 + 4).toFixed(1)}" y="${padT + 11}">${App.esc(b.label)}</text>`);
  }
  for (const t of o.thresholds || []) {
    if (t.y < lo || t.y > hi) continue;
    parts.push(`<line class="threshold" x1="${padL}" x2="${w - padR}" y1="${y(t.y).toFixed(1)}" y2="${y(t.y).toFixed(1)}"/>`);
    if (t.label) parts.push(`<text class="threshold-label" x="${w - padR - 4}" y="${(y(t.y) - 5).toFixed(1)}" text-anchor="end">${App.esc(t.label)}</text>`);
  }
  const rowEnds = labelRows ? [-Infinity, -Infinity] : [-Infinity, -Infinity, -Infinity];
  for (const m of o.markers || []) {
    const mx = x(m.x);
    if (mx < padL - 1 || mx > w - padR + 1) continue;
    if (o.markerLines !== false) parts.push(`<line class="marker" x1="${mx.toFixed(1)}" x2="${mx.toFixed(1)}" y1="${labelRows ? 0 : padT}" y2="${h - padB}"/>`);
    parts.push(`<circle class="marker-dot ${m.solid ? "solid" : ""}" cx="${mx.toFixed(1)}" cy="${h - padB}" r="4"/>`);
    if (m.label && !o.hideMarkerLabels) {
      // Stagger labels onto up to three rows instead of letting them collide.
      const lw = m.label.length * 5.6 + 8;
      const flip = mx + 5 + lw > w - padR;
      const x0 = flip ? mx - 5 - lw : mx + 5;
      const row = rowEnds.findIndex((end) => x0 > end + 4);
      if (row >= 0) {
        rowEnds[row] = x0 + lw;
        parts.push(`<text class="marker-label" x="${(flip ? mx - 5 : mx + 5).toFixed(1)}" y="${labelRows ? 9 + row * 12 : padT + 10 + row * 12}" text-anchor="${flip ? "end" : "start"}">${App.esc(m.label)}</text>`);
      }
    }
  }

  const path = (vals) => {
    let d = "";
    let pen = false;
    vals.forEach((v, i) => {
      if (v == null || isNaN(v)) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(o.x[i]).toFixed(1)},${y(Math.max(lo, Math.min(hi, v))).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  for (const s of o.series) {
    if (s.area) parts.push(`<path class="area" d="${path(s.values)}L${x(o.x[n - 1]).toFixed(1)},${y(Math.max(lo, 0))}L${x(o.x[0]).toFixed(1)},${y(Math.max(lo, 0))}Z"/>`);
  }
  for (const s of o.series) parts.push(`<path class="ln ${s.tone || "s1"} ${s.dashed ? "dashed" : ""}" d="${path(s.values)}"/>`);

  if (o.endLabels) {
    let lastY = -99;
    const ends = o.series.map((s) => ({ s, v: s.values[n - 1] })).filter((e) => e.v != null).sort((a, b) => y(a.v) - y(b.v));
    for (const e of ends) {
      const yy = y(e.v);
      parts.push(`<circle class="end-dot ${e.s.tone === "s2" ? "s2" : "s1"}" cx="${x(o.x[n - 1]).toFixed(1)}" cy="${yy.toFixed(1)}" r="4"/>`);
      if (yy - lastY > 13) { parts.push(`<text class="end-label ${e.s.tone === "s2" ? "muted" : ""}" x="${(w - padR + 8).toFixed(1)}" y="${(yy + 4).toFixed(1)}">${App.esc((e.s.fmt || yFmt)(e.v))}</text>`); lastY = yy; }
    }
  }
  parts.push(`<line class="crosshair" x1="0" x2="0" y1="${padT}" y2="${h - padB}"/>`);
  o.series.forEach((s, k) => parts.push(`<circle class="hover-dot ${s.tone || "s1"}" data-k="${k}" r="4.5" cx="0" cy="0"/>`));
  parts.push(`<rect class="hit" x="${padL}" y="0" width="${w - padL - padR}" height="${h - padB + 4}"/>`);
  // Where the AI acted: a violet four-point star on the line itself.
  const aiPts = (o.ai || []).filter((p) => p.x >= o.x[0] && p.x <= o.x[n - 1]);
  aiPts.forEach((p, k) => {
    const idx = Math.max(0, Math.min(n - 1, Math.round(((p.x - o.x[0]) / (o.x[n - 1] - o.x[0])) * (n - 1))));
    const v = o.series[0].values[idx];
    const sx = x(p.x);
    const sy = y(Math.max(lo, Math.min(hi, v == null ? lo : v)));
    const r = 7.5;
    // The star turns green once the AI has resolved the problem; before that it stays violet.
    const resolved = p.tone === "ok" || !!p.resolved || /resolv|^AI fix/i.test(p.label || "");
    parts.push(`<g class="ai-star ${resolved ? "resolved" : ""}" data-ai="${k}" tabindex="0" role="button" aria-label="${App.esc(p.label || "AI action")}"><circle class="ai-halo" cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="11"/><path d="M${sx},${sy - r}Q${sx},${sy} ${sx + r},${sy}Q${sx},${sy} ${sx},${sy + r}Q${sx},${sy} ${sx - r},${sy}Q${sx},${sy} ${sx},${sy - r}Z"/></g>`);
  });

  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" tabindex="0" aria-label="${App.esc(o.label || "Line chart")}. Use left and right arrow keys to read values.">${parts.join("")}</svg>`;
  const svg = el.querySelector("svg");
  svg.querySelectorAll(".ai-star").forEach((g) => {
    const p = aiPts[+g.dataset.ai];
    g.addEventListener("pointerenter", (e) => { e.stopPropagation(); App.Tip.show(p.tip, e.clientX, e.clientY); });
    g.addEventListener("pointermove", (e) => { e.stopPropagation(); App.Tip.move(e.clientX, e.clientY); });
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("click", (e) => { e.stopPropagation(); App.Tip.hide(); if (p.onClick) p.onClick(); });
    g.addEventListener("keydown", (e) => { if (e.key === "Enter" && p.onClick) p.onClick(); });
  });
  const cross = svg.querySelector(".crosshair");
  const dots = svg.querySelectorAll(".hover-dot");
  let current = -1;

  const ownRows = (i) => o.series.map((s) => ({ key: s.tone || "s1", label: s.name, value: s.values[i] == null ? "–" : (s.fmt || yFmt)(s.values[i]) }));
  const content = (i) => {
    const head = o.xTipFmt ? o.xTipFmt(o.x[i]) : (o.xType === "num" ? String(o.x[i]) : App.fmt.full(new Date(o.x[i]).toISOString()));
    // Synced small multiples share one moment in time, so list every chart's value.
    const members = o.group ? (App.charts.groups.get(o.group) || []).filter((c) => document.body.contains(c.el)) : [];
    const rows = members.length > 1 && o.syncRows !== false
      ? members.flatMap((c) => (c.el === el ? ownRows(i) : c.rows(i)).map((r) => ({ ...r, label: r.label })))
      : ownRows(i);
    const text = [];
    for (const b of o.bands || []) if (o.x[i] >= b.x0 && o.x[i] <= b.x1) text.push(b.tip || b.label);
    const tol = (o.x[n - 1] - o.x[0]) / n * 1.5;
    for (const m of o.markers || []) if (Math.abs(o.x[i] - m.x) <= tol) text.push(m.tip || m.label);
    const timeX = !o.xTipFmt && o.xType !== "num";
    return App.tt({ head, when: timeX ? new Date(o.x[i]).toISOString() : null, title: o.tipTitle, rows, text, foot: o.hint });
  };
  const show = (i, cx, cy, fromSync) => {
    if (i < 0 || i >= n) return;
    current = i;
    const px = x(o.x[i]);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px);
    dots.forEach((d) => {
      const v = o.series[+d.dataset.k].values[i];
      if (v == null) { d.style.opacity = 0; return; }
      d.style.opacity = "";
      d.setAttribute("cx", px); d.setAttribute("cy", y(Math.max(lo, Math.min(hi, v))));
    });
    el.classList.add("hovering");
    if (!fromSync) {
      const r = svg.getBoundingClientRect();
      App.Tip.show(content(i), cx != null ? cx : r.left + px, cy != null ? cy : r.top + 20);
      if (o.group) for (const other of App.charts.groups.get(o.group) || []) if (other.el !== el) other.show(i);
    }
  };
  const hide = (fromSync) => {
    el.classList.remove("hovering");
    current = -1;
    if (!fromSync) {
      App.Tip.hide();
      if (o.group) for (const other of App.charts.groups.get(o.group) || []) if (other.el !== el) other.hide();
    }
  };
  const idxAt = (clientX) => {
    const r = svg.getBoundingClientRect();
    const v = x.invert(clientX - r.left);
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < n; i++) { const d = Math.abs(o.x[i] - v); if (d < bd) { bd = d; best = i; } }
    return best;
  };
  const hit = svg.querySelector(".hit");
  hit.addEventListener("pointermove", (e) => show(idxAt(e.clientX), e.clientX, e.clientY));
  hit.addEventListener("pointerleave", () => hide());
  if (o.onClick) hit.addEventListener("click", (e) => o.onClick(idxAt(e.clientX)));
  svg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const i = Math.max(0, Math.min(n - 1, (current < 0 ? n - 1 : current) + (e.key === "ArrowRight" ? 1 : -1)));
      const r = svg.getBoundingClientRect();
      show(i, r.left + x(o.x[i]), r.top + 24);
    } else if (e.key === "Escape") hide();
  });
  svg.addEventListener("blur", () => hide());
  if (o.group) {
    const list = (App.charts.groups.get(o.group) || []).filter((c) => document.body.contains(c.el) && c.el !== el);
    list.push({ el, show: (i) => show(i, null, null, true), hide: () => hide(true), rows: ownRows });
    // Keep members in page order, so tooltip rows read top to bottom.
    list.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    App.charts.groups.set(o.group, list);
  }
};

/* ------------------------------------------------------------ columns */
App.draw.bars = (el, w, o) => {
  const h = o.height || 180;
  const n = o.categories.length;
  const k = o.series.length;
  const totals = o.categories.map((_, i) => (o.stacked ? o.series.reduce((a, s) => a + (s.values[i] || 0), 0) : Math.max(...o.series.map((s) => s.values[i] || 0))));
  const ny = App.scale.nice(0, Math.max(1, ...totals) * 1.05, 4);
  const yFmt = o.yFmt || App.fmt.compact;
  const padL = tickW(ny.ticks.map(yFmt));
  const padR = 8;
  const padT = 14;
  const padB = 24;
  const band = (w - padL - padR) / n;
  const y = App.scale.linear(0, ny.max, h - padB, padT);
  const parts = [];
  for (const t of ny.ticks) parts.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="tick end" x="${padL - 8}" y="${(y(t) + 3.5).toFixed(1)}">${App.esc(yFmt(t))}</text>`);
  const every = o.labelEvery || Math.max(1, Math.ceil(n / Math.floor((w - padL) / 46)));
  const barW = o.stacked || k === 1 ? Math.min(24, band * 0.62) : Math.min(12, (band * 0.72 - 2 * (k - 1)) / k);
  const groupW = o.stacked || k === 1 ? barW : barW * k + 2 * (k - 1);
  o.categories.forEach((c, i) => {
    const cx = padL + band * i + band / 2;
    let g = `<g class="bar-group" tabindex="0" data-i="${i}" role="img" aria-label="${App.esc(c)}">`;
    g += `<rect class="bar-hit" x="${(padL + band * i).toFixed(1)}" y="${padT}" width="${band.toFixed(1)}" height="${h - padB - padT}"/>`;
    if (o.stacked) {
      let acc = 0;
      const segs = o.series.map((s, sk) => ({ s, sk, v: s.values[i] || 0 })).filter((x) => x.v > 0);
      segs.forEach((seg, j) => {
        const y0 = y(acc);
        const y1 = y(acc + seg.v);
        const top = j === segs.length - 1;
        const hh = Math.max(1, y0 - y1 - (j > 0 ? 2 : 0));
        const yy = y1;
        g += top ? `<path class="bar ${seg.s.tone || "s1"}" d="${roundTop(cx - barW / 2, yy, barW, hh)}"/>` : `<rect class="bar ${seg.s.tone || "s1"}" x="${(cx - barW / 2).toFixed(1)}" y="${yy.toFixed(1)}" width="${barW.toFixed(1)}" height="${hh.toFixed(1)}"/>`;
        acc += seg.v;
      });
    } else {
      o.series.forEach((s, sk) => {
        const v = s.values[i] || 0;
        const bx = cx - groupW / 2 + sk * (barW + 2);
        const yy = y(v);
        if (v > 0) g += `<path class="bar ${s.tone || "s1"}" d="${roundTop(bx, yy, barW, h - padB - yy)}"/>`;
      });
    }
    g += `<rect class="bar-focus" x="${(padL + band * i + 1).toFixed(1)}" y="${padT}" width="${(band - 2).toFixed(1)}" height="${h - padB - padT}" rx="4"/></g>`;
    parts.push(g);
    if (i % every === 0) parts.push(`<text class="tick mid" x="${cx.toFixed(1)}" y="${h - 8}">${App.esc(o.tickFmt ? o.tickFmt(c, i) : c)}</text>`);
  });
  parts.push(`<line class="base-line" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"/>`);
  if (o.valueLabel === "max") {
    const i = totals.indexOf(Math.max(...totals));
    const cx = padL + band * i + band / 2;
    parts.push(`<text class="value-label" x="${cx.toFixed(1)}" y="${(y(totals[i]) - 5).toFixed(1)}" text-anchor="middle">${App.esc(yFmt(totals[i]))}</text>`);
  }
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  const tip = (i) => (o.tip ? o.tip(i) : App.tt({ head: o.categories[i], rows: o.series.map((s) => ({ key: s.tone || "s1", label: s.name, value: (s.fmt || yFmt)(s.values[i] || 0) })), foot: o.hint }));
  App.$$(".bar-group", el).forEach((g) => {
    const i = +g.dataset.i;
    g.addEventListener("pointermove", (e) => App.Tip.show(tip(i), e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(tip(i), 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
    if (o.onClick) { g.style.cursor = "pointer"; g.addEventListener("click", () => o.onClick(i)); g.addEventListener("keydown", (e) => { if (e.key === "Enter") o.onClick(i); }); }
  });
};

/* ------------------------------------------------------ horizontal bars */
App.draw.hbars = (el, w, o) => {
  const rowH = o.rowH || 34;
  const h = o.rows.length * rowH + (o.threshold ? 22 : 6);
  const labelW = o.labelW || 132;
  const valueW = 64;
  const max = o.max || Math.max(...o.rows.map((r) => r.value), o.threshold ? o.threshold.value : 0) * 1.05;
  const x = App.scale.linear(0, max, labelW, w - valueW);
  const fmt = o.fmt || ((v) => App.fmt.num(v, 2));
  const parts = [];
  o.rows.forEach((r, i) => {
    const y0 = i * rowH + 6;
    const bh = Math.min(14, rowH - 16);
    const yy = y0 + (rowH - bh) / 2 - 4;
    parts.push(`<g class="bar-group" tabindex="0" data-i="${i}" role="img" aria-label="${App.esc(r.label)} ${App.esc(fmt(r.value))}">
      <rect class="bar-hit" x="0" y="${y0 - 4}" width="${w}" height="${rowH}"/>
      <text class="cat-label ${r.strong ? "strong" : ""}" x="0" y="${(yy + bh / 2 + 4).toFixed(1)}">${App.esc(r.label)}</text>
      <rect class="bar ghost" x="${labelW}" y="${yy.toFixed(1)}" width="${Math.max(0, w - valueW - labelW).toFixed(1)}" height="${bh}" rx="3"/>
      <path class="bar ${r.tone || "s1"}" d="${roundRight(labelW, yy, Math.max(2, x(r.value) - labelW), bh, 3)}"/>
      <text class="value-label" x="${(w - valueW + 10).toFixed(1)}" y="${(yy + bh / 2 + 4).toFixed(1)}">${App.esc(fmt(r.value))}</text></g>`);
  });
  if (o.threshold) {
    const tx = x(o.threshold.value);
    parts.push(`<line class="threshold" x1="${tx.toFixed(1)}" x2="${tx.toFixed(1)}" y1="0" y2="${h - 16}"/><text class="threshold-label" x="${tx.toFixed(1)}" y="${h - 3}" text-anchor="middle">${App.esc(o.threshold.label)}</text>`);
  }
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".bar-group", el).forEach((g) => {
    const r = o.rows[+g.dataset.i];
    const html = r.tip || App.tt({ title: r.label, rows: [{ key: r.tone || "s1", label: o.valueName || "Value", value: fmt(r.value) }], text: r.sub });
    g.addEventListener("pointermove", (e) => App.Tip.show(html, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(html, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
    if (r.onClick) { g.style.cursor = "pointer"; g.addEventListener("click", r.onClick); }
  });
};

/* ---------------------------------- paired horizontal bars (two series) */
App.draw.pairs = (el, w, o) => {
  const k = o.series.length;
  const bh = 8;
  const gap = 3;
  const rowH = Math.max(36, k * bh + (k - 1) * gap + 22);
  const h = o.rows.length * rowH + 26;
  const labelW = o.labelW || 130;
  const max = App.scale.nice(0, Math.max(...o.rows.flatMap((r) => r.values)) * 1.05, 4);
  const x = App.scale.linear(0, max.max, labelW, w - 34);
  const fmt = o.fmt || App.fmt.int;
  const parts = [];
  for (const t of max.ticks) parts.push(`<line class="grid-line" x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="0" y2="${h - 22}"/><text class="tick mid" x="${x(t).toFixed(1)}" y="${h - 6}">${App.esc(fmt(t))}</text>`);
  o.rows.forEach((r, i) => {
    const y0 = i * rowH;
    const block = k * bh + (k - 1) * gap;
    const top = y0 + (rowH - block) / 2;
    let g = `<g class="bar-group" tabindex="0" data-i="${i}" role="img" aria-label="${App.esc(r.label)}: ${o.series.map((s, j) => `${s.name} ${fmt(r.values[j])}`).join(", ")}">
      <rect class="bar-hit" x="0" y="${y0}" width="${w}" height="${rowH}"/>
      <text class="cat-label" x="0" y="${(y0 + rowH / 2 + 4).toFixed(1)}">${App.esc(r.label)}</text>`;
    o.series.forEach((s, j) => {
      const yy = top + j * (bh + gap);
      const v = r.values[j];
      g += `<path class="bar ${s.tone || "s1"}" d="${roundRight(labelW, yy, Math.max(2, x(v) - labelW), bh, 3)}"/>`;
      g += `<text class="value-label ${j ? "muted" : ""}" x="${(Math.max(labelW + 2, x(v)) + 6).toFixed(1)}" y="${(yy + bh - 0.5).toFixed(1)}">${App.esc(fmt(v))}</text>`;
    });
    parts.push(`${g}</g>`);
  });
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".bar-group", el).forEach((g) => {
    const i = +g.dataset.i;
    const html = o.tip ? o.tip(i) : App.tt({ title: o.rows[i].label, rows: o.series.map((s, j) => ({ key: App.legendKey(s.tone || "s1"), label: s.name, value: fmt(o.rows[i].values[j]) })) });
    g.addEventListener("pointermove", (e) => App.Tip.show(html, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(html, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
    if (o.onClick) { g.style.cursor = "pointer"; g.addEventListener("click", () => o.onClick(i)); }
  });
};

/* ------------------------------------------------------------ dumbbell */
App.draw.dumbbell = (el, w, o) => {
  const rowH = o.rowH || 30;
  const top = 8;
  const h = o.rows.length * rowH + 30;
  const labelW = o.labelW || 136;
  const x = App.scale.linear(o.domain[0], o.domain[1], labelW + 8, w - 16);
  const fmt = o.fmt || ((v) => v.toFixed(2));
  const parts = [];
  const ticks = App.scale.nice(o.domain[0], o.domain[1], 4).ticks.filter((t) => t >= o.domain[0] && t <= o.domain[1]);
  for (const t of ticks) parts.push(`<line class="grid-line" x1="${x(t).toFixed(1)}" x2="${x(t).toFixed(1)}" y1="${top}" y2="${h - 22}"/><text class="tick mid" x="${x(t).toFixed(1)}" y="${h - 6}">${App.esc(fmt(t))}</text>`);
  if (o.threshold != null) parts.push(`<line class="threshold" x1="${x(o.threshold).toFixed(1)}" x2="${x(o.threshold).toFixed(1)}" y1="${top}" y2="${h - 22}"/>`);
  o.rows.forEach((r, i) => {
    const cy = top + i * rowH + rowH / 2;
    const xa = x(Math.max(o.domain[0], r.a));
    const xb = x(Math.max(o.domain[0], r.b));
    parts.push(`<g class="bar-group" tabindex="0" data-i="${i}" role="img" aria-label="${App.esc(r.label)}: ${App.esc(o.aName)} ${fmt(r.a)}, ${App.esc(o.bName)} ${fmt(r.b)}">
      <rect class="bar-hit" x="0" y="${cy - rowH / 2}" width="${w}" height="${rowH}"/>
      <text class="cat-label" x="0" y="${cy + 4}">${App.esc(r.label)}</text>
      <line class="dumb-line" x1="${xa.toFixed(1)}" x2="${xb.toFixed(1)}" y1="${cy}" y2="${cy}"/>
      <circle class="dot ring" cx="${xa.toFixed(1)}" cy="${cy}" r="5"/>
      <circle class="dot ${o.threshold != null && r.b < o.threshold ? "danger" : "filled"}" cx="${xb.toFixed(1)}" cy="${cy}" r="5"/></g>`);
  });
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".bar-group", el).forEach((g) => {
    const r = o.rows[+g.dataset.i];
    const html = App.tt({ title: r.label, rows: [{ key: App.dotKey("ok"), label: o.aName, value: fmt(r.a) }, { key: App.dotKey("critical"), label: o.bName, value: fmt(r.b) }, { key: null, label: "Change", value: App.fmt.signed((r.b - r.a) * (o.deltaScale || 100), 1, o.deltaUnit || " pts") }], text: r.note });
    g.addEventListener("pointermove", (e) => App.Tip.show(html, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(html, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
  });
};

/* -------------------------------------------------------------- heatmap */
App.draw.heat = (el, w, o) => {
  const nr = o.rows.length;
  const nc = o.cols.length;
  const labelW = o.labelW || 128;
  const cell = Math.max(20, Math.min(o.maxCell || 56, Math.floor((w - labelW - 4) / nc)));
  const cw = o.stretch ? Math.max(cell, Math.floor((w - labelW - 4) / nc)) : cell;
  const h = nr * cell + 26;
  const max = o.max || Math.max(...o.values.flat());
  const parts = [];
  if (cw >= 34 || o.colLabels) o.cols.forEach((c, j) => parts.push(`<text class="tick mid" x="${labelW + j * cw + cw / 2}" y="${nr * cell + 18}">${App.esc(c)}</text>`));
  o.values.forEach((row, i) => {
    parts.push(`<text class="cat-label" x="0" y="${i * cell + cell / 2 + 4}">${App.esc(o.rows[i])}</text>`);
    row.forEach((v, j) => {
      const t = v === 0 ? 0 : (o.rowColors ? 0.55 : 0.06) + (o.rowColors ? 0.45 : 0.94) * Math.sqrt(v / max);
      const dark = t > 0.55;
      parts.push(`<rect class="cell" tabindex="0" data-i="${i}" data-j="${j}" x="${labelW + j * cw + 1}" y="${i * cell + 1}" width="${cw - 2}" height="${cell - 2}" rx="3" fill="${v === 0 ? "var(--heat-0)" : (o.rowColors && o.rowColors[i]) || "var(--heat-1)"}" fill-opacity="${v === 0 ? 1 : t.toFixed(3)}"/>`);
      if ((cell >= 26 || (o.rowColors && cell >= 18)) && v > 0) parts.push(`<text class="cell-label" x="${labelW + j * cw + cw / 2}" y="${i * cell + cell / 2 + 3.5}" text-anchor="middle" fill="${o.rowColors ? "#fff" : dark ? "var(--on-inverse)" : "var(--ink)"}" ${o.rowColors ? 'font-weight="700"' : ""}>${App.esc(o.fmt ? o.fmt(v) : v)}</text>`);
    });
  });
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".cell", el).forEach((c) => {
    const i = +c.dataset.i;
    const j = +c.dataset.j;
    const html = o.tip(i, j);
    c.addEventListener("pointermove", (e) => App.Tip.show(html, e.clientX, e.clientY));
    c.addEventListener("pointerleave", () => App.Tip.hide());
    c.addEventListener("focus", () => App.Tip.show(html, 0, 0, c));
    c.addEventListener("blur", () => App.Tip.hide());
  });
};

/* ------------------------------------------------- strip (dot timeline) */
App.draw.strip = (el, w, o) => {
  const laneH = o.laneH || 38;
  const labelW = o.labelW || 96;
  const h = o.lanes.length * laneH + 28;
  const x = App.scale.linear(o.x0, o.x1, labelW + 10, w - 14);
  const parts = [];
  const ticks = App.scale.timeTicks(o.x0, o.x1, Math.max(3, Math.floor((w - labelW) / 90)));
  for (const t of ticks) parts.push(`<line class="grid-line" x1="${x(t.t).toFixed(1)}" x2="${x(t.t).toFixed(1)}" y1="0" y2="${h - 24}"/><text class="tick mid" x="${x(t.t).toFixed(1)}" y="${h - 6}">${App.esc(t.label)}</text>`);
  o.lanes.forEach((l, i) => {
    const cy = i * laneH + laneH / 2;
    parts.push(`<line class="lane-line" x1="${labelW + 10}" x2="${w - 14}" y1="${cy}" y2="${cy}"/><text class="lane-label" x="0" y="${cy + 4}">${App.esc(l.label)}</text>`);
  });
  for (const band of o.bands || []) {
    parts.push(`<rect class="inc-band ${band.tone || ""}" x="${x(band.x0).toFixed(1)}" y="0" width="${Math.max(3, x(band.x1) - x(band.x0)).toFixed(1)}" height="${h - 24}"/>`);
  }
  // Spans: a soft bar in a lane from one moment to another, such as an incident from raised to fixed.
  for (const sp of o.spans || []) {
    const li = o.lanes.findIndex((l) => l.id === sp.lane);
    if (li < 0) continue;
    const cy = li * laneH + laneH / 2;
    const x0 = x(sp.x0);
    parts.push(`<rect class="strip-span ${sp.tone || ""}" x="${x0.toFixed(1)}" y="${(cy - 3).toFixed(1)}" width="${Math.max(4, x(sp.x1) - x0).toFixed(1)}" height="6" rx="3"/>`);
  }
  o.points.forEach((p, k) => {
    const li = o.lanes.findIndex((l) => l.id === p.lane);
    const cy = li * laneH + laneH / 2;
    let cx = x(p.x);
    if (p.star) {
      // The same four-point star as on the line charts: violet when the AI raised it, green once the fix is verified.
      // When the two stars of one incident would sit on top of each other, they move apart a little.
      if (p.pairX != null) {
        const gap = Math.abs(x(p.pairX) - cx);
        if (gap < 22) cx += (p.x <= p.pairX ? -1 : 1) * ((22 - gap) / 2);
      }
      const r = p.r || 7.5;
      parts.push(`<g class="pt ai-star ${p.star === "resolved" ? "resolved" : ""}" tabindex="0" data-k="${k}" role="button" aria-label="${App.esc(p.label || "AI action")}"><circle class="ai-halo" cx="${cx.toFixed(1)}" cy="${cy}" r="11"/><path d="M${cx},${cy - r}Q${cx},${cy} ${cx + r},${cy}Q${cx},${cy} ${cx},${cy + r}Q${cx},${cy} ${cx - r},${cy}Q${cx},${cy} ${cx},${cy - r}Z"/></g>`);
      return;
    }
    parts.push(`<g class="pt" tabindex="0" data-k="${k}" role="img" aria-label="${App.esc(p.label || "")}"><circle class="dot-hit" cx="${cx.toFixed(1)}" cy="${cy}" r="12"/><circle class="dot ${p.kind || "gray"}" cx="${cx.toFixed(1)}" cy="${cy}" r="${p.r || 5}"/></g>`);
  });
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".pt", el).forEach((g) => {
    const p = o.points[+g.dataset.k];
    g.addEventListener("pointermove", (e) => App.Tip.show(p.tip, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(p.tip, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
    if (p.onClick) { g.style.cursor = "pointer"; g.addEventListener("click", p.onClick); g.addEventListener("keydown", (e) => { if (e.key === "Enter") p.onClick(); }); }
  });
};

/* -------------------------------------------------------- scatter (time) */
App.draw.scatter = (el, w, o) => {
  const h = o.height || 220;
  const ys = o.points.map((p) => p.y);
  const ny = App.scale.nice(0, Math.max(...ys) * 1.1, 4);
  const yFmt = o.yFmt || App.fmt.compact;
  const padL = tickW(ny.ticks.map(yFmt));
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const x = App.scale.linear(o.x0, o.x1, padL + 6, w - padR);
  const y = App.scale.linear(0, ny.max, h - padB, padT);
  const parts = [];
  for (const t of ny.ticks) parts.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="tick end" x="${padL - 8}" y="${(y(t) + 3.5).toFixed(1)}">${App.esc(yFmt(t))}</text>`);
  for (const t of App.scale.timeTicks(o.x0, o.x1, Math.max(3, Math.floor((w - padL) / 90)))) parts.push(`<text class="tick mid" x="${x(t.t).toFixed(1)}" y="${h - 8}">${App.esc(t.label)}</text>`);
  parts.push(`<line class="base-line" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"/>`);
  for (const m of o.medians || []) {
    parts.push(`<line class="median-line ${m.tone}" x1="${x(m.x0).toFixed(1)}" x2="${x(m.x1).toFixed(1)}" y1="${y(m.y).toFixed(1)}" y2="${y(m.y).toFixed(1)}"/>`);
    const atEnd = m.anchor === "end";
    parts.push(`<text class="marker-label" x="${(atEnd ? x(m.x1) - 8 : x(m.x0) + 8).toFixed(1)}" y="${(y(m.y) - 6).toFixed(1)}" text-anchor="${atEnd ? "end" : "start"}">${App.esc(m.label)}</text>`);
  }
  if (o.era) {
    const ex = x(o.era.x);
    parts.push(`<line class="era-line" x1="${ex.toFixed(1)}" x2="${ex.toFixed(1)}" y1="${padT - 4}" y2="${h - padB}"/><text class="era-label" x="${(ex + 6).toFixed(1)}" y="${padT + 6}">${App.esc(o.era.label)}</text>`);
  }
  o.points.forEach((p, k) => {
    const cx = x(p.x);
    const cy = y(p.y);
    parts.push(`<g class="pt" tabindex="0" data-k="${k}" role="img" aria-label="${App.esc(p.label || "")}"><circle class="dot-hit" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="12"/><circle class="dot ${p.kind || "filled"}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5"/></g>`);
  });
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".pt", el).forEach((g) => {
    const p = o.points[+g.dataset.k];
    g.addEventListener("pointermove", (e) => App.Tip.show(p.tip, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(p.tip, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
    if (p.onClick) { g.style.cursor = "pointer"; g.addEventListener("click", p.onClick); g.addEventListener("keydown", (e) => { if (e.key === "Enter") p.onClick(); }); }
  });
};

/* ----------------------------------------------------------- sparkline
   Violet line with a low wash. Optional threshold (dashed) and marks for
   confirmed anomalies, breaches and recoveries: marks come from the data,
   never from the line's shape. Tooltip gives value, time, threshold, mark. */
App.draw.spark = (el, w, o) => {
  const h = o.height || 30;
  const v = o.values;
  const thr = o.threshold != null ? o.threshold : null;
  // Draw the threshold only when it sits near the data; otherwise it would flatten
  // the line. It is still listed in the tooltip.
  const drawThr = thr != null && thr <= Math.max(...v) * 1.6 && thr >= Math.min(...v) * 0.4;
  const lo = Math.min(o.min != null ? o.min : Math.min(...v), drawThr ? thr : Infinity);
  const hi = Math.max(o.max != null ? o.max : Math.max(...v), drawThr ? thr : -Infinity);
  const x = App.scale.linear(0, v.length - 1, 2, w - 5);
  const y = App.scale.linear(lo, hi === lo ? lo + 1 : hi, h - 3, 4);
  const d = v.map((val, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(val).toFixed(1)}`).join("");
  const marks = (o.marks || []).filter((m) => m.i >= 0 && m.i < v.length);
  const markAt = new Map(marks.map((m) => [m.i, m]));
  el.innerHTML = `<svg class="spark-svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <path class="spark-area" d="${d}L${x(v.length - 1).toFixed(1)},${h}L${x(0)},${h}Z"/>
    ${drawThr ? `<line class="spark-thr" x1="2" x2="${w - 5}" y1="${y(thr).toFixed(1)}" y2="${y(thr).toFixed(1)}"/>` : ""}
    <path class="spark ${o.ink ? "ink" : ""} ${o.tone || ""}" d="${d}"/>
    ${marks.map((m) => `<circle class="spark-mark ${m.tone || "warn"}" cx="${x(m.i).toFixed(1)}" cy="${y(v[m.i]).toFixed(1)}" r="3.2"/>`).join("")}
    <circle class="spark-end ${o.tone || ""}" cx="${x(v.length - 1).toFixed(1)}" cy="${y(v[v.length - 1]).toFixed(1)}" r="3"/>
    <line class="crosshair" x1="0" x2="0" y1="2" y2="${h}" stroke="var(--ink-2)" opacity="0"/>
    <rect class="hit" x="0" y="0" width="${w}" height="${h}" fill="transparent"/></svg>`;
  const svg = el.querySelector("svg");
  const cross = svg.querySelector(".crosshair");
  const near = (i) => { for (let k = 0; k <= 2; k++) { if (markAt.has(i - k)) return markAt.get(i - k); if (markAt.has(i + k)) return markAt.get(i + k); } return null; };
  svg.querySelector(".hit").addEventListener("pointermove", (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(v.length - 1, Math.round(x.invert(e.clientX - r.left))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("opacity", 1);
    const m = near(i);
    const rows = [{ key: o.tone || "s1", label: o.name || "Value", value: (o.fmt || String)(v[i]) }];
    if (thr != null) rows.push({ key: App.lineKey("warn", true), label: o.thresholdLabel || "Threshold", value: (o.fmt || String)(thr) });
    App.Tip.show(App.tt({ head: o.labels ? o.labels[i] : `Point ${i + 1} of ${v.length}`, rows, text: m ? m.label : undefined }), e.clientX, e.clientY);
  });
  svg.querySelector(".hit").addEventListener("pointerleave", () => { cross.setAttribute("opacity", 0); App.Tip.hide(); });
};

/* ----------------------------------------------- histogram (two series) */
App.draw.hist = (el, w, o) => {
  const h = o.height || 180;
  const bins = o.series[0].values.length;
  const max = Math.max(...o.series.flatMap((s) => s.values));
  const ny = App.scale.nice(0, max * 1.05, 4);
  const yFmt = o.yFmt || ((v) => `${Math.round(v * 100)}%`);
  const padL = tickW(ny.ticks.map(yFmt));
  const padR = 8;
  const padT = 10;
  const padB = 24;
  const band = (w - padL - padR) / bins;
  const y = App.scale.linear(0, ny.max, h - padB, padT);
  const bw = Math.min(10, (band - 4) / 2);
  const parts = [];
  for (const t of ny.ticks) parts.push(`<line class="grid-line" x1="${padL}" x2="${w - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="tick end" x="${padL - 8}" y="${(y(t) + 3.5).toFixed(1)}">${App.esc(yFmt(t))}</text>`);
  for (let i = 0; i < bins; i++) {
    const cx = padL + band * i + band / 2;
    let g = `<g class="bar-group" tabindex="0" data-i="${i}"><rect class="bar-hit" x="${(padL + band * i).toFixed(1)}" y="${padT}" width="${band.toFixed(1)}" height="${h - padB - padT}"/>`;
    o.series.forEach((s, k) => {
      const v = s.values[i];
      const bx = cx - bw - 1 + k * (bw + 2);
      if (v > 0) g += `<path class="bar ${s.tone}" d="${roundTop(bx, y(v), bw, h - padB - y(v), 3)}"/>`;
    });
    parts.push(`${g}</g>`);
    if (i % Math.ceil(bins / 5) === 0) parts.push(`<text class="tick mid" x="${(padL + band * i).toFixed(1)}" y="${h - 8}">${(i / bins).toFixed(1)}</text>`);
  }
  parts.push(`<text class="tick mid" x="${w - padR}" y="${h - 8}">1.0</text><line class="base-line" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"/>`);
  el.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${parts.join("")}</svg>`;
  App.$$(".bar-group", el).forEach((g) => {
    const i = +g.dataset.i;
    const html = App.tt({ head: `Confidence ${(i / bins).toFixed(2)} to ${((i + 1) / bins).toFixed(2)}`, rows: o.series.map((s) => ({ key: s.tone, label: s.name, value: `${(s.values[i] * 100).toFixed(1)}%` })) });
    g.addEventListener("pointermove", (e) => App.Tip.show(html, e.clientX, e.clientY));
    g.addEventListener("pointerleave", () => App.Tip.hide());
    g.addEventListener("focus", () => App.Tip.show(html, 0, 0, g));
    g.addEventListener("blur", () => App.Tip.hide());
  });
};

/* Legend for >= 2 series: line keys mirror line marks, rect keys mirror bars. */
App.legend = (items) => `<div class="legend">${items.map((it) => `<span>${it.kind === "bar"
  ? `<svg viewBox="0 0 18 10"><rect x="4" y="1" width="10" height="8" rx="2" fill="var(--${it.tone || "s1"})"/></svg>`
  : it.kind === "dot" ? `<svg viewBox="0 0 18 10"><circle cx="9" cy="5" r="4" fill="${it.ring ? "var(--surface)" : `var(--${it.tone || "s1"})`}" stroke="${it.ring ? `var(--${it.tone || "ink-2"})` : `var(--${it.tone || "s1"})`}" stroke-width="1.5"/></svg>`
  : it.kind === "dot-gray" ? `<svg viewBox="0 0 18 10"><circle cx="9" cy="5" r="4.5" fill="var(--s2)"/></svg>`
  : it.kind === "band" ? `<svg viewBox="0 0 18 10"><rect x="1" y="0" width="16" height="10" rx="2" fill="var(--${it.tone ? `${it.tone}-soft` : "band"})" stroke="var(--${it.tone ? `${it.tone}-border` : "band-line"})"/></svg>`
  : it.kind === "threshold" ? `<svg viewBox="0 0 18 10"><line x1="1" y1="5" x2="17" y2="5" stroke="var(--warn)" stroke-width="1.5" stroke-dasharray="3 3"/></svg>`
  : `<svg viewBox="0 0 18 10"><line x1="1" y1="5" x2="17" y2="5" stroke="var(--${it.tone || "s1"})" stroke-width="2" stroke-linecap="round" ${it.tone === "s3" || it.dashed ? 'stroke-dasharray="4 3"' : ""}/></svg>`}${App.esc(it.label)}</span>`).join("")}</div>`;

/* Every chart has a table twin, opened from a "Data" button. */
App.dataButton = (title, columns, rows) => {
  const key = App.uid("d");
  App.tableData = App.tableData || new Map();
  App.tableData.set(key, { title, columns, rows });
  return `<button class="btn sm quiet" data-action="show-data" data-key="${key}">${App.icon("table")}Data</button>`;
};
App.on("show-data", (el) => {
  const d = App.tableData.get(el.dataset.key);
  if (!d) return;
  App.drawer.open({
    meta: "Data behind the chart",
    title: App.esc(d.title),
    body: `<div class="table-wrap"><table class="t compact"><thead><tr>${d.columns.map((c, i) => `<th class="${i ? "num" : ""}">${App.esc(c)}</th>`).join("")}</tr></thead>
      <tbody>${d.rows.map((r) => `<tr>${r.map((v, i) => `<td class="${i ? "num" : ""}">${App.esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`,
  });
});

/* Open a chart large in a popup. */
App.zoomChart = (id) => {
  const spec = App.charts.reg.get(id);
  if (!spec) return;
  const o = { ...spec.opts, group: undefined, noZoom: true };
  if (o.height) o.height = Math.max(360, Math.round(o.height * 3));
  if (spec.type === "heat") { o.maxCell = 60; }
  if (spec.type === "dumbbell" || spec.type === "hbars") o.rowH = Math.max(o.rowH || 30, 36);
  App.modal.open({ wide: true, meta: "Chart", title: App.esc(spec.opts.label || "Chart"), body: `<div class="zoom-body">${App.chart(spec.type, o)}</div>` });
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-zoom]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  App.zoomChart(b.dataset.zoom);
}, true);
