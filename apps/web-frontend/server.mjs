#!/usr/bin/env node
/**
 * Independent Target Web Frontend (Port 8001, Node.js 22 — zero external deps).
 * Serves the live Webcam + YOLO Object Detection UI, forwards frames to
 * BACKEND_API_URL -> MLOPS_INFERENCE_URL (:8003 YOLOv8n), writes daily JSONL logs,
 * and exposes /health, /metrics, /admin/deploy, /admin/rollback for AIOps.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIND_HOST = process.env.BIND_HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8001);
const AIOPS_PORT = Number(process.env.AIOPS_PORT || 8000);
const BACKEND_API_URL = (process.env.BACKEND_API_URL || "http://127.0.0.1:8002").replace(/\/+$/, "");
const LOG_DIR = resolve(process.env.LOG_DIR || join(HERE, "..", "..", "logs", "web-frontend"));
mkdirSync(LOG_DIR, { recursive: true });

const SERVICE_ID = "web-frontend";
const START_MS = Date.now();
const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB for live camera JPEG frames
const UPSTREAM_TIMEOUT_MS = 15_000;

const state = {
  version: "2.4.0",
  previousVersion: "2.3.1",
  fault: null,
  totalRequests: 0,
  total4xx: 0,
  total5xx: 0,
  window: [],
};

function isoNow() {
  return new Date().toISOString();
}

function logFile(day = isoNow().slice(0, 10)) {
  return join(LOG_DIR, `${day}.jsonl`);
}

function writeLog(level, event, extra = {}) {
  const entry = {
    ts: isoNow(),
    service: SERVICE_ID,
    port: PORT,
    version: state.version,
    level,
    event,
    ...extra,
  };
  try {
    appendFileSync(logFile(), `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    /* ignore */
  }
}

function recordSample(ms, status, path) {
  const now = Date.now();
  state.totalRequests += 1;
  if (status >= 400 && status < 500) state.total4xx += 1;
  if (status >= 500) state.total5xx += 1;
  state.window.push({ ts: now, ms, status, path });
  const cutoff = now - 15_000;
  while (state.window.length > 0 && state.window[0].ts < cutoff) state.window.shift();
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function computeMetrics() {
  const now = Date.now();
  const cutoff = now - 15_000;
  while (state.window.length > 0 && state.window[0].ts < cutoff) state.window.shift();
  const n = state.window.length;
  const elapsedSec = Math.max(3, Math.min(15, (now - START_MS) / 1000));
  const rps = Number((n / elapsedSec).toFixed(2));
  const latencies = state.window.map((x) => x.ms).sort((a, b) => a - b);
  const c4 = state.window.filter((x) => x.status >= 400 && x.status < 500).length;
  const c5 = state.window.filter((x) => x.status >= 500).length;
  const err4 = n ? (c4 / n) * 100 : 0;
  const err5 = n ? (c5 / n) * 100 : 0;
  const errPct = n ? ((c4 + c5) / n) * 100 : 0;
  const mem = process.memoryUsage();
  const baseCpu = 14 + Math.min(35, rps * 1.4) + (state.fault === "slow_cdn" ? 18 : 0);
  const memPct = Math.min(92, Number(((mem.rss / (256 * 1024 * 1024)) * 100).toFixed(1)));
  return {
    service: SERVICE_ID,
    name: "Web Frontend",
    kind: "Frontend",
    stack: "Node.js 22, SPA",
    port: PORT,
    version: state.version,
    previous_version: state.previousVersion,
    up: 1,
    active_fault: state.fault,
    ts: isoNow(),
    rps,
    err_pct: Number(errPct.toFixed(3)),
    err_4xx_pct: Number(err4.toFixed(3)),
    err_5xx_pct: Number(err5.toFixed(3)),
    p50_ms: Number(percentile(latencies, 50).toFixed(1)),
    p95_ms: Number(percentile(latencies, 95).toFixed(1)),
    p99_ms: Number(percentile(latencies, 99).toFixed(1)),
    cpu_pct: Number(Math.min(98, baseCpu + (Math.random() - 0.5) * 3).toFixed(1)),
    mem_pct: memPct,
    total_requests: state.totalRequests,
    total_errors: state.total4xx + state.total5xx,
    uptime_s: Math.round((now - START_MS) / 1000),
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((ok, fail) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        fail(new Error("Payload too large"));
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => {
      try {
        ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        ok({});
      }
    });
    req.on("error", fail);
  });
}

const TARGET_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vision Live YOLO Detector (:${PORT})</title>
<style>
  :root {
    --bg: #0b0d12; --panel: #12151e; --panel-2: #171b26; --line: #242a38;
    --ink: #f3f4f6; --muted: #9ca3af; --accent: #7c3aed; --ok: #22c55e; --warn: #f59e0b; --danger: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg); color: var(--ink); min-height: 100vh; padding: 20px;
  }
  .wrap { max-width: 1180px; margin: 0 auto; }
  .top {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    flex-wrap: wrap; margin-bottom: 16px;
  }
  .brand h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -.01em; }
  .brand p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
  .top-links { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .pill {
    display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px;
    border-radius: 999px; font-size: 12px; font-weight: 600;
    background: var(--panel); border: 1px solid var(--line); color: var(--muted);
  }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .pill.live { color: #bbf7d0; border-color: rgba(34,197,94,.35); background: rgba(34,197,94,.08); }
  .pill.live .dot { background: var(--ok); }
  .pill.warn { color: #fde68a; border-color: rgba(245,158,11,.35); background: rgba(245,158,11,.08); }
  .pill.warn .dot { background: var(--warn); }
  .pill.err { color: #fecaca; border-color: rgba(239,68,68,.35); background: rgba(239,68,68,.08); }
  .pill.err .dot { background: var(--danger); }
  .link-btn {
    color: var(--ink); text-decoration: none; font-size: 12px; font-weight: 600;
    padding: 7px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel);
  }
  .link-btn:hover { background: var(--panel-2); }
  .layout { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 16px; align-items: start; }
  @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
  .card {
    background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px;
  }
  .stage-wrap {
    position: relative; width: 100%; aspect-ratio: 4 / 3; background: #07090d;
    border-radius: 10px; overflow: hidden; border: 1px solid var(--line);
    display: flex; align-items: center; justify-content: center;
  }
  video, img#preview-img, canvas#overlay {
    position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
  }
  video { display: block; }
  img#preview-img { display: none; }
  canvas#overlay { pointer-events: none; }
  .stage-msg {
    position: relative; z-index: 2; text-align: center; padding: 20px; max-width: 380px;
    color: var(--muted); font-size: 13px; line-height: 1.5;
  }
  .stage-msg b { color: var(--ink); display: block; margin-bottom: 6px; font-size: 14px; }
  .controls {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    flex-wrap: wrap; margin-top: 12px;
  }
  .btn-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  button, label.file-btn {
    background: #ffffff; color: #0b0d12; border: 1px solid #ffffff; padding: 8px 13px;
    border-radius: 8px; font-size: 12.5px; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
  }
  button.sec, label.file-btn {
    background: var(--panel-2); color: var(--ink); border-color: var(--line);
  }
  button:hover { opacity: .92; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  select {
    background: var(--panel-2); color: var(--ink); border: 1px solid var(--line);
    border-radius: 8px; padding: 7px 10px; font-size: 12px;
  }
  input[type="file"] { display: none; }
  .kpis {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px;
  }
  .kpi {
    background: var(--panel-2); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px;
  }
  .kpi span { display: block; color: var(--muted); font-size: 11px; margin-bottom: 4px; }
  .kpi b { font-size: 16px; font-variant-numeric: tabular-nums; }
  .sec-h {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 12px; font-weight: 600; color: var(--muted); margin: 12px 0 8px;
    text-transform: uppercase; letter-spacing: .04em;
  }
  .det-list {
    display: flex; flex-direction: column; gap: 6px; max-height: 260px; overflow: auto;
  }
  .det-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 10px; border-radius: 8px; background: var(--panel-2); border: 1px solid var(--line);
    font-size: 12.5px;
  }
  .det-cls { font-weight: 600; color: var(--ink); }
  .det-meta { color: var(--muted); font-size: 11.5px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .empty { color: var(--muted); font-size: 12.5px; padding: 14px 10px; text-align: center; border: 1px dashed var(--line); border-radius: 8px; }
  .batch-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
  .b-item { background: var(--panel-2); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .b-item canvas { display: block; width: 100%; height: auto; background: #07090d; }
  .b-meta { padding: 8px 10px; font-size: 12px; }
  .b-meta b { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .b-meta span { color: var(--muted); }
  .stage-wrap.drag { outline: 2px dashed var(--ink); outline-offset: -6px; }
  .pipe-grid {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; font-size: 12px;
  }
  .pipe-item {
    background: var(--panel-2); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px;
    display: flex; justify-content: space-between; gap: 8px;
  }
  .pipe-item span { color: var(--muted); }
  .pipe-item b { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="brand">
      <h1>Vision Live YOLO Detector</h1>
      <p>Captures webcam frames in the browser &rarr; Web Frontend (<code>:${PORT}</code>) &rarr; Backend API &rarr; MLOps YOLOv8n</p>
    </div>
    <div class="top-links">
      <span id="cam-pill" class="pill warn"><span class="dot"></span><span id="cam-status">Requesting camera permission...</span></span>
      <a id="aiops-link" class="link-btn" href="#" target="_blank" rel="noopener">Open AIOps ML</a>
    </div>
  </div>

  <div class="layout">
    <div class="card">
      <div class="stage-wrap">
        <video id="cam" autoplay playsinline muted></video>
        <img id="preview-img" alt="Uploaded frame preview">
        <canvas id="overlay"></canvas>
        <div id="stage-msg" class="stage-msg">
          <b>Camera permission requested</b>
          Allow camera access in your browser to stream live frames to the YOLOv8n backend, or upload an image below.
        </div>
      </div>

      <div class="controls">
        <div class="btn-row">
          <button id="btn-start" type="button">Start Camera</button>
          <button id="btn-stop" type="button" class="sec" disabled>Stop</button>
          <button id="btn-snap" type="button" class="sec" disabled>Detect Frame</button>
          <label class="file-btn">Upload Images<input id="file-in" type="file" accept="image/*" multiple></label>
        </div>
        <div class="btn-row">
          <label for="rate" style="font-size:12px;color:var(--muted);">Interval</label>
          <select id="rate">
            <option value="500">0.5 s</option>
            <option value="1000" selected>1.0 s</option>
            <option value="2000">2.0 s</option>
            <option value="3000">3.0 s</option>
          </select>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="kpis">
        <div class="kpi"><span>Objects Detected</span><b id="k-count">0</b></div>
        <div class="kpi"><span>End-to-End Latency</span><b id="k-lat">-- ms</b></div>
        <div class="kpi"><span>Mean Confidence</span><b id="k-conf">--</b></div>
        <div class="kpi"><span>YOLO Model / Device</span><b id="k-model">yolov8n</b></div>
      </div>

      <div class="sec-h"><span>Live Detections</span><span id="frame-tag">Frame #0</span></div>
      <div id="det-list" class="det-list">
        <div class="empty">Waiting for first camera frame or uploaded image...</div>
      </div>

      <div class="sec-h"><span>Inference Pipeline Stages</span><span id="mode-tag">--</span></div>
      <div class="pipe-grid">
        <div class="pipe-item"><span>YOLO Detect</span><b id="s-yolo">-- ms</b></div>
        <div class="pipe-item"><span>ByteTrack IoU</span><b id="s-track">-- ms</b></div>
        <div class="pipe-item"><span>Re-ID Embed</span><b id="s-reid">-- ms</b></div>
        <div class="pipe-item"><span>Frames Sent</span><b id="s-frames">0</b></div>
      </div>
    </div>
  </div>
</div>

<div class="wrap">
  <div class="card" id="batch-card" style="margin-top:16px;display:none;">
    <div class="sec-h" style="margin-top:0;">
      <span id="batch-title">Image results</span>
      <button id="batch-clear" type="button" class="sec">Clear</button>
    </div>
    <div id="batch-grid" class="batch-grid"></div>
  </div>
</div>
<canvas id="capture" style="display:none;"></canvas>

<script>
(() => {
  const AIOPS_PORT = ${AIOPS_PORT};
  const aiopsLink = document.getElementById("aiops-link");
  aiopsLink.href = window.location.protocol + "//" + window.location.hostname + ":" + AIOPS_PORT + "/";

  const video = document.getElementById("cam");
  const previewImg = document.getElementById("preview-img");
  const overlay = document.getElementById("overlay");
  const capture = document.getElementById("capture");
  const stageMsg = document.getElementById("stage-msg");
  const camPill = document.getElementById("cam-pill");
  const camStatus = document.getElementById("cam-status");
  const btnStart = document.getElementById("btn-start");
  const btnStop = document.getElementById("btn-stop");
  const btnSnap = document.getElementById("btn-snap");
  const fileIn = document.getElementById("file-in");
  const rateSel = document.getElementById("rate");

  const kCount = document.getElementById("k-count");
  const kLat = document.getElementById("k-lat");
  const kConf = document.getElementById("k-conf");
  const kModel = document.getElementById("k-model");
  const detList = document.getElementById("det-list");
  const frameTag = document.getElementById("frame-tag");
  const modeTag = document.getElementById("mode-tag");
  const sYolo = document.getElementById("s-yolo");
  const sTrack = document.getElementById("s-track");
  const sReid = document.getElementById("s-reid");
  const sFrames = document.getElementById("s-frames");

  let stream = null;
  let timer = null;
  let inFlight = false;
  let frameSeq = 0;

  const COLORS = ["#22c55e", "#a78bfa", "#38bdf8", "#f59e0b", "#f472b6", "#34d399", "#fb7185"];

  function setStatus(kind, text) {
    camPill.className = "pill " + kind;
    camStatus.textContent = text;
  }

  function clearOverlay() {
    const ctx = overlay.getContext("2d");
    ctx.clearRect(0, 0, overlay.width, overlay.height);
  }

  function drawBoxes(detections, imgW, imgH) {
    const rect = overlay.getBoundingClientRect();
    const cw = Math.max(1, Math.round(rect.width));
    const ch = Math.max(1, Math.round(rect.height));
    if (overlay.width !== cw || overlay.height !== ch) {
      overlay.width = cw;
      overlay.height = ch;
    }
    const ctx = overlay.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);
    if (!detections || !detections.length || !imgW || !imgH) return;

    // Match object-fit: contain letterbox math
    const scale = Math.min(cw / imgW, ch / imgH);
    const drawnW = imgW * scale;
    const drawnH = imgH * scale;
    const offX = (cw - drawnW) / 2;
    const offY = (ch - drawnH) / 2;

    ctx.lineWidth = 2;
    ctx.font = "600 12px system-ui, -apple-system, sans-serif";

    detections.forEach((d, idx) => {
      const [x1, y1, x2, y2] = d.bbox || [0, 0, 0, 0];
      const rx = offX + x1 * scale;
      const ry = offY + y1 * scale;
      const rw = Math.max(2, (x2 - x1) * scale);
      const rh = Math.max(2, (y2 - y1) * scale);
      const color = COLORS[(d.track_id || idx) % COLORS.length];

      ctx.strokeStyle = color;
      ctx.strokeRect(rx, ry, rw, rh);

      const label = d.class_name + " " + Math.round((d.confidence || 0) * 100) + "% #" + (d.track_id || "-");
      const tw = ctx.measureText(label).width + 10;
      const th = 20;
      const ly = Math.max(offY, ry - th);
      ctx.fillStyle = color;
      ctx.fillRect(rx, ly, tw, th);
      ctx.fillStyle = "#0b0d12";
      ctx.fillText(label, rx + 5, ly + 14);
    });
  }

  function getDets(inf, w, h) {
    const raw = Array.isArray(inf.detections) ? inf.detections : [];
    return raw.map((d) => {
      const n = d.bbox_norm || [0, 0, 0, 0];
      return {
        class_name: d.label || d.class_name || "object",
        confidence: d.conf != null ? d.conf : (d.confidence || 0),
        track_id: d.track_id,
        bbox: [n[0] * w, n[1] * h, n[2] * w, n[3] * h],
      };
    });
  }

  function renderTelemetry(payload, totalMs, imgW, imgH) {
    const inf = (payload && payload.backend && payload.backend.inference) || {};
    const dets = getDets(inf, imgW || 1, imgH || 1);
    const stages = inf.stages || {};

    drawBoxes(dets, imgW, imgH);

    kCount.textContent = String(dets.length);
    kLat.textContent = Math.round(totalMs) + " ms";
    kConf.textContent = inf.mean_confidence != null ? Math.round(inf.mean_confidence * 100) + "%" : "--";
    kModel.textContent = (inf.yolo_model || "yolov8n.pt").replace(/\.pt$/i, "") + " / " + (inf.device || "cpu");
    frameTag.textContent = "Frame #" + frameSeq;
    modeTag.textContent = inf.mode || "yolo_real";
    sYolo.textContent = stages["yolo-detector"] != null ? stages["yolo-detector"] + " ms" : "-- ms";
    sTrack.textContent = stages["bytetrack-tracker"] != null ? stages["bytetrack-tracker"] + " ms" : "-- ms";
    sReid.textContent = stages["reid-embedder"] != null ? stages["reid-embedder"] + " ms" : "-- ms";
    sFrames.textContent = String(frameSeq);

    if (!dets.length) {
      detList.innerHTML = '<div class="empty">No objects detected in this frame (confidence &ge; 0.25).</div>';
      return;
    }
    detList.innerHTML = dets.map((d) => {
      const pct = Math.round((d.confidence || 0) * 100);
      return '<div class="det-row">'
        + '<div><div class="det-cls">' + String(d.class_name) + '</div>'
        + '<div class="det-meta">Track #' + (d.track_id || "-") + '</div></div>'
        + '<div class="det-cls">' + pct + '%</div></div>';
    }).join("");
  }

  async function sendImageSource(sourceEl, srcW, srcH, cameraId) {
    if (inFlight || !srcW || !srcH) return;
    inFlight = true;
    try {
      // Scale down to max 640px wide for fast real-time YOLO inference
      const maxW = 640;
      const scale = srcW > maxW ? maxW / srcW : 1;
      const w = Math.max(64, Math.round(srcW * scale));
      const h = Math.max(64, Math.round(srcH * scale));
      capture.width = w;
      capture.height = h;
      const cctx = capture.getContext("2d");
      cctx.drawImage(sourceEl, 0, 0, w, h);
      const dataUrl = capture.toDataURL("image/jpeg", 0.72);
      frameSeq += 1;

      const t0 = performance.now();
      const res = await fetch("/api/submit-frame", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          camera_id: cameraId,
          frame_id: frameSeq,
          image_b64: dataUrl,
          width: w,
          height: h,
        }),
      });
      const data = await res.json();
      const ms = performance.now() - t0;
      if (!res.ok) {
        setStatus("err", "Backend error (" + res.status + ")");
      } else {
        if (stream) setStatus("live", "Camera live · Detecting");
        renderTelemetry(data, ms, w, h);
      }
    } catch (err) {
      setStatus("err", "Inference error: " + (err && err.message ? err.message : "network"));
    } finally {
      inFlight = false;
    }
  }

  function scheduleLoop() {
    if (timer) clearInterval(timer);
    if (!stream) return;
    const ms = Number(rateSel.value || 1000);
    timer = setInterval(() => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        sendImageSource(video, video.videoWidth, video.videoHeight, "webcam-live");
      }
    }, ms);
  }

  async function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus("err", "Camera API unavailable (use Upload Image)");
      stageMsg.style.display = "block";
      stageMsg.innerHTML = "<b>Camera API unavailable</b>Open this page on <code>localhost</code> or <code>127.0.0.1</code> (or HTTPS), or use Upload Image below.";
      return;
    }
    setStatus("warn", "Requesting camera permission...");
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      previewImg.style.display = "none";
      video.style.display = "block";
      video.srcObject = stream;
      await video.play();
      stageMsg.style.display = "none";
      btnStart.disabled = true;
      btnStop.disabled = false;
      btnSnap.disabled = false;
      setStatus("live", "Camera live · Detecting");
      // Run first detection immediately, then on interval
      setTimeout(() => {
        if (video.videoWidth > 0) sendImageSource(video, video.videoWidth, video.videoHeight, "webcam-live");
      }, 250);
      scheduleLoop();
    } catch (err) {
      stream = null;
      btnStart.disabled = false;
      btnStop.disabled = true;
      btnSnap.disabled = true;
      const reason = err && err.name === "NotAllowedError"
        ? "Camera permission denied"
        : (err && err.message ? err.message : "Unable to access camera");
      setStatus("warn", reason);
      stageMsg.style.display = "block";
      stageMsg.innerHTML = "<b>" + reason + "</b>Click <b>Start Camera</b> to retry permission, or click <b>Upload Image</b> to run YOLOv8n on a photo.";
    }
  }

  function stopCamera() {
    if (timer) { clearInterval(timer); timer = null; }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    video.srcObject = null;
    btnStart.disabled = false;
    btnStop.disabled = true;
    btnSnap.disabled = true;
    clearOverlay();
    stageMsg.style.display = "block";
    stageMsg.innerHTML = "<b>Camera stopped</b>Click <b>Start Camera</b> to resume live YOLO detection, or upload an image.";
    setStatus("warn", "Camera stopped");
  }

  btnStart.addEventListener("click", startCamera);
  btnStop.addEventListener("click", stopCamera);
  btnSnap.addEventListener("click", () => {
    if (video.readyState >= 2 && video.videoWidth > 0) {
      sendImageSource(video, video.videoWidth, video.videoHeight, "webcam-snap");
    }
  });
  rateSel.addEventListener("change", scheduleLoop);

  const batchCard = document.getElementById("batch-card");
  const batchGrid = document.getElementById("batch-grid");
  const batchTitle = document.getElementById("batch-title");
  document.getElementById("batch-clear").addEventListener("click", () => {
    batchGrid.innerHTML = "";
    batchCard.style.display = "none";
  });

  function loadImage(file) {
    return new Promise((ok, fail) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => ok({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); fail(new Error("Not a readable image")); };
      img.src = url;
    });
  }

  function annotatedCanvas(img, dets, w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, w, h);
    const lw = Math.max(2, Math.round(w / 300));
    const fs = Math.max(12, Math.round(w / 45));
    ctx.lineWidth = lw;
    ctx.font = "600 " + fs + "px system-ui, sans-serif";
    dets.forEach((d, idx) => {
      const b = d.bbox || [0, 0, 0, 0];
      const color = COLORS[(d.track_id || idx) % COLORS.length];
      ctx.strokeStyle = color;
      ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      const label = d.class_name + " " + Math.round((d.confidence || 0) * 100) + "%";
      const tw = ctx.measureText(label).width + 10;
      const ly = Math.max(0, b[1] - fs - 6);
      ctx.fillStyle = color;
      ctx.fillRect(b[0], ly, tw, fs + 6);
      ctx.fillStyle = "#0b0d12";
      ctx.fillText(label, b[0] + 5, ly + fs);
    });
    return c;
  }

  async function detectFile(file, index, total) {
    const item = document.createElement("div");
    item.className = "b-item";
    item.innerHTML = '<div class="b-meta"><b></b><span>Detecting...</span></div>';
    item.querySelector("b").textContent = file.name;
    batchGrid.appendChild(item);
    try {
      const { img, url } = await loadImage(file);
      const maxW = 960;
      const scale = img.naturalWidth > maxW ? maxW / img.naturalWidth : 1;
      const w = Math.max(64, Math.round(img.naturalWidth * scale));
      const h = Math.max(64, Math.round(img.naturalHeight * scale));
      const tmp = document.createElement("canvas");
      tmp.width = w; tmp.height = h;
      tmp.getContext("2d").drawImage(img, 0, 0, w, h);
      const dataUrl = tmp.toDataURL("image/jpeg", 0.85);
      frameSeq += 1;
      const t0 = performance.now();
      const res = await fetch("/api/submit-frame", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ camera_id: "upload-image", frame_id: frameSeq, image_b64: dataUrl, width: w, height: h }),
      });
      const data = await res.json();
      const ms = performance.now() - t0;
      if (!res.ok) throw new Error((data && (data.detail || data.error)) || ("HTTP " + res.status));
      const inf = (data.backend && data.backend.inference) || {};
      const dets = getDets(inf, w, h);
      const canvas = annotatedCanvas(img, dets, w, h);
      URL.revokeObjectURL(url);
      item.innerHTML = "";
      item.appendChild(canvas);
      const counts = {};
      dets.forEach((d) => { counts[d.class_name] = (counts[d.class_name] || 0) + 1; });
      const summary = Object.keys(counts).map((k) => counts[k] + " " + k).join(", ") || "No objects detected";
      const meta = document.createElement("div");
      meta.className = "b-meta";
      const nm = document.createElement("b"); nm.textContent = file.name;
      const sp = document.createElement("span"); sp.textContent = summary + " · " + Math.round(ms) + " ms";
      meta.appendChild(nm); meta.appendChild(sp);
      item.appendChild(meta);
      // Show the most recent result in the main stage + side panel
      if (!stream) {
        video.style.display = "none";
        previewImg.style.display = "block";
        previewImg.src = canvas.toDataURL("image/jpeg", 0.9);
        stageMsg.style.display = "none";
        clearOverlay();
        renderTelemetry(data, ms, 0, 0);
        clearOverlay();
      }
    } catch (err) {
      item.innerHTML = "";
      const meta = document.createElement("div");
      meta.className = "b-meta";
      const nm = document.createElement("b"); nm.textContent = file.name;
      const sp = document.createElement("span"); sp.textContent = "Failed: " + (err && err.message ? err.message : "error");
      meta.appendChild(nm); meta.appendChild(sp);
      item.appendChild(meta);
    }
    batchTitle.textContent = "Image results (" + (index + 1) + " of " + total + ")";
  }

  async function processFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type && f.type.indexOf("image/") === 0);
    if (!files.length) return;
    if (stream) stopCamera();
    batchCard.style.display = "block";
    batchGrid.innerHTML = "";
    setStatus("live", "Detecting " + files.length + " image" + (files.length > 1 ? "s" : ""));
    for (let i = 0; i < files.length; i++) {
      await detectFile(files[i], i, files.length);
    }
    setStatus("warn", "Done · " + files.length + " image" + (files.length > 1 ? "s" : "") + " processed");
    batchCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  fileIn.addEventListener("change", () => {
    const files = fileIn.files;
    processFiles(files).finally(() => { fileIn.value = ""; });
  });

  const stageWrap = document.querySelector(".stage-wrap");
  ["dragenter", "dragover"].forEach((ev) => stageWrap.addEventListener(ev, (e) => { e.preventDefault(); stageWrap.classList.add("drag"); }));
  ["dragleave", "drop"].forEach((ev) => stageWrap.addEventListener(ev, (e) => { e.preventDefault(); stageWrap.classList.remove("drag"); }));
  stageWrap.addEventListener("drop", (e) => processFiles(e.dataTransfer && e.dataTransfer.files));

  // Automatically request camera permission when the frontend opens
  startCamera();
})();
</script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${BIND_HOST}:${PORT}`}`);
  if (req.method === "OPTIONS") return sendJson(res, 204, {});

  if (req.method === "GET" && url.pathname === "/") {
    const t0 = performance.now();
    if (state.fault === "bad_bundle_404") {
      const ms = performance.now() - t0;
      recordSample(ms, 404, "/");
      writeLog("ERROR", "asset_bundle_missing", { status: 404, path: "/assets/app.js", detail: "CDN asset prefix mismatch after deploy" });
      return sendJson(res, 404, { error: "Frontend bundle asset 404 (asset_prefix mismatch)", version: state.version });
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(TARGET_UI_HTML);
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      service: SERVICE_ID,
      status: state.fault ? "Degraded" : "Healthy",
      port: PORT,
      version: state.version,
      active_fault: state.fault,
      backend_url: BACKEND_API_URL,
      ts: isoNow(),
    });
  }

  if (req.method === "GET" && url.pathname === "/metrics") {
    const m = computeMetrics();
    if (url.searchParams.get("format") === "prom") {
      const lines = [
        `service_up{service="${SERVICE_ID}",version="${m.version}"} ${m.up}`,
        `service_rps{service="${SERVICE_ID}"} ${m.rps}`,
        `service_error_rate_pct{service="${SERVICE_ID}"} ${m.err_pct}`,
        `service_p95_latency_ms{service="${SERVICE_ID}"} ${m.p95_ms}`,
        `service_cpu_pct{service="${SERVICE_ID}"} ${m.cpu_pct}`,
        `service_mem_pct{service="${SERVICE_ID}"} ${m.mem_pct}`,
      ].join("\n");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(lines + "\n");
      return;
    }
    return sendJson(res, 200, m);
  }

  if (req.method === "POST" && url.pathname === "/api/submit-frame") {
    const t0 = performance.now();
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      const ms = performance.now() - t0;
      recordSample(ms, 413, "/api/submit-frame");
      return sendJson(res, 413, { error: "Frame payload too large", detail: err.message });
    }
    if (state.fault === "bad_bundle_404") {
      const ms = performance.now() - t0 + 18;
      recordSample(ms, 404, "/api/submit-frame");
      writeLog("ERROR", "frontend_bundle_404", { status: 404, camera_id: body.camera_id || "line-1-cam", latency_ms: Number(ms.toFixed(1)), detail: "Missing JS asset chunk after frontend release" });
      return sendJson(res, 404, { error: "Frontend asset bundle 404", version: state.version });
    }
    if (state.fault === "slow_cdn") {
      await new Promise((r) => setTimeout(r, 380 + Math.random() * 180));
    }
    const forwardBody = {
      camera_id: body.camera_id || "line-1-cam",
      frame_id: body.frame_id || Date.now(),
      source: "web-frontend",
    };
    if (body.image_b64) {
      forwardBody.image_b64 = body.image_b64;
      if (body.width) forwardBody.width = Number(body.width);
      if (body.height) forwardBody.height = Number(body.height);
    }
    try {
      const upstream = await fetch(`${BACKEND_API_URL}/v1/track`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(forwardBody),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      const payload = await upstream.json().catch(() => ({ error: "Invalid upstream JSON" }));
      const ms = performance.now() - t0;
      recordSample(ms, upstream.status, "/api/submit-frame");
      if (upstream.status >= 500) {
        writeLog("ERROR", "backend_upstream_5xx", { status: upstream.status, latency_ms: Number(ms.toFixed(1)), upstream_error: payload.detail || payload.error || "5xx" });
      } else if (body.image_b64) {
        const detCount = payload?.inference?.detections?.length ?? 0;
        writeLog("INFO", "camera_frame_detected", { status: upstream.status, latency_ms: Number(ms.toFixed(1)), camera_id: forwardBody.camera_id, detections: detCount });
      } else if (ms > 450) {
        writeLog("WARN", "slow_end_to_end_request", { status: upstream.status, latency_ms: Number(ms.toFixed(1)), camera_id: forwardBody.camera_id });
      } else if (state.totalRequests % 10 === 0) {
        writeLog("INFO", "frame_tracked", { status: upstream.status, latency_ms: Number(ms.toFixed(1)), camera_id: forwardBody.camera_id });
      }
      return sendJson(res, upstream.status, { frontend_version: state.version, latency_ms: Number(ms.toFixed(1)), backend: payload });
    } catch (err) {
      const ms = performance.now() - t0;
      recordSample(ms, 502, "/api/submit-frame");
      writeLog("ERROR", "backend_unreachable", { status: 502, latency_ms: Number(ms.toFixed(1)), error: err.message });
      return sendJson(res, 502, { error: "Backend API unreachable", detail: err.message });
    }
  }

  if (req.method === "POST" && url.pathname === "/admin/deploy") {
    const body = await readBody(req);
    if (body.version && body.version !== state.version) {
      state.previousVersion = state.version;
      state.version = String(body.version);
    }
    state.fault = body.fault || null;
    writeLog(state.fault ? "WARN" : "INFO", "deploy_applied", { version: state.version, previous_version: state.previousVersion, fault: state.fault });
    return sendJson(res, 200, { ok: true, service: SERVICE_ID, version: state.version, previous_version: state.previousVersion, fault: state.fault });
  }

  if (req.method === "POST" && url.pathname === "/admin/rollback") {
    const prev = state.version;
    state.version = state.previousVersion;
    state.previousVersion = prev;
    state.fault = null;
    state.window.length = 0;
    writeLog("INFO", "rollback_completed", { restored_version: state.version, from_version: prev });
    return sendJson(res, 200, { ok: true, service: SERVICE_ID, version: state.version, fault: null });
  }

  if (req.method === "GET" && url.pathname === "/logs") {
    const limit = Math.min(200, Number(url.searchParams.get("limit") || 50));
    const f = logFile(url.searchParams.get("date") || isoNow().slice(0, 10));
    if (!existsSync(f)) return sendJson(res, 200, { service: SERVICE_ID, entries: [] });
    const lines = readFileSync(f, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-limit);
    return sendJson(res, 200, { service: SERVICE_ID, entries: lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }) });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, BIND_HOST, () => {
  writeLog("INFO", "service_started", { host: BIND_HOST, port: PORT, backend_url: BACKEND_API_URL });
  console.log(`[web-frontend] Node.js listening on http://${BIND_HOST}:${PORT} -> backend ${BACKEND_API_URL}`);
});
