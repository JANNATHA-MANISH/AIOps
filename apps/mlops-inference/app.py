"""Independent MLOps Video Tracking Inference Service (Port 8003, Python FastAPI).

Runs a real small YOLO model (yolov8n.pt via Ultralytics) inside a chained + parallel
multi-model pipeline via asyncio.gather():
  Branch A (chained): yolo-detector (real YOLOv8n) -> bytetrack-tracker (IoU tracker)
  Branch B (parallel): reid-embedder (RGB spatial appearance histogram + cosine drift)
  Join: track-fusion
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import math
import os
import random
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None  # type: ignore[assignment]

BIND_HOST = os.getenv("BIND_HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8003"))
ROOT_DIR = Path(__file__).resolve().parents[2]
LOG_DIR = Path(os.getenv("LOG_DIR", ROOT_DIR / "logs" / "mlops-inference"))
LOG_DIR.mkdir(parents=True, exist_ok=True)
MODEL_DIR = Path(os.getenv("YOLO_MODEL_DIR", ROOT_DIR / "data" / "models"))
MODEL_DIR.mkdir(parents=True, exist_ok=True)
YOLO_MODEL_NAME = os.getenv("YOLO_MODEL_NAME", "yolov8n.pt").strip() or "yolov8n.pt"
YOLO_MODEL_PATH = MODEL_DIR / YOLO_MODEL_NAME

SERVICE_ID = "mlops-inference"
START_TS = time.time()


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log_path(day: str | None = None) -> Path:
    return LOG_DIR / f"{day or iso_now()[:10]}.jsonl"


def write_log(level: str, event: str, **extra: Any) -> None:
    rec = {"ts": iso_now(), "service": SERVICE_ID, "port": PORT, "champion": STATE["champion"], "level": level, "event": event, **extra}
    try:
        with log_path().open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError:
        pass


BASELINE_CONF_HIST = [0.005, 0.006, 0.009, 0.014, 0.022, 0.038, 0.064, 0.122, 0.285, 0.435]

STATE: dict[str, Any] = {
    "champion": "2.1",
    "previous_champion": "2.1",
    "challenger": "2.2",
    "pipeline_id": "video-tracking-dag-v2",
    "fault": None,
    "mem_limit_gib": 2.0,
    "oom_restarts": 0,
    "total_requests": 0,
    "total_errors": 0,
    "real_frames": 0,
    "yolo_loaded": False,
    "yolo_model": YOLO_MODEL_NAME,
    "yolo_device": "cpu",
    "yolo_error": None,
    "window": deque(),
    "stages": {
        "yolo-detector": {"name": "YOLO Detector", "model": YOLO_MODEL_NAME, "version": "2.1", "branch": "A", "execution": "chain", "parents": ["frame-in"], "slo_ms": 140},
        "bytetrack-tracker": {"name": "ByteTrack Tracker", "model": "bytetrack-iou", "version": "1.6", "branch": "A", "execution": "chain", "parents": ["yolo-detector"], "slo_ms": 20},
        "reid-embedder": {"name": "Re-ID Embedder", "model": "rgb-hist-embed", "version": "1.4", "branch": "B", "execution": "parallel", "parents": ["frame-in"], "slo_ms": 50},
        "track-fusion": {"name": "Track Fusion", "model": "fusion-join", "version": "1.2", "branch": "join", "execution": "join", "parents": ["bytetrack-tracker", "reid-embedder"], "slo_ms": 15},
    },
    "models": [
        {"version": "2.0", "registered": "2026-11-23T09:58:00Z", "gate": "Bypassed", "f1": 0.74, "note": "Exported with RGB/BGR channels swapped; caused confidence drop"},
        {"version": "2.1", "registered": "2026-11-24T08:30:00Z", "gate": "Passed", "f1": 0.942, "note": f"Stable champion ({YOLO_MODEL_NAME}); channel-order unit test added"},
        {"version": "2.2", "registered": "2026-11-29T09:05:00Z", "gate": "Passed", "f1": 0.958, "note": "Drift-hardened candidate with Line-3 glare/angle augmentation"},
    ],
}

# Real YOLO runtime state (thread-safe)
_YOLO_LOCK = threading.Lock()
_YOLO_MODEL: Any = None
_TRACK_LOCK = threading.Lock()
_PREV_TRACKS: dict[str, list[dict[str, Any]]] = {}
_NEXT_TRACK_ID = 1
_BASELINE_EMB: list[float] | None = None
_BASELINE_LUMA: list[float] | None = None


def _select_device() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def _load_yolo_sync() -> None:
    global _YOLO_MODEL
    with _YOLO_LOCK:
        if _YOLO_MODEL is not None:
            return
        try:
            from ultralytics import YOLO

            dev = _select_device()
            model = YOLO(str(YOLO_MODEL_PATH))
            if Image is not None:
                # Warm up once on a tiny blank image so first webcam frame is fast
                model.predict(Image.new("RGB", (320, 240), (32, 32, 32)), imgsz=320, conf=0.25, device=dev, verbose=False)
            _YOLO_MODEL = model
            STATE["yolo_loaded"] = True
            STATE["yolo_device"] = dev
            STATE["yolo_error"] = None
            write_log("INFO", "yolo_model_loaded", model=YOLO_MODEL_NAME, device=dev, path=str(YOLO_MODEL_PATH.name))
        except Exception as exc:
            STATE["yolo_loaded"] = False
            STATE["yolo_error"] = str(exc)
            write_log("WARN", "yolo_model_load_failed", model=YOLO_MODEL_NAME, error=str(exc))


def _decode_image(image_b64: str) -> Any:
    if Image is None:
        raise RuntimeError("Pillow is not installed")
    raw = image_b64.strip()
    if "," in raw and raw.lower().startswith("data:image"):
        raw = raw.split(",", 1)[1]
    data = base64.b64decode(raw)
    img = Image.open(io.BytesIO(data)).convert("RGB")
    if img.width > 640:
        nh = max(64, int(img.height * (640.0 / img.width)))
        img = img.resize((640, nh))
    return img


def _iou(a: list[float], b: list[float]) -> float:
    x1 = max(a[0], b[0])
    y1 = max(a[1], b[1])
    x2 = min(a[2], b[2])
    y2 = min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    if inter <= 0:
        return 0.0
    area_a = max(1e-6, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1e-6, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / (area_a + area_b - inter)


def _assign_tracks(camera_id: str, detections: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], float]:
    global _NEXT_TRACK_ID
    t0 = time.perf_counter()
    switches = 0
    with _TRACK_LOCK:
        prev = _PREV_TRACKS.get(camera_id, [])
        used_prev: set[int] = set()
        tracked: list[dict[str, Any]] = []
        for det in detections:
            best_i = -1
            best_iou = 0.25
            for idx, p in enumerate(prev):
                if idx in used_prev or p["label"] != det["label"]:
                    continue
                score = _iou(det["bbox_norm"], p["bbox_norm"])
                if score > best_iou:
                    best_iou = score
                    best_i = idx
            if best_i >= 0:
                used_prev.add(best_i)
                tid = prev[best_i]["track_id"]
            else:
                tid = _NEXT_TRACK_ID
                _NEXT_TRACK_ID += 1
                if prev:
                    switches += 1
            tracked.append({**det, "track_id": tid})
        _PREV_TRACKS[camera_id] = tracked
    trk_ms = (time.perf_counter() - t0) * 1000.0
    return tracked, round(max(0.5, trk_ms), 2)


def _compute_luma_psi(img: Any) -> float:
    global _BASELINE_LUMA
    gray = img.convert("L").resize((64, 64))
    hist = gray.histogram()
    bins = [sum(hist[i * 32 : (i + 1) * 32]) for i in range(8)]
    total = float(sum(bins)) or 1.0
    dist = [max(1e-4, b / total) for b in bins]
    if _BASELINE_LUMA is None:
        _BASELINE_LUMA = dist
        return 0.065
    psi = sum((p - q) * math.log(p / q) for p, q in zip(dist, _BASELINE_LUMA))
    # Smoothly adapt baseline slowly on healthy frames
    _BASELINE_LUMA = [0.97 * q + 0.03 * p for p, q in zip(dist, _BASELINE_LUMA)]
    return round(min(0.45, max(0.02, psi * 0.25)), 3)


def _compute_embedding_drift(img: Any) -> tuple[float, float]:
    global _BASELINE_EMB
    t0 = time.perf_counter()
    small = img.resize((64, 64))
    hist = small.histogram()
    vec = [float(sum(hist[i * 32 : (i + 1) * 32])) for i in range(24)]
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    unit = [v / norm for v in vec]
    if _BASELINE_EMB is None:
        _BASELINE_EMB = unit
        drift = 0.072
    else:
        cos_sim = sum(a * b for a, b in zip(unit, _BASELINE_EMB))
        drift = round(min(0.45, max(0.02, (1.0 - cos_sim) * 0.8)), 3)
        _BASELINE_EMB = [0.96 * b + 0.04 * a for a, b in zip(unit, _BASELINE_EMB)]
    ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return drift, max(1.0, ms)


def _predict_yolo_sync(img: Any, fault: str | None, champion: str) -> dict[str, Any]:
    if _YOLO_MODEL is None:
        _load_yolo_sync()
    t0 = time.perf_counter()
    proc_img = img
    if fault == "bad_model_rgb_swap" or champion == "2.0":
        r, g, b = img.split()
        proc_img = Image.merge("RGB", (b, g, r))

    detections: list[dict[str, Any]] = []
    w, h = float(proc_img.width or 1), float(proc_img.height or 1)
    if _YOLO_MODEL is not None:
        with _YOLO_LOCK:
            results = _YOLO_MODEL.predict(proc_img, imgsz=320, conf=0.25, device=STATE["yolo_device"], verbose=False)
        if results:
            res = results[0]
            names = res.names or {}
            boxes = res.boxes
            if boxes is not None and len(boxes) > 0:
                xyxy = boxes.xyxy.tolist()
                confs = boxes.conf.tolist()
                clss = boxes.cls.tolist()
                for box, conf_v, cls_v in zip(xyxy, confs, clss):
                    x1, y1, x2, y2 = [float(c) for c in box]
                    cls_i = int(cls_v)
                    label = str(names.get(cls_i, f"class_{cls_i}"))
                    detections.append({
                        "label": label,
                        "class_id": cls_i,
                        "conf": round(float(conf_v), 3),
                        "bbox": [round(x1, 1), round(y1, 1), round(x2, 1), round(y2, 1)],
                        "bbox_norm": [round(x1 / w, 4), round(y1 / h, 4), round(x2 / w, 4), round(y2 / h, 4)],
                    })
    det_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    psi = _compute_luma_psi(proc_img)
    if detections:
        mean_conf = round(sum(d["conf"] for d in detections) / len(detections), 3)
    else:
        mean_conf = 0.91 if champion != "2.0" else 0.64
    return {"detections": detections, "latency_ms": det_ms, "psi": psi, "conf": mean_conf, "img_w": int(w), "img_h": int(h)}


app = FastAPI(title="MLOps Video Tracking Inference", version=STATE["champion"])
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.on_event("startup")
async def _startup() -> None:
    write_log("INFO", "service_started", port=PORT, champion=STATE["champion"], pipeline_id=STATE["pipeline_id"], yolo_model=YOLO_MODEL_NAME)
    asyncio.create_task(asyncio.to_thread(_load_yolo_sync))


class InferRequest(BaseModel):
    camera_id: str = Field(default="line-1-cam")
    frame_id: int = Field(default=1)
    image_b64: str | None = Field(default=None)
    width: int | None = Field(default=None)
    height: int | None = Field(default=None)


class ModelAdminRequest(BaseModel):
    action: str | None = None
    version: str | None = None
    fault: str | None = None
    mem_limit_gib: float | None = None


def _pct(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, math.ceil((p / 100.0) * len(s)) - 1))
    return s[idx]


async def _run_branch_a_sim(fault: str | None, champion: str) -> dict[str, Any]:
    det_ms = random.uniform(22.0, 34.0)
    psi = random.uniform(0.05, 0.11)
    conf = random.uniform(0.91, 0.95)
    if fault == "camera_drift" and champion != "2.2":
        psi = random.uniform(0.24, 0.34)
        conf = random.uniform(0.76, 0.83)
    elif fault == "bad_model_rgb_swap" or champion == "2.0":
        conf = random.uniform(0.58, 0.68)
        psi = random.uniform(0.07, 0.12)
    elif fault == "gpu_contention":
        det_ms = random.uniform(88.0, 128.0)
    await asyncio.sleep(det_ms / 1000.0)

    trk_ms = random.uniform(8.0, 14.0)
    id_switches = random.uniform(0.2, 0.8)
    if fault == "camera_drift" and champion != "2.2":
        id_switches = random.uniform(4.5, 7.2)
    elif fault == "bad_model_rgb_swap" or champion == "2.0":
        id_switches = random.uniform(6.0, 9.5)
    elif fault == "gpu_contention":
        trk_ms = random.uniform(24.0, 38.0)
    await asyncio.sleep(trk_ms / 1000.0)
    return {
        "yolo-detector": {"latency_ms": round(det_ms, 1), "psi": round(psi, 3), "conf": round(conf, 3)},
        "bytetrack-tracker": {"latency_ms": round(trk_ms, 1), "id_switches": round(id_switches, 2)},
    }


async def _run_branch_b_sim(fault: str | None, champion: str) -> dict[str, Any]:
    reid_ms = random.uniform(28.0, 40.0)
    emb_drift = random.uniform(0.06, 0.12)
    if fault == "reid_branch_slow":
        reid_ms = random.uniform(165.0, 245.0)
    elif fault == "gpu_contention":
        reid_ms = random.uniform(115.0, 165.0)
    elif fault == "camera_drift" and champion != "2.2":
        emb_drift = random.uniform(0.26, 0.37)
    await asyncio.sleep(reid_ms / 1000.0)
    return {"reid-embedder": {"latency_ms": round(reid_ms, 1), "emb_drift": round(emb_drift, 3)}}


def _confidence_hist(mean_conf: float) -> list[float]:
    if mean_conf >= 0.89:
        return [round(max(0.002, v + random.uniform(-0.004, 0.004)), 3) for v in BASELINE_CONF_HIST]
    if mean_conf >= 0.74:
        raw = [0.015, 0.025, 0.042, 0.068, 0.105, 0.145, 0.175, 0.190, 0.145, 0.090]
    else:
        raw = [0.045, 0.070, 0.105, 0.140, 0.175, 0.165, 0.130, 0.085, 0.055, 0.030]
    s = sum(raw)
    return [round(v / s, 3) for v in raw]


def _compute_metrics() -> dict[str, Any]:
    now = time.time()
    cutoff = now - 15.0
    while STATE["window"] and STATE["window"][0]["ts"] < cutoff:
        STATE["window"].popleft()
    rows = list(STATE["window"])
    n = len(rows)
    elapsed = max(3.0, min(15.0, now - START_TS))
    rps = round(n / elapsed, 2)
    err_n = sum(1 for r in rows if r["status"] >= 500)
    err_pct = (err_n / n * 100.0) if n else 0.0

    lats = [r["total_ms"] for r in rows]
    confs = [r["conf"] for r in rows if r["conf"] is not None]
    psis = [r["psi"] for r in rows if r["psi"] is not None]
    embs = [r["emb_drift"] for r in rows if r["emb_drift"] is not None]
    sws = [r["id_switches"] for r in rows if r["id_switches"] is not None]

    mean_conf = round(sum(confs) / len(confs), 3) if confs else 0.931
    psi = round(sum(psis) / len(psis), 3) if psis else 0.082
    emb_drift = round(sum(embs) / len(embs), 3) if embs else 0.091
    id_switches = round(sum(sws) / len(sws), 2) if sws else 0.45
    low_conf_pct = round(max(1.2, (0.94 - mean_conf) * 95.0), 1) if mean_conf < 0.92 else round(random.uniform(1.8, 3.1), 1)

    gpu = 42.0 + rps * 1.6
    mem = 56.0
    if STATE["fault"] == "gpu_contention":
        gpu = random.uniform(91.0, 98.0)
        mem = random.uniform(86.0, 94.0)
    elif STATE["fault"] == "oom_memory_cut":
        mem = random.uniform(95.0, 99.2)
        gpu = random.uniform(55.0, 68.0)
    elif STATE["fault"] == "reid_branch_slow":
        gpu = random.uniform(66.0, 79.0)

    stage_stats: dict[str, Any] = {}
    for sid, meta in STATE["stages"].items():
        slats = [r["stages"][sid] for r in rows if sid in r.get("stages", {})]
        p95_s = round(_pct(slats, 95), 1) if slats else round(meta["slo_ms"] * 0.4, 1)
        breach = p95_s > meta["slo_ms"]
        if sid == "yolo-detector" and (psi >= 0.20 or mean_conf < 0.85):
            breach = True
        if sid == "reid-embedder" and emb_drift >= 0.20:
            breach = True
        stage_stats[sid] = {**meta, "p95_ms": p95_s, "status": "Breach" if breach else "Healthy"}

    checks = [
        {"metric": "Input feature PSI", "observed": psi, "op": "<", "value": 0.20, "unit": "", "status": "breach" if psi >= 0.20 else ("warning" if psi >= 0.16 else "ok"), "action": "Promote drift-hardened candidate 2.2" if psi >= 0.20 else "Within baseline"},
        {"metric": "Embedding cosine drift", "observed": emb_drift, "op": "<", "value": 0.20, "unit": "", "status": "breach" if emb_drift >= 0.20 else ("warning" if emb_drift >= 0.16 else "ok"), "action": "Inspect Line-3 camera distribution & promote 2.2" if emb_drift >= 0.20 else "Within baseline"},
        {"metric": "Mean confidence", "observed": mean_conf, "op": ">=", "value": 0.88, "unit": "", "status": "breach" if mean_conf < 0.85 else ("warning" if mean_conf < 0.88 else "ok"), "action": "Restore champion 2.1 or promote 2.2" if mean_conf < 0.85 else "Healthy"},
        {"metric": "Low-confidence share", "observed": low_conf_pct, "op": "<", "value": 10.0, "unit": "%", "status": "breach" if low_conf_pct >= 12.0 else ("warning" if low_conf_pct >= 10.0 else "ok"), "action": "Route low-confidence frames to review" if low_conf_pct >= 10.0 else "Healthy"},
        {"metric": "Track ID switches / min", "observed": id_switches, "op": "<", "value": 3.0, "unit": "", "status": "breach" if id_switches >= 3.0 else ("warning" if id_switches >= 2.2 else "ok"), "action": "Check upstream detector drift or tracker weights" if id_switches >= 3.0 else "Stable tracking"},
    ]

    return {
        "service": SERVICE_ID,
        "name": "MLOps Inference",
        "kind": "ML serving",
        "stack": f"Python 3.12, FastAPI, {YOLO_MODEL_NAME}",
        "port": PORT,
        "version": STATE["champion"],
        "previous_version": STATE["previous_champion"],
        "champion": STATE["champion"],
        "challenger": STATE["challenger"],
        "pipeline_id": STATE["pipeline_id"],
        "yolo_model": STATE["yolo_model"],
        "yolo_loaded": STATE["yolo_loaded"],
        "yolo_device": STATE["yolo_device"],
        "real_frames": STATE["real_frames"],
        "up": 1,
        "active_fault": STATE["fault"],
        "ts": iso_now(),
        "rps": rps,
        "err_pct": round(err_pct, 3),
        "err_4xx_pct": 0.0,
        "err_5xx_pct": round(err_pct, 3),
        "p50_ms": round(_pct(lats, 50), 1),
        "p95_ms": round(_pct(lats, 95), 1),
        "p99_ms": round(_pct(lats, 99), 1),
        "cpu_pct": round(min(99.0, max(12.0, gpu + random.uniform(-2.0, 2.0))), 1),
        "mem_pct": round(min(99.5, max(20.0, mem + random.uniform(-1.0, 1.0))), 1),
        "mem_limit_gib": STATE["mem_limit_gib"],
        "oom_restarts": STATE["oom_restarts"],
        "mean_confidence": mean_conf,
        "input_psi": psi,
        "embedding_drift": emb_drift,
        "low_conf_pct": low_conf_pct,
        "id_switches_per_min": id_switches,
        "baseline_hist": BASELINE_CONF_HIST,
        "live_hist": _confidence_hist(mean_conf),
        "stages": stage_stats,
        "checks": checks,
        "models": STATE["models"],
        "total_requests": STATE["total_requests"],
        "total_errors": STATE["total_errors"],
        "uptime_s": int(now - START_TS),
    }


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "service": SERVICE_ID,
        "status": "Degraded" if STATE["fault"] else "Healthy",
        "port": PORT,
        "champion": STATE["champion"],
        "pipeline_id": STATE["pipeline_id"],
        "yolo_model": STATE["yolo_model"],
        "yolo_loaded": STATE["yolo_loaded"],
        "yolo_device": STATE["yolo_device"],
        "yolo_error": STATE["yolo_error"],
        "real_frames": STATE["real_frames"],
        "active_fault": STATE["fault"],
        "ts": iso_now(),
    }


@app.get("/pipeline")
async def pipeline() -> dict[str, Any]:
    m = _compute_metrics()
    return {
        "pipeline_id": STATE["pipeline_id"],
        "champion": STATE["champion"],
        "challenger": STATE["challenger"],
        "yolo_model": STATE["yolo_model"],
        "yolo_loaded": STATE["yolo_loaded"],
        "yolo_device": STATE["yolo_device"],
        "stages": m["stages"],
        "edges": [
            {"from": "frame-in", "to": "yolo-detector", "mode": "parallel"},
            {"from": "yolo-detector", "to": "bytetrack-tracker", "mode": "chain"},
            {"from": "frame-in", "to": "reid-embedder", "mode": "parallel"},
            {"from": "bytetrack-tracker", "to": "track-fusion", "mode": "join"},
            {"from": "reid-embedder", "to": "track-fusion", "mode": "join"},
        ],
        "models": STATE["models"],
    }


@app.get("/metrics")
async def metrics(format: str = Query(default="json")):
    m = _compute_metrics()
    if format == "prom":
        lines = [
            f'service_up{{service="{SERVICE_ID}",champion="{m["champion"]}"}} {m["up"]}',
            f'service_rps{{service="{SERVICE_ID}"}} {m["rps"]}',
            f'service_error_rate_pct{{service="{SERVICE_ID}"}} {m["err_pct"]}',
            f'service_p95_latency_ms{{service="{SERVICE_ID}"}} {m["p95_ms"]}',
            f'ml_mean_confidence{{service="{SERVICE_ID}"}} {m["mean_confidence"]}',
            f'ml_input_psi{{service="{SERVICE_ID}"}} {m["input_psi"]}',
            f'ml_embedding_drift{{service="{SERVICE_ID}"}} {m["embedding_drift"]}',
            f'ml_gpu_util_pct{{service="{SERVICE_ID}"}} {m["cpu_pct"]}',
            f'ml_mem_pct{{service="{SERVICE_ID}"}} {m["mem_pct"]}',
        ]
        for sid, st in m["stages"].items():
            lines.append(f'ml_stage_p95_ms{{stage="{sid}",branch="{st["branch"]}"}} {st["p95_ms"]}')
        return PlainTextResponse("\n".join(lines) + "\n")
    return m


@app.post("/v1/infer")
async def infer(req: InferRequest) -> dict[str, Any]:
    t0 = time.perf_counter()
    STATE["total_requests"] += 1
    fault = STATE["fault"]
    champion = STATE["champion"]

    if fault == "oom_memory_cut" and random.random() < 0.30:
        await asyncio.sleep(random.uniform(0.18, 0.32))
        STATE["total_errors"] += 1
        STATE["oom_restarts"] += 1
        lat = (time.perf_counter() - t0) * 1000.0
        STATE["window"].append({"ts": time.time(), "total_ms": lat, "status": 500, "conf": None, "psi": None, "emb_drift": None, "id_switches": None, "stages": {}})
        write_log("ERROR", "worker_oom_killed", status=500, latency_ms=round(lat, 1), mem_limit_gib=STATE["mem_limit_gib"], oom_restarts=STATE["oom_restarts"], detail="Inference worker OOMKilled during tensor allocation")
        raise HTTPException(status_code=500, detail=f"Inference worker OOMKilled (limit={STATE['mem_limit_gib']} GiB)")

    # Real webcam/image YOLO inference path
    if req.image_b64:
        try:
            img = await asyncio.to_thread(_decode_image, req.image_b64)
        except Exception as exc:
            STATE["total_errors"] += 1
            raise HTTPException(status_code=400, detail=f"Invalid image payload: {exc}") from exc

        det_out, (emb_drift, reid_ms) = await asyncio.gather(
            asyncio.to_thread(_predict_yolo_sync, img, fault, champion),
            asyncio.to_thread(_compute_embedding_drift, img),
        )
        tracked, trk_ms = _assign_tracks(req.camera_id, det_out["detections"])
        fusion_ms = 1.8
        total_ms = (time.perf_counter() - t0) * 1000.0
        STATE["real_frames"] += 1

        stages_lat = {
            "yolo-detector": det_out["latency_ms"],
            "bytetrack-tracker": trk_ms,
            "reid-embedder": reid_ms,
            "track-fusion": fusion_ms,
        }
        conf = det_out["conf"]
        psi = det_out["psi"]
        id_switches = 0.4

        STATE["window"].append({"ts": time.time(), "total_ms": total_ms, "status": 200, "conf": conf, "psi": psi, "emb_drift": emb_drift, "id_switches": id_switches, "stages": stages_lat})
        top_labels = sorted({d["label"] for d in tracked})[:6]
        if STATE["real_frames"] % 5 == 1 or tracked:
            write_log("INFO", "yolo_frame_detected", camera_id=req.camera_id, mode="yolo_real", model=STATE["yolo_model"], device=STATE["yolo_device"], objects=len(tracked), classes=top_labels, total_ms=round(total_ms, 1), conf=conf, psi=psi)

        return {
            "mode": "yolo_real",
            "yolo_model": STATE["yolo_model"],
            "device": STATE["yolo_device"],
            "pipeline_id": STATE["pipeline_id"],
            "champion": champion,
            "camera_id": req.camera_id,
            "image_size": [det_out["img_w"], det_out["img_h"]],
            "tracked_objects": len(tracked),
            "detections": tracked,
            "mean_confidence": conf,
            "input_psi": psi,
            "embedding_drift": emb_drift,
            "total_ms": round(total_ms, 1),
            "stages": stages_lat,
        }

    # Background synthetic keepalive path (when no camera image is attached)
    branch_a, branch_b = await asyncio.gather(_run_branch_a_sim(fault, champion), _run_branch_b_sim(fault, champion))
    fusion_ms = random.uniform(4.0, 9.0)
    await asyncio.sleep(fusion_ms / 1000.0)
    total_ms = (time.perf_counter() - t0) * 1000.0

    stages_lat = {
        "yolo-detector": branch_a["yolo-detector"]["latency_ms"],
        "bytetrack-tracker": branch_a["bytetrack-tracker"]["latency_ms"],
        "reid-embedder": branch_b["reid-embedder"]["latency_ms"],
        "track-fusion": round(fusion_ms, 1),
    }
    conf = branch_a["yolo-detector"]["conf"]
    psi = branch_a["yolo-detector"]["psi"]
    emb_drift = branch_b["reid-embedder"]["emb_drift"]
    id_switches = branch_a["bytetrack-tracker"]["id_switches"]

    STATE["window"].append({"ts": time.time(), "total_ms": total_ms, "status": 200, "conf": conf, "psi": psi, "emb_drift": emb_drift, "id_switches": id_switches, "stages": stages_lat})

    if psi >= 0.20 or emb_drift >= 0.20:
        write_log("WARN", "input_embedding_drift", camera_id=req.camera_id, psi=psi, embedding_drift=emb_drift, mean_confidence=conf, id_switches=id_switches)
    elif conf < 0.80:
        write_log("ERROR", "model_confidence_collapse", camera_id=req.camera_id, champion=champion, mean_confidence=conf, detail="Severe confidence drop (check RGB/BGR preprocessing)")
    elif stages_lat["reid-embedder"] > 120:
        write_log("WARN", "parallel_branch_bottleneck", branch="B (reid-embedder)", reid_ms=stages_lat["reid-embedder"], detector_ms=stages_lat["yolo-detector"], total_ms=round(total_ms, 1))
    elif STATE["total_requests"] % 10 == 0:
        write_log("INFO", "frame_inferred", camera_id=req.camera_id, total_ms=round(total_ms, 1), conf=conf, psi=psi, stages=stages_lat)

    return {
        "mode": "keepalive",
        "yolo_model": STATE["yolo_model"],
        "device": STATE["yolo_device"],
        "pipeline_id": STATE["pipeline_id"],
        "champion": champion,
        "camera_id": req.camera_id,
        "tracked_objects": random.randint(2, 7),
        "detections": [],
        "mean_confidence": conf,
        "input_psi": psi,
        "embedding_drift": emb_drift,
        "total_ms": round(total_ms, 1),
        "stages": stages_lat,
    }


@app.post("/admin/model")
async def admin_model(req: ModelAdminRequest) -> dict[str, Any]:
    if req.action == "promote" and req.version:
        STATE["previous_champion"] = STATE["champion"]
        STATE["champion"] = req.version
        STATE["stages"]["yolo-detector"]["version"] = req.version
        app.version = req.version
        if req.version == "2.2" and STATE["fault"] == "camera_drift":
            STATE["fault"] = None
            STATE["window"].clear()
        elif req.version == "2.0":
            STATE["fault"] = "bad_model_rgb_swap"
        elif req.version == "2.1":
            STATE["fault"] = None
            STATE["window"].clear()
        write_log("INFO", "model_alias_updated", from_version=STATE["previous_champion"], to_version=STATE["champion"], fault=STATE["fault"])
    elif req.action == "clear":
        STATE["fault"] = None
        STATE["mem_limit_gib"] = 2.0
        STATE["window"].clear()
        write_log("INFO", "fault_cleared", champion=STATE["champion"])
    else:
        if req.version:
            STATE["previous_champion"] = STATE["champion"]
            STATE["champion"] = req.version
            STATE["stages"]["yolo-detector"]["version"] = req.version
        if req.mem_limit_gib is not None:
            STATE["mem_limit_gib"] = req.mem_limit_gib
        STATE["fault"] = req.fault
        write_log("WARN" if STATE["fault"] else "INFO", "model_admin_change", champion=STATE["champion"], fault=STATE["fault"], mem_limit_gib=STATE["mem_limit_gib"])
    return {"ok": True, "service": SERVICE_ID, "champion": STATE["champion"], "previous_champion": STATE["previous_champion"], "fault": STATE["fault"], "mem_limit_gib": STATE["mem_limit_gib"]}


@app.post("/admin/rollback")
async def admin_rollback(target_version: str | None = Query(default=None)) -> dict[str, Any]:
    prev = STATE["champion"]
    if target_version:
        STATE["champion"] = target_version
    elif STATE["fault"] == "camera_drift":
        STATE["champion"] = STATE["challenger"]
    else:
        STATE["champion"] = "2.1"
    STATE["previous_champion"] = prev
    STATE["stages"]["yolo-detector"]["version"] = STATE["champion"]
    STATE["mem_limit_gib"] = 2.0
    STATE["fault"] = None
    STATE["window"].clear()
    app.version = STATE["champion"]
    write_log("INFO", "remediation_applied", from_version=prev, active_champion=STATE["champion"], mem_limit_gib=STATE["mem_limit_gib"])
    return {"ok": True, "service": SERVICE_ID, "champion": STATE["champion"], "previous_champion": prev, "fault": None, "mem_limit_gib": STATE["mem_limit_gib"]}


@app.get("/logs")
async def get_logs(limit: int = Query(default=50, le=200), date: str | None = None) -> dict[str, Any]:
    p = log_path(date)
    if not p.exists():
        return {"service": SERVICE_ID, "entries": []}
    lines = [ln for ln in p.read_text(encoding="utf-8").splitlines() if ln.strip()][-limit:]
    entries = []
    for ln in lines:
        try:
            entries.append(json.loads(ln))
        except json.JSONDecodeError:
            entries.append({"raw": ln})
    return {"service": SERVICE_ID, "entries": entries}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=BIND_HOST, port=PORT, log_level="warning")
