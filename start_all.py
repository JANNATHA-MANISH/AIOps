#!/usr/bin/env python3
"""1-command cross-platform runner for AIOps ML (run via: uv run python start_all.py).

Works identically on macOS, Linux, and Windows with zero hardcoded paths or addresses.
Starts all 4 independent applications on configurable ports:
  :8001  apps/web-frontend     (Node.js 22 — Live Webcam + YOLO UI)
  :8002  apps/backend-api      (Python FastAPI)
  :8003  apps/mlops-inference  (Python FastAPI — YOLOv8n + Parallel Video DAG)
  :8000  aiops-platform        (Python FastAPI + LangChain + LangGraph + Live UI)
"""

from __future__ import annotations

import asyncio
import os
import random
import shutil
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent
PY = sys.executable
NODE = shutil.which("node") or "node"

BIND_HOST = os.getenv("BIND_HOST", "127.0.0.1").strip() or "127.0.0.1"
CONNECT_HOST = "127.0.0.1" if BIND_HOST in ("0.0.0.0", "::", "") else BIND_HOST

AIOPS_PORT = os.getenv("AIOPS_PORT", "8000").strip()
WEB_FRONTEND_PORT = os.getenv("WEB_FRONTEND_PORT", "8001").strip()
BACKEND_API_PORT = os.getenv("BACKEND_API_PORT", "8002").strip()
MLOPS_INFERENCE_PORT = os.getenv("MLOPS_INFERENCE_PORT", "8003").strip()

AIOPS_URL = f"http://{CONNECT_HOST}:{AIOPS_PORT}"
WEB_FRONTEND_URL = os.getenv("WEB_FRONTEND_URL", f"http://{CONNECT_HOST}:{WEB_FRONTEND_PORT}").rstrip("/")
BACKEND_API_URL = os.getenv("BACKEND_API_URL", f"http://{CONNECT_HOST}:{BACKEND_API_PORT}").rstrip("/")
MLOPS_INFERENCE_URL = os.getenv("MLOPS_INFERENCE_URL", f"http://{CONNECT_HOST}:{MLOPS_INFERENCE_PORT}").rstrip("/")


def spawn_services() -> list[tuple[str, subprocess.Popen]]:
    procs: list[tuple[str, subprocess.Popen]] = []

    specs = [
        (
            f"mlops-inference (:{MLOPS_INFERENCE_PORT})",
            [PY, str(ROOT / "apps" / "mlops-inference" / "app.py")],
            ROOT / "apps" / "mlops-inference",
            {
                "BIND_HOST": BIND_HOST,
                "PORT": MLOPS_INFERENCE_PORT,
                "LOG_DIR": str(ROOT / "logs" / "mlops-inference"),
                "YOLO_MODEL_DIR": os.getenv("YOLO_MODEL_DIR", str(ROOT / "data" / "models")),
            },
        ),
        (
            f"backend-api (:{BACKEND_API_PORT})",
            [PY, str(ROOT / "apps" / "backend-api" / "app.py")],
            ROOT / "apps" / "backend-api",
            {
                "BIND_HOST": BIND_HOST,
                "PORT": BACKEND_API_PORT,
                "MLOPS_URL": MLOPS_INFERENCE_URL,
                "LOG_DIR": str(ROOT / "logs" / "backend-api"),
            },
        ),
        (
            f"web-frontend (:{WEB_FRONTEND_PORT})",
            [NODE, str(ROOT / "apps" / "web-frontend" / "server.mjs")],
            ROOT / "apps" / "web-frontend",
            {
                "BIND_HOST": BIND_HOST,
                "PORT": WEB_FRONTEND_PORT,
                "AIOPS_PORT": AIOPS_PORT,
                "BACKEND_API_URL": BACKEND_API_URL,
                "LOG_DIR": str(ROOT / "logs" / "web-frontend"),
            },
        ),
        (
            f"aiops-platform (:{AIOPS_PORT})",
            [PY, str(ROOT / "aiops-platform" / "server.py")],
            ROOT / "aiops-platform",
            {
                "BIND_HOST": BIND_HOST,
                "AIOPS_PORT": AIOPS_PORT,
                "WEB_FRONTEND_PORT": WEB_FRONTEND_PORT,
                "BACKEND_API_PORT": BACKEND_API_PORT,
                "MLOPS_INFERENCE_PORT": MLOPS_INFERENCE_PORT,
                "PYTHONPATH": str(ROOT / "aiops-platform"),
                "WEB_FRONTEND_URL": WEB_FRONTEND_URL,
                "BACKEND_API_URL": BACKEND_API_URL,
                "MLOPS_INFERENCE_URL": MLOPS_INFERENCE_URL,
            },
        ),
    ]

    for name, cmd, cwd, extra_env in specs:
        env = {**os.environ, **extra_env}
        p = subprocess.Popen(cmd, cwd=str(cwd), env=env)
        procs.append((name, p))
        print(f"  Started {name}  (pid={p.pid})")
        time.sleep(0.5)
    return procs


async def wait_ready() -> None:
    async with httpx.AsyncClient(timeout=2.0) as client:
        for _ in range(45):
            try:
                r = await client.get(f"{AIOPS_URL}/api/health")
                if r.status_code == 200:
                    return
            except Exception:
                pass
            await asyncio.sleep(0.4)


async def traffic_loop(procs: list[tuple[str, subprocess.Popen]]) -> None:
    cameras = ["line-1-cam", "line-2-cam", "line-3-cam"]
    frame_id = 1
    async with httpx.AsyncClient(timeout=6.0) as client:
        while True:
            for name, p in procs:
                if p.poll() is not None:
                    print(f"  [WARN] {name} exited with code {p.returncode}")
            try:
                await client.post(
                    f"{WEB_FRONTEND_URL}/api/submit-frame",
                    json={"camera_id": random.choice(cameras), "frame_id": frame_id},
                )
                frame_id += 1
            except Exception:
                pass
            await asyncio.sleep(2.0)


def shutdown(procs: list[tuple[str, subprocess.Popen]]) -> None:
    print("\nStopping all AIOps ML services...")
    for _, p in procs:
        if p.poll() is None:
            try:
                p.terminate()
            except Exception:
                pass
    deadline = time.time() + 3.0
    for _, p in procs:
        rem = max(0.1, deadline - time.time())
        try:
            p.wait(timeout=rem)
        except Exception:
            try:
                p.kill()
            except Exception:
                pass
    print("All services stopped cleanly.")


async def main() -> None:
    print("\n=== Starting AIOps ML Multi-Port Live Stack ===\n")
    procs = spawn_services()
    try:
        await wait_ready()
        print(f"\n  AIOps Command Center : {AIOPS_URL}/")
        print(f"  Web Frontend (YOLO)  : {WEB_FRONTEND_URL}/   (/metrics)")
        print(f"  Backend API (Python) : {BACKEND_API_URL}/   (/openapi.json, /metrics)")
        print(f"  MLOps Inference      : {MLOPS_INFERENCE_URL}/   (/pipeline, /metrics)")
        print("\n  Press Ctrl+C to stop all 4 services.\n")
        if "--no-open" not in sys.argv:
            webbrowser.open(f"{AIOPS_URL}/")
        await traffic_loop(procs)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        shutdown(procs)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
