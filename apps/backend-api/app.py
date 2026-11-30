"""Independent Backend API (Port 8002, Python FastAPI — container-ready).

Exposes /openapi.json (for automatic API discovery), /v1/track (calling
MLOPS_URL over HTTP), /health, /metrics, /admin/deploy, /admin/rollback,
and writes its own daily JSONL log files.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import random
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

BIND_HOST = os.getenv("BIND_HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8002"))
MLOPS_URL = os.getenv("MLOPS_URL", "http://127.0.0.1:8003").rstrip("/")
LOG_DIR = Path(os.getenv("LOG_DIR", Path(__file__).resolve().parents[2] / "logs" / "backend-api"))
LOG_DIR.mkdir(parents=True, exist_ok=True)

SERVICE_ID = "backend-api"
START_TS = time.time()


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log_path(day: str | None = None) -> Path:
    return LOG_DIR / f"{day or iso_now()[:10]}.jsonl"


def write_log(level: str, event: str, **extra: Any) -> None:
    rec = {
        "ts": iso_now(),
        "service": SERVICE_ID,
        "port": PORT,
        "version": STATE["version"],
        "level": level,
        "event": event,
        **extra,
    }
    try:
        with log_path().open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError:
        pass


STATE: dict[str, Any] = {
    "version": "1.4.2",
    "previous_version": "1.4.1",
    "db_pool_size": 20,
    "previous_db_pool_size": 20,
    "fault": None,
    "total_requests": 0,
    "total_4xx": 0,
    "total_5xx": 0,
    "window": deque(),
}

app = FastAPI(title="Vision Backend API", version=STATE["version"])
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
http_client: httpx.AsyncClient | None = None


@app.on_event("startup")
async def _startup() -> None:
    global http_client
    http_client = httpx.AsyncClient(timeout=15.0)
    write_log("INFO", "service_started", port=PORT, mlops_url=MLOPS_URL, db_pool_size=STATE["db_pool_size"])


@app.on_event("shutdown")
async def _shutdown() -> None:
    if http_client:
        await http_client.aclose()


class TrackRequest(BaseModel):
    camera_id: str = Field(default="line-1-cam")
    frame_id: int = Field(default=1)
    source: str = Field(default="web-frontend")
    image_b64: str | None = Field(default=None)
    width: int | None = Field(default=None)
    height: int | None = Field(default=None)


class DeployRequest(BaseModel):
    version: str | None = None
    db_pool_size: int | None = None
    fault: str | None = None


def _record(latency_ms: float, status: int, pool_wait_ms: float) -> None:
    now = time.time()
    STATE["total_requests"] += 1
    if 400 <= status < 500:
        STATE["total_4xx"] += 1
    elif status >= 500:
        STATE["total_5xx"] += 1
    STATE["window"].append((now, latency_ms, status, pool_wait_ms))
    cutoff = now - 15.0
    while STATE["window"] and STATE["window"][0][0] < cutoff:
        STATE["window"].popleft()


def _pct(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, math.ceil((p / 100.0) * len(s)) - 1))
    return s[idx]


def _metrics_dict() -> dict[str, Any]:
    now = time.time()
    cutoff = now - 15.0
    while STATE["window"] and STATE["window"][0][0] < cutoff:
        STATE["window"].popleft()
    rows = list(STATE["window"])
    n = len(rows)
    elapsed = max(3.0, min(15.0, now - START_TS))
    rps = round(n / elapsed, 2)
    lats = [r[1] for r in rows]
    waits = [r[3] for r in rows]
    c4 = sum(1 for r in rows if 400 <= r[2] < 500)
    c5 = sum(1 for r in rows if r[2] >= 500)
    err4 = (c4 / n * 100.0) if n else 0.0
    err5 = (c5 / n * 100.0) if n else 0.0
    err = ((c4 + c5) / n * 100.0) if n else 0.0
    cpu = min(98.0, 22.0 + rps * 1.9 + (32.0 if STATE["fault"] == "db_pool_exhaustion" else 0.0) + random.uniform(-2.0, 2.0))
    mem = min(95.0, 46.0 + (18.0 if STATE["fault"] == "db_pool_exhaustion" else 0.0) + random.uniform(-1.0, 1.0))
    routes = sorted({r.path for r in app.routes if hasattr(r, "path") and r.path.startswith("/v1/")})
    return {
        "service": SERVICE_ID,
        "name": "Backend API",
        "kind": "Backend",
        "stack": "Python 3.12, FastAPI",
        "port": PORT,
        "version": STATE["version"],
        "previous_version": STATE["previous_version"],
        "up": 1,
        "active_fault": STATE["fault"],
        "ts": iso_now(),
        "rps": rps,
        "err_pct": round(err, 3),
        "err_4xx_pct": round(err4, 3),
        "err_5xx_pct": round(err5, 3),
        "p50_ms": round(_pct(lats, 50), 1),
        "p95_ms": round(_pct(lats, 95), 1),
        "p99_ms": round(_pct(lats, 99), 1),
        "db_pool_size": STATE["db_pool_size"],
        "db_pool_wait_ms": round(_pct(waits, 95), 1),
        "cpu_pct": round(max(5.0, cpu), 1),
        "mem_pct": round(max(10.0, mem), 1),
        "total_requests": STATE["total_requests"],
        "total_errors": STATE["total_4xx"] + STATE["total_5xx"],
        "routes": routes,
        "uptime_s": int(now - START_TS),
    }


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "service": SERVICE_ID,
        "status": "Degraded" if STATE["fault"] else "Healthy",
        "port": PORT,
        "version": STATE["version"],
        "db_pool_size": STATE["db_pool_size"],
        "active_fault": STATE["fault"],
        "mlops_url": MLOPS_URL,
        "ts": iso_now(),
    }


@app.get("/metrics")
async def metrics(format: str = Query(default="json")):
    m = _metrics_dict()
    if format == "prom":
        lines = [
            f'service_up{{service="{SERVICE_ID}",version="{m["version"]}"}} {m["up"]}',
            f'service_rps{{service="{SERVICE_ID}"}} {m["rps"]}',
            f'service_error_rate_pct{{service="{SERVICE_ID}"}} {m["err_pct"]}',
            f'service_p95_latency_ms{{service="{SERVICE_ID}"}} {m["p95_ms"]}',
            f'backend_db_pool_wait_ms{{service="{SERVICE_ID}"}} {m["db_pool_wait_ms"]}',
            f'service_cpu_pct{{service="{SERVICE_ID}"}} {m["cpu_pct"]}',
            f'service_mem_pct{{service="{SERVICE_ID}"}} {m["mem_pct"]}',
        ]
        return PlainTextResponse("\n".join(lines) + "\n")
    return m


@app.post("/v1/track")
async def track_frame(req: TrackRequest) -> dict[str, Any]:
    t0 = time.perf_counter()
    pool_wait_ms = random.uniform(2.0, 9.0)

    if STATE["fault"] == "db_pool_exhaustion":
        pool_wait_ms = random.uniform(340.0, 620.0)
        await asyncio.sleep(pool_wait_ms / 1000.0)
        if random.random() < 0.24:
            lat = (time.perf_counter() - t0) * 1000.0
            _record(lat, 503, pool_wait_ms)
            write_log("ERROR", "db_pool_timeout", status=503, latency_ms=round(lat, 1), db_pool_size=STATE["db_pool_size"], pool_wait_ms=round(pool_wait_ms, 1), detail=f"Connection pool exhausted (max_pool={STATE['db_pool_size']})")
            raise HTTPException(status_code=503, detail=f"DB pool exhausted (pool_size={STATE['db_pool_size']})")
    elif STATE["fault"] == "slow_db_query":
        pool_wait_ms = random.uniform(420.0, 760.0)
        await asyncio.sleep(pool_wait_ms / 1000.0)
    elif STATE["fault"] == "high_error_5xx":
        await asyncio.sleep(random.uniform(0.04, 0.12))
        if random.random() < 0.35:
            lat = (time.perf_counter() - t0) * 1000.0
            _record(lat, 500, pool_wait_ms)
            write_log("ERROR", "unhandled_api_exception", status=500, latency_ms=round(lat, 1), detail="KeyError: 'bbox_norm' in response serializer")
            raise HTTPException(status_code=500, detail="Serializer failure on /v1/track")
    else:
        await asyncio.sleep(pool_wait_ms / 1000.0)

    try:
        assert http_client is not None
        infer_payload: dict[str, Any] = {"camera_id": req.camera_id, "frame_id": req.frame_id}
        if req.image_b64:
            infer_payload["image_b64"] = req.image_b64
        if req.width is not None:
            infer_payload["width"] = req.width
        if req.height is not None:
            infer_payload["height"] = req.height
        r = await http_client.post(f"{MLOPS_URL}/v1/infer", json=infer_payload)
        infer = r.json()
        lat = (time.perf_counter() - t0) * 1000.0
        _record(lat, r.status_code, pool_wait_ms)
        if r.status_code >= 500:
            write_log("ERROR", "mlops_upstream_5xx", status=r.status_code, latency_ms=round(lat, 1), detail=infer.get("detail", "MLOps error"))
            raise HTTPException(status_code=502, detail=f"MLOps inference returned {r.status_code}")
        if lat > 300:
            write_log("WARN", "api_slo_latency_breach", status=200, latency_ms=round(lat, 1), pool_wait_ms=round(pool_wait_ms, 1), camera_id=req.camera_id)
        elif STATE["total_requests"] % 10 == 0:
            write_log("INFO", "track_completed", status=200, latency_ms=round(lat, 1), camera_id=req.camera_id, objects=infer.get("tracked_objects", 0))
        return {"api_version": STATE["version"], "latency_ms": round(lat, 1), "db_pool_wait_ms": round(pool_wait_ms, 1), "inference": infer}
    except HTTPException:
        raise
    except Exception as exc:
        lat = (time.perf_counter() - t0) * 1000.0
        _record(lat, 502, pool_wait_ms)
        write_log("ERROR", "mlops_unreachable", status=502, latency_ms=round(lat, 1), error=str(exc))
        raise HTTPException(status_code=502, detail=f"MLOps inference unreachable: {exc}") from exc


@app.post("/admin/deploy")
async def admin_deploy(req: DeployRequest) -> dict[str, Any]:
    if req.version and req.version != STATE["version"]:
        STATE["previous_version"] = STATE["version"]
        STATE["version"] = req.version
        app.version = req.version
    if req.db_pool_size is not None:
        STATE["previous_db_pool_size"] = STATE["db_pool_size"]
        STATE["db_pool_size"] = req.db_pool_size
    STATE["fault"] = req.fault
    write_log("WARN" if STATE["fault"] else "INFO", "deploy_applied", version=STATE["version"], previous_version=STATE["previous_version"], db_pool_size=STATE["db_pool_size"], fault=STATE["fault"])
    return {"ok": True, "service": SERVICE_ID, "version": STATE["version"], "previous_version": STATE["previous_version"], "db_pool_size": STATE["db_pool_size"], "fault": STATE["fault"]}


@app.post("/admin/rollback")
async def admin_rollback() -> dict[str, Any]:
    prev_v = STATE["version"]
    STATE["version"] = STATE["previous_version"]
    STATE["previous_version"] = prev_v
    app.version = STATE["version"]
    STATE["db_pool_size"] = max(20, STATE["previous_db_pool_size"])
    STATE["fault"] = None
    STATE["window"].clear()
    write_log("INFO", "rollback_completed", restored_version=STATE["version"], from_version=prev_v, db_pool_size=STATE["db_pool_size"])
    return {"ok": True, "service": SERVICE_ID, "version": STATE["version"], "db_pool_size": STATE["db_pool_size"], "fault": None}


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
