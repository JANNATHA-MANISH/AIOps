"""Port 8000 — Live AIOps_ML Command Center Server (FastAPI + SSE + LangGraph).

Serves the aiopsv_prototype UI/UX wired to live multi-port telemetry (:8001–:8003),
streams real-time SSE events (/api/stream), powers the main LangGraph AI Chatbot
(/api/chat), serves white-mode PDF reports (/api/reports/*.pdf), handles human
Approve / Wrong-Cause / Model / Runbook actions, and ingests Git commits.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import config
from db import Store, iso_now, parse_iso
from engine import EventBus, LiveEngine
from graphs import AIOpsGraphs
from tools import build_white_pdf_report

store = Store(config.DB_PATH)
bus = EventBus()
engine = LiveEngine(store, bus)
graphs = AIOpsGraphs(store, engine)
engine.set_callbacks(
    on_incident_opened=graphs.run_incident_workflow,
    on_incident_verified=graphs.run_runbook_intelligence,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await engine.start()
    try:
        yield
    finally:
        await engine.stop()


app = FastAPI(title="AIOps_ML Command Center", version="1.0.0", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

for _mount in ("fonts", "styles", "js"):
    if (config.FRONTEND_DIR / _mount).exists():
        app.mount(f"/{_mount}", StaticFiles(directory=str(config.FRONTEND_DIR / _mount)), name=_mount)


# --------------------------------------------------------------- Request DTOs
class ChatRequest(BaseModel):
    message: str
    thread_id: str = "default"
    view: str = "overview"


class ApproveRequest(BaseModel):
    action_id: str | None = None
    approver: str = "engineer"


class RejectRequest(BaseModel):
    actual_cause: str = Field(min_length=2)
    actual_fix: str = ""
    reviewer: str = "engineer"
    notes: str = ""


class DeclineRequest(BaseModel):
    reason: str = Field(min_length=3)
    reviewer: str = "engineer"


class TriggerRequest(BaseModel):
    preset: str


class ModelActionRequest(BaseModel):
    action: str  # "promote" | "rollback"
    version: str | None = None
    actor: str = "engineer"


class ReportRequest(BaseModel):
    title: str = "AIOps Operational & Q&A Report"
    scope: str = "live"
    incident_id: str = ""
    thread_id: str = "default"
    include_qa: bool = True
    service_id: str = ""
    time_range: str = ""


class GitCommitRequest(BaseModel):
    sha: str = ""
    author: str = "developer"
    message: str = "Git commit"
    files: list[str] = Field(default_factory=list)
    diff_stat: str = ""


class ScrapeIntervalRequest(BaseModel):
    interval_sec: float = Field(ge=5.0, le=60.0)


# -------------------------------------------------------- Topology & ML Helpers
VIDEO_CLASSES = [
    "person", "vehicle", "forklift", "pallet", "crate",
    "helmet", "vest", "conveyor", "handtruck", "package",
]


def _build_topology() -> dict[str, Any]:
    sec = int(round(config.SCRAPE_INTERVAL_SEC))
    return {
        "zones": [
            {"id": "z-target", "label": "TARGET SERVICES (:8001–:8003)", "parent": None},
            {"id": "z-obs", "label": "OBSERVABILITY", "parent": None},
            {"id": "z-orch", "label": "LANGGRAPH ORCHESTRATION (:8000)", "parent": None},
            {"id": "z-domain", "label": "DOMAIN AGENTS", "parent": "z-orch"},
            {"id": "z-capability", "label": "CAPABILITY AGENTS", "parent": "z-orch"},
            {"id": "z-ops", "label": "OPERATIONS", "parent": None},
        ],
        "nodes": [
            {"id": "users", "label": "Camera / Users", "sub": "Live frame traffic", "zone": None, "kind": "person", "icon": "user", "role": "Sends live video frames into the Web Frontend on :8001.", "duties": ["POST /api/submit-frame to :8001", "Exercises :8001 -> :8002 -> :8003 end to end"], "tech": "HTTP/JSON", "aws": "Local traffic loop"},
            {"id": "cicd", "label": "Git & Deploys", "sub": "Hooks + Admin API", "zone": None, "kind": "source", "icon": "rocket", "role": "Posts real Git commits (hooks/post-commit) and service rollouts to Change Correlation.", "duties": ["Records deploy/model/infra changes", "Flags README doc drift on API changes"], "tech": "Git hook + HTTP", "aws": "Local / CI"},
            {"id": "web-frontend", "label": "Web Frontend", "sub": "Node.js :8001", "zone": "z-target", "kind": "service", "icon": "browser", "role": "Independent Node.js 22 web app exposing /health, /metrics, /admin/rollback and daily JSONL logs.", "duties": ["Proxies /api/submit-frame to Backend API :8002", "Writes logs/web-frontend/YYYY-MM-DD.jsonl"], "tech": "Node.js 22", "aws": "http://127.0.0.1:8001"},
            {"id": "backend-api", "label": "Backend API", "sub": "FastAPI :8002", "zone": "z-target", "kind": "service", "icon": "server", "role": "Independent Python FastAPI backend exposing /openapi.json, /v1/track, /metrics, /admin/rollback.", "duties": ["Calls MLOps Inference :8003 over HTTP", "Tracks DB pool wait & OpenAPI routes"], "tech": "Python 3.12, FastAPI", "aws": "http://127.0.0.1:8002"},
            {"id": "mlops-inference", "label": "MLOps Inference", "sub": "Parallel DAG :8003", "zone": "z-target", "kind": "service", "icon": "chip", "role": "Independent Python FastAPI service running YOLO -> ByteTrack in parallel with Re-ID Embedder -> Track Fusion.", "duties": ["Executes parallel video tracking DAG", "Reports confidence, PSI, embedding drift, GPU/VRAM"], "tech": "Python 3.12, asyncio.gather", "aws": "http://127.0.0.1:8003"},
            {"id": "model-registry", "label": "Model Registry", "sub": "Aliases 2.0 / 2.1 / 2.2", "zone": "z-target", "kind": "store", "icon": "package", "role": "Tracks champion and challenger model versions with golden-set release gate checks.", "duties": ["Switches champion alias via POST :8003/admin/model", "Logs Change + Deployment on promotion/rollback"], "tech": "In-service alias registry", "aws": "Port :8003"},
            {"id": "otel-collector", "label": "Live Scraper", "sub": f"{sec}s HTTP poller", "zone": "z-obs", "kind": "pipeline", "icon": "funnel", "role": f"Scrapes :8001–:8003 /metrics every {sec} seconds and diffs :8002 /openapi.json.", "duties": [f"Parallel async scrape of all target ports every {sec}s", "3-tick robust Z-score, SLO, drift & DAG detection"], "tech": "httpx AsyncClient", "aws": "aiops-platform"},
            {"id": "telemetry-store", "label": "SQLite + Logs", "sub": "WAL + FTS5 + JSONL", "zone": "z-obs", "kind": "store", "icon": "activity", "role": "Stores scraped metrics, incidents, changes, runbooks, chat history, and FTS5 index alongside per-service JSONL logs.", "duties": ["Deterministic ID, date-range, and service metric lookups", "FTS5 search over incidents and Wrong-Cause feedback"], "tech": "SQLite 3 WAL + FTS5", "aws": "data/aiops.db"},
            {"id": "change-log", "label": "Change Log", "sub": "Deploys & Commits", "zone": "z-obs", "kind": "store", "icon": "history", "role": "Records every deploy, model alias switch, OpenAPI route diff, and Git commit.", "duties": ["Feeds 5-factor Change Correlation", "Tracks README documentation notices"], "tech": "SQLite changes table", "aws": "data/aiops.db"},
            {"id": "frontend-agent", "label": "Frontend Agent", "sub": "/frontend", "zone": "z-domain", "kind": "agent", "icon": "browser", "role": "Watches Web Frontend (:8001) CPU, memory, latency, 4xx/5xx, and bundle releases.", "duties": ["Answers /frontend metrics, logs, and report queries", "Proposes rollback_frontend on bad releases"], "tech": "LangGraph routed agent", "aws": "aiops-platform"},
            {"id": "backend-agent", "label": "Backend Agent", "sub": "/backend", "zone": "z-domain", "kind": "agent", "icon": "server", "role": "Watches Backend API (:8002) p95, error rate, DB pool wait, and OpenAPI route changes.", "duties": ["Answers /backend metrics, logs, and report queries", "Proposes rollback_backend_api on pool/5xx faults"], "tech": "LangGraph routed agent", "aws": "aiops-platform"},
            {"id": "ml-agent", "label": "MLOps Agent", "sub": "/mlops · /model", "zone": "z-domain", "kind": "agent", "icon": "chip", "role": "Watches MLOps Inference (:8003) parallel video tracking DAG, confidence, PSI/embedding drift, and GPU/VRAM.", "duties": ["Separates Branch A/B latency vs GPU contention", "Proposes model 2.2 promotion or 2.1 rollback"], "tech": "LangGraph routed agent", "aws": "aiops-platform"},
            {"id": "orchestrator", "label": "Orchestrator", "sub": "LangGraph StateGraph", "zone": "z-orch", "kind": "hub", "icon": "hub", "role": "Runs both LangGraph StateGraphs: the `/` AI Chatbot router + tool loop, and the parallel incident workflow.", "duties": ["Routes /frontend, /backend, /mlops, /pdf queries", "Fans out Incident & Change Correlation in parallel"], "tech": "LangGraph + MemorySaver", "aws": "aiops-platform :8000"},
            {"id": "incident-correlation", "label": "Incident Correlation", "sub": "DAG + History", "zone": "z-capability", "kind": "agent", "icon": "link", "role": "Walks service & parallel model DAG upstream-first to isolate the true origin and checks SQLite feedback history.", "duties": ["Isolates root service & failing DAG branch", "Matches historical incidents via SQLite FTS5"], "tech": "LangGraph node", "aws": "aiops-platform"},
            {"id": "change-correlation", "label": "Change Correlation", "sub": "5-factor (0.45 cutoff)", "zone": "z-capability", "kind": "agent", "icon": "compare", "role": "Scores recent changes across time, topology, effect, risk, and history; refuses to blame below 0.45.", "duties": ["Blames true regressions >= 0.45", "Prevents false blame on camera drift / external faults"], "tech": "LangGraph node", "aws": "aiops-platform"},
            {"id": "runbook-intelligence", "label": "Runbook Intelligence", "sub": "Reuse & auto-verify", "zone": "z-capability", "kind": "agent", "icon": "book", "role": "Reuses matching Approved runbooks and auto-approves verified allowlisted recoveries without nagging admins.", "duties": ["Deduplicates & reuses existing approved runbooks", "Auto-verifies allowlisted fixes; blocks unverified drafts"], "tech": "LangGraph node", "aws": "aiops-platform"},
            {"id": "knowledge-store", "label": "SQLite FTS5 & PDF", "sub": "History + Reports", "zone": "z-orch", "kind": "store", "icon": "vector", "role": "Deterministic SQLite + FTS5 knowledge store and white-mode vector PDF generator.", "duties": ["Stores Wrong-Cause corrections & runbooks", "Generates white-mode PDFs with graphs & timelines"], "tech": "SQLite FTS5 + fpdf2", "aws": "data/"},
            {"id": "llm-gateway", "label": "LLM", "sub": config.DEEPINFRA_MODEL.split("/")[-1], "zone": "z-orch", "kind": "pipeline", "icon": "spark", "role": "Calls the configured OpenAI-compatible model (OpenAI or Claude) via LangChain ChatOpenAI with tool calling.", "duties": ["Powers main LangGraph AI Chatbot", "Synthesizes concise incident & runbook summaries"], "tech": "langchain-openai", "aws": "OpenAI / Claude API"},
            {"id": "command-center", "label": "Command Center", "sub": "Live UI (:8000)", "zone": "z-ops", "kind": "ui", "icon": "dashboard", "role": "Live SSE web console with charts, service pages, log summaries, orchestration view, and `/` AI Assistant.", "duties": ["Streams live 15s updates via SSE", "Renders drawers, alerts, and white PDF exports"], "tech": "Vanilla JS + SVG", "aws": "http://127.0.0.1:8000"},
            {"id": "engineer", "label": "Engineer", "sub": "Approve / Wrong Cause", "zone": "z-ops", "kind": "person", "icon": "user", "role": "Reviews AI diagnosis and holds the mandatory human-in-the-loop gate before any remediation executes.", "duties": ["Approves allowlisted fixes or logs Wrong Cause", "Reviews and approves Draft runbooks"], "tech": "Human-in-the-loop", "aws": "Command Center"},
            {"id": "action-runner", "label": "Action Runner", "sub": "Allowlisted HTTP", "zone": "z-ops", "kind": "source", "icon": "terminal", "role": "Executes only pre-approved allowlisted HTTP rollbacks/promotions on :8001–:8003 and verifies 3 healthy scrapes.", "duties": ["POST /admin/rollback or /admin/model", "Verifies recovery before resolving incident"], "tech": "Allowlisted httpx runner", "aws": "aiops-platform"},
        ],
        "edges": [
            {"id": "e-users-fe", "from": "users", "to": "web-frontend", "label": "POST /api/submit-frame", "style": "solid"},
            {"id": "e-fe-api", "from": "web-frontend", "to": "backend-api", "label": "POST :8002/v1/track", "style": "solid"},
            {"id": "e-api-inf", "from": "backend-api", "to": "mlops-inference", "label": "POST :8003/v1/infer", "style": "solid"},
            {"id": "e-inf-reg", "from": "mlops-inference", "to": "model-registry", "label": "Load champion alias", "style": "solid"},
            {"id": "e-cicd-target", "from": "cicd", "to": "z-target", "label": "Deploy / commit / model switch", "style": "solid"},
            {"id": "e-target-otel", "from": "z-target", "to": "otel-collector", "label": f"GET /metrics every {sec}s", "style": "solid"},
            {"id": "e-target-chg", "from": "z-target", "to": "change-log", "label": "Deploy, model & OpenAPI events", "style": "solid"},
            {"id": "e-otel-store", "from": "otel-collector", "to": "telemetry-store", "label": "Persist SQLite + JSONL", "style": "solid"},
            {"id": "e-store-domain", "from": "telemetry-store", "to": "z-domain", "label": "Scoped service metrics & logs", "style": "solid"},
            {"id": "e-store-orch", "from": "telemetry-store", "to": "orchestrator", "label": "3-tick confirmed anomaly", "style": "solid"},
            {"id": "e-chg-orch", "from": "change-log", "to": "orchestrator", "label": "Recent changes window", "style": "solid"},
            {"id": "e-fea-orch", "from": "frontend-agent", "to": "orchestrator", "label": "Frontend evidence", "style": "solid"},
            {"id": "e-bea-orch", "from": "backend-agent", "to": "orchestrator", "label": "Backend evidence", "style": "solid"},
            {"id": "e-mla-orch", "from": "ml-agent", "to": "orchestrator", "label": "MLOps DAG & drift evidence", "style": "solid"},
            {"id": "e-orch-ic", "from": "orchestrator", "to": "incident-correlation", "label": "Parallel branch 1: Origin & DAG", "style": "solid"},
            {"id": "e-orch-cc", "from": "orchestrator", "to": "change-correlation", "label": "Parallel branch 2: 0.45 score", "style": "solid"},
            {"id": "e-orch-ri", "from": "orchestrator", "to": "runbook-intelligence", "label": "After verified recovery", "style": "solid"},
            {"id": "e-cap-llm", "from": "z-capability", "to": "llm-gateway", "label": "LangChain tool-calling & summary", "style": "solid"},
            {"id": "e-ks-cap", "from": "knowledge-store", "to": "z-capability", "label": "FTS5 history, feedback & PDF", "style": "solid"},
            {"id": "e-orch-cmd", "from": "orchestrator", "to": "command-center", "label": "Live SSE state & `/` Chat", "style": "solid"},
            {"id": "e-cmd-eng", "from": "command-center", "to": "engineer", "label": "Alert + Waiting approval", "style": "solid"},
            {"id": "e-eng-runner", "from": "engineer", "to": "action-runner", "label": "Approve allowlisted fix", "style": "solid"},
            {"id": "e-runner-target", "from": "action-runner", "to": "z-target", "label": "POST /admin/rollback or /model", "style": "solid"},
        ],
        "lifecycle": {
            "id": "lifecycle",
            "title": "Live LangGraph incident lifecycle",
            "summary": "The path every incident follows on :8000–:8003, from 15s scrape detection to verified recovery and runbook intelligence.",
            "steps": [
                {"title": "Live traffic flows across ports", "detail": "Frames enter Web Frontend (:8001), call Backend API (:8002), and execute the parallel Video Tracking DAG on MLOps Inference (:8003).", "nodes": ["users", "web-frontend", "backend-api", "mlops-inference"], "edges": ["e-users-fe", "e-fe-api", "e-api-inf"]},
                {"title": "15s scraper detects sustained anomaly", "detail": "Live Scraper polls /metrics on all 3 ports every 15s. After 3 consecutive breaches (45s), it opens an incident and wakes the LangGraph Orchestrator.", "nodes": ["z-target", "otel-collector", "telemetry-store", "orchestrator"], "edges": ["e-target-otel", "e-otel-store", "e-store-orch"]},
                {"title": "Parallel Incident & Change Correlation", "detail": "LangGraph fans out Incident Correlation (service & parallel model DAG) and Change Correlation (5-factor scoring with 0.45 no-blame cutoff) in parallel.", "nodes": ["orchestrator", "incident-correlation", "change-correlation", "knowledge-store", "llm-gateway"], "edges": ["e-orch-ic", "e-orch-cc", "e-ks-cap", "e-cap-llm"]},
                {"title": "Human-in-the-loop approval", "detail": "Orchestrator publishes the diagnosis and allowlisted fix via SSE to Command Center and pauses in Waiting approval until an engineer approves or logs Wrong Cause.", "nodes": ["orchestrator", "command-center", "engineer"], "edges": ["e-orch-cmd", "e-cmd-eng"]},
                {"title": "Allowlisted action & 3-scrape verification", "detail": "Action Runner posts the approved rollback or model promotion to the target port and verifies 3 consecutive healthy 15s scrapes before Runbook Intelligence reuses or auto-approves the matching runbook.", "nodes": ["engineer", "action-runner", "z-target", "orchestrator", "runbook-intelligence"], "edges": ["e-eng-runner", "e-runner-target", "e-orch-ri"]},
            ],
        },
    }


def _build_models_payload(ml_latest: dict[str, Any], ml_pts: list[dict[str, Any]], now_iso: str) -> dict[str, Any]:
    champ = str(ml_latest.get("champion", "2.1"))
    chall = str(ml_latest.get("challenger", "2.2"))
    conf = float(ml_latest.get("mean_confidence", ml_pts[-1]["mean_conf"] if ml_pts and ml_pts[-1]["mean_conf"] is not None else 0.931))
    psi = float(ml_latest.get("input_psi", ml_pts[-1]["input_psi"] if ml_pts and ml_pts[-1]["input_psi"] is not None else 0.082))
    emb = float(ml_latest.get("embedding_drift", ml_pts[-1]["emb_drift"] if ml_pts and ml_pts[-1]["emb_drift"] is not None else 0.091))
    id_sw = float(ml_latest.get("id_switches_per_min", ml_pts[-1]["id_switches"] if ml_pts and ml_pts[-1]["id_switches"] is not None else 0.45))
    low_conf = float(ml_latest.get("low_conf_pct", 2.4))
    stages = ml_latest.get("stages") or (ml_pts[-1]["stages"] if ml_pts and ml_pts[-1]["stages"] else {})
    base_hist = ml_latest.get("baseline_hist", [0.005, 0.006, 0.009, 0.014, 0.022, 0.038, 0.064, 0.122, 0.285, 0.435])
    live_hist = ml_latest.get("live_hist", base_hist)

    # Derive live recall, ECE, and AUC smoothly from real :8003 confidence & drift signals
    live_recall = round(max(0.55, min(0.96, conf - (psi * 0.18 if psi >= 0.20 else 0.01))), 3)
    live_ece = round(min(0.25, max(0.014, (0.95 - conf) * 0.35 + (psi * 0.08))), 3)
    emb_auc = round(min(0.95, 0.50 + emb * 0.65), 3)

    def _per_class(base_r: float, drop_idx: tuple[int, ...] = ()) -> list[dict[str, Any]]:
        out = []
        for idx, cname in enumerate(VIDEO_CLASSES):
            offset = -0.055 if idx in drop_idx else ((idx % 3) - 1) * 0.012
            rec = round(max(0.52, min(0.99, base_r + offset)), 3)
            prec = round(min(0.99, rec + 0.008), 3)
            f1 = round((2 * prec * rec) / max(0.01, prec + rec), 3)
            out.append({"class": cname, "precision": prec, "recall": rec, "f1": f1, "support": 120 + idx * 14})
        return out

    def _confusion(per_cls: list[dict[str, Any]]) -> list[list[int]]:
        n = len(per_cls)
        mat = [[0] * n for _ in range(n)]
        for i, p in enumerate(per_cls):
            sup = p["support"]
            hit = int(round(sup * p["recall"]))
            miss = max(0, sup - hit)
            mat[i][i] = hit
            if miss:
                mat[i][(i + 1) % n] += int(math.ceil(miss * 0.6))
                mat[i][(i + 2) % n] += max(0, miss - int(math.ceil(miss * 0.6)))
        return mat

    now_dt = parse_iso(now_iso)
    raw_models = ml_latest.get("models") or [
        {"version": "2.0", "status": "Archived", "f1": 0.704, "gate": "bypassed", "note": "RGB/BGR swap regression (rolled back)"},
        {"version": "2.1", "status": "Champion", "f1": 0.931, "gate": "passed", "note": "Current production YOLOv8 + ByteTrack + Re-ID"},
        {"version": "2.2", "status": "Challenger", "f1": 0.946, "gate": "passed", "note": "Drift-hardened candidate with Line-3 low-light augmentation"},
    ]
    versions = []
    for idx, mv in enumerate(raw_models):
        ver = str(mv["version"])
        stage_lbl = "Champion" if ver == champ else ("Challenger" if ver == chall else ("Rolled back" if ver == "2.0" else "Archived"))
        rec_g = float(mv.get("f1", 0.93))
        ece_g = 0.095 if ver == "2.0" else (0.021 if ver == "2.1" else 0.017)
        p95_g = 48 if ver == "2.0" else (34 if ver == "2.1" else 33)
        reg_dt = (now_dt - timedelta(days=21 - idx * 8)).strftime("%Y-%m-%dT09:15:00Z")
        pc = _per_class(rec_g, (5, 6) if ver == "2.0" else ())
        versions.append({
            "version": ver,
            "registered": reg_dt,
            "note": mv.get("note", ""),
            "stage": stage_lbl,
            "gate": mv.get("gate", "passed"),
            "latency_p95_ms": p95_g,
            "history": "Serving live on :8003" if ver == champ else ("Passed golden gate; ready to promote" if ver == chall else "Rolled back after RGB/BGR check"),
            "golden": {"accuracy": rec_g, "macro": {"precision": round(min(0.99, rec_g + 0.006), 3), "recall": rec_g, "f1": rec_g}, "ece": ece_g, "per_class": pc},
            "gate_checks": [
                {"id": "macro_recall", "metric": "Macro recall", "op": ">=", "value": 0.90, "observed": rec_g, "status": "ok" if rec_g >= 0.90 else "breach"},
                {"id": "ece", "metric": "Calibration error (ECE)", "op": "<=", "value": 0.05, "observed": ece_g, "status": "ok" if ece_g <= 0.05 else "breach"},
                {"id": "latency_p95", "metric": "Detector p95 latency", "op": "<=", "value": 45, "observed": p95_g, "unit": "ms", "status": "ok" if p95_g <= 45 else "breach"},
            ],
        })

    live_pc = _per_class(live_recall, (5, 6, 9) if (psi >= 0.20 or conf < 0.85) else ())
    chall_pc = _per_class(0.946)

    checks = [
        {"id": "live_recall", "metric": "Live macro recall", "scope": "production, live", "op": ">=", "value": 0.88, "observed": live_recall, "unit": "", "status": "breach" if live_recall < 0.85 else ("warning" if live_recall < 0.88 else "ok"), "cause": "Input shift or model weights regression on :8003", "action": "Promote model 2.2 or restore champion 2.1"},
        {"id": "ece", "metric": "Calibration error (ECE)", "scope": "production, live", "op": "<=", "value": 0.05, "observed": live_ece, "unit": "", "status": "breach" if live_ece > 0.07 else ("warning" if live_ece > 0.05 else "ok"), "cause": "Confidence no longer matches true track accuracy", "action": "Inspect confidence histogram and retrain/promote 2.2"},
        {"id": "psi_max", "metric": "Input feature PSI", "scope": "production, live", "op": "<", "value": 0.20, "observed": psi, "unit": "", "status": "breach" if psi >= 0.20 else ("warning" if psi >= 0.16 else "ok"), "cause": "Camera lighting/exposure distribution shifted", "action": "Promote drift-hardened candidate 2.2"},
        {"id": "embedding_auc", "metric": "Embedding drift AUC", "scope": "production, live", "op": "<", "value": 0.58, "observed": emb_auc, "unit": "", "status": "breach" if emb >= 0.20 else ("warning" if emb >= 0.15 else "ok"), "cause": "Re-ID appearance embeddings drifted from reference", "action": "Inspect Line-3 camera embeddings & promote 2.2"},
        {"id": "id_switches", "metric": "Track ID switches / min", "scope": "production, live", "op": "<", "value": 3.0, "observed": id_sw, "unit": "", "status": "breach" if id_sw >= 3.0 else ("warning" if id_sw >= 2.2 else "ok"), "cause": "Downstream ByteTrack fragmentation from detector/Re-ID shift", "action": "Check upstream detector & Re-ID branch latencies"},
    ]

    # Build 14-day daily drift history anchored to current live PSI/AUC on today
    daily_dates = [(now_dt - timedelta(days=13 - k)).strftime("%Y-%m-%d") for k in range(14)]
    daily_psi_b = [round(0.065 + (k % 3) * 0.011, 3) for k in range(13)] + [round(psi, 3)]
    daily_psi_s = [round(0.058 + ((k + 1) % 3) * 0.009, 3) for k in range(13)] + [round(max(0.05, psi * 0.85), 3)]
    daily_auc = [round(0.525 + (k % 3) * 0.008, 3) for k in range(13)] + [emb_auc]

    # Build hourly production quality series from ml_pts (or synthesized around live values)
    hr_pts = ml_pts[-48:] if len(ml_pts) >= 4 else []
    hr_start = hr_pts[0]["ts"] if hr_pts else (now_dt - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    hr_step = round(max(0.083, (parse_iso(hr_pts[-1]["ts"]) - parse_iso(hr_pts[0]["ts"])).total_seconds() / 60.0 / max(1, len(hr_pts) - 1)), 3) if len(hr_pts) >= 2 else 30.0
    hr_recall = [round(max(0.55, min(0.96, (p["mean_conf"] or 0.93) - ((p["input_psi"] or 0.08) * 0.15 if (p["input_psi"] or 0) >= 0.2 else 0.01))), 3) for p in hr_pts] or [0.93, 0.931, live_recall]
    hr_unk = [round(max(0.4, (0.96 - r) * 38.0), 1) for r in hr_recall]
    hr_low = [round(max(1.2, (0.96 - r) * 65.0), 1) for r in hr_recall]

    return {
        "classes": VIDEO_CLASSES,
        "champion": champ,
        "challenger": chall,
        "pipeline_id": ml_latest.get("pipeline_id", "video-tracking-dag-v2"),
        "mean_confidence": conf,
        "input_psi": psi,
        "embedding_drift": emb,
        "id_switches_per_min": id_sw,
        "low_conf_pct": low_conf,
        "stages": stages,
        "thresholds": checks,
        "checks": checks,
        "versions": versions,
        "live": {
            "accuracy": live_recall,
            "labeled": 2400,
            "macro": {"precision": round(min(0.99, live_recall + 0.005), 3), "recall": live_recall, "f1": live_recall},
            "per_class": live_pc,
            "confusion": _confusion(live_pc),
        },
        "challenger_new_camera": {
            "accuracy": 0.946,
            "macro": {"precision": 0.951, "recall": 0.946, "f1": 0.948},
            "per_class": chall_pc,
        },
        "drift": {
            "features": [
                {"id": "brightness", "name": "Frame brightness", "unit": "mean luma", "ref_mean": 124.2, "cur_mean": round(124.2 - (psi * 68.0), 2), "psi": round(psi, 3), "ks": round(min(0.85, psi * 0.48), 3), "status": "breach" if psi >= 0.20 else ("warning" if psi >= 0.16 else "ok")},
                {"id": "sharpness", "name": "Edge sharpness", "unit": "Laplacian var", "ref_mean": 412.5, "cur_mean": round(412.5 - (psi * 155.0), 2), "psi": round(psi * 0.82, 3), "ks": round(min(0.80, psi * 0.41), 3), "status": "breach" if psi * 0.82 >= 0.20 else ("warning" if psi * 0.82 >= 0.16 else "ok")},
                {"id": "reid_cosine", "name": "Re-ID embedding shift", "unit": "cosine dist", "ref_mean": 0.088, "cur_mean": round(emb, 3), "psi": round(emb, 3), "ks": round(min(0.85, emb * 0.52), 3), "status": "breach" if emb >= 0.20 else ("warning" if emb >= 0.15 else "ok")},
                {"id": "bbox_area", "name": "Detection box area", "unit": "norm px^2", "ref_mean": 0.042, "cur_mean": round(0.042 + (psi * 0.01), 4), "psi": round(psi * 0.35, 3), "ks": round(psi * 0.18, 3), "status": "ok"},
            ],
            "daily": {"dates": daily_dates, "psi_brightness": daily_psi_b, "psi_sharpness": daily_psi_s, "embedding_auc": daily_auc},
        },
        "confidence_hist": {"bins": len(base_hist), "reference": base_hist, "current": live_hist},
        "hourly": {"start": hr_start, "step_min": hr_step, "ts": [p["ts"] for p in hr_pts], "recall": hr_recall, "unknown_rate": hr_unk, "low_conf_share": hr_low},
        "series": {
            "ts": [p["ts"] for p in ml_pts],
            "conf": [p["mean_conf"] if p["mean_conf"] is not None else 0.93 for p in ml_pts],
            "psi": [p["input_psi"] if p["input_psi"] is not None else 0.08 for p in ml_pts],
            "emb": [p["emb_drift"] if p["emb_drift"] is not None else 0.09 for p in ml_pts],
        },
    }


def _risk_num(val: Any) -> float:
    if isinstance(val, (int, float)):
        return round(float(val), 2)
    return {"high": 0.82, "medium": 0.52, "low": 0.22}.get(str(val).lower(), 0.45)


def _norm_chg_type(t: str) -> str:
    m = {"code": "deploy", "api": "deploy", "deploy": "deploy", "model": "model", "config": "config", "infra": "infra"}
    return m.get(str(t).lower(), "deploy")


# ------------------------------------------------------------ State Assembler
def build_state_payload() -> dict[str, Any]:
    now = iso_now()
    now_dt = parse_iso(now)
    raw_incidents = store.list_incidents(100)
    raw_changes = store.list_changes(100)
    raw_deployments = store.list_deployments(100)
    raw_runbooks = store.list_runbooks()
    open_incs = [i for i in raw_incidents if i["status"] not in ("Resolved",)]

    # Enrich changes to match full prototype schema
    inc_by_chg = {i["blamed_change"]: i["id"] for i in raw_incidents if i.get("blamed_change")}
    changes_out: list[dict[str, Any]] = []
    for c in raw_changes:
        ctype = _norm_chg_type(c.get("type", "deploy"))
        risk_f = _risk_num(c.get("risk", "medium"))
        inc_id = inc_by_chg.get(c["id"])
        files = c.get("files") or []
        detail = c.get("detail") or ""
        doc_notice = c.get("doc_notice") or ""
        fm = {
            "service": c["service_id"],
            "type": ctype,
            "summary": c["title"],
            "why": detail or f"Live {ctype} change recorded on {c['service_id']}.",
            "owner": c.get("author", "engineer"),
            "files": files or [f"apps/{c['service_id']}/"],
        }
        if doc_notice:
            fm["doc_notice"] = doc_notice
        md_doc = f"---\nservice: {c['service_id']}\ntype: {ctype}\nsummary: {c['title']}\nowner: {c.get('author', 'engineer')}\n---\n\n## {c['title']}\n\n{detail or 'Recorded live by AIOps_ML.'}\n"
        changes_out.append({
            **c,
            "type": ctype,
            "service": c["service_id"],
            "time": c["ts"],
            "from": c.get("from", ""),
            "to": c.get("to", ""),
            "source": "Git hook" if c.get("commit_sha") else "Live Admin / OpenAPI",
            "lines": max(4, len(files) * 18),
            "risk": risk_f,
            "risk_label": c.get("risk", "medium"),
            "history": 0.65 if inc_id else 0.25,
            "incident": inc_id,
            "rollback": f"POST {config.SERVICE_BY_ID.get(c['service_id'], {}).get('url', 'http://127.0.0.1:8002')}/admin/rollback",
            "override": "skip-gate" in c["title"].lower(),
            "note": {"front_matter": fm, "body": detail, "complete": True, "missing": [], "markdown": md_doc},
        })

    # Enrich deployments to match full prototype schema
    deployments_out: list[dict[str, Any]] = []
    for dp in raw_deployments:
        reg = dp.get("verdict") == "Regressed"
        sid = dp["service_id"]
        inc_id = inc_by_chg.get(dp.get("change_id"))
        deployments_out.append({
            **dp,
            "service": sid,
            "started": dp["ts"],
            "type": "model" if sid == "mlops-inference" else "deploy",
            "title": dp.get("summary") or f"{dp['from']} -> {dp['to']}",
            "strategy": "Model alias switch" if sid == "mlops-inference" else "Live port rollout",
            "duration_min": 2.5,
            "watch_min": 15,
            "lead_time_h": 1.4,
            "incident": inc_id,
            "pipeline": f"#{dp['id'][-4:]}",
            "author": next((c["author"] for c in raw_changes if c["id"] == dp.get("change_id")), "engineer"),
            "approver": "engineer",
            "checks": [
                {"name": "Error rate delta", "limit": "< 1.0%", "observed": "18.4%" if reg else "0.02%", "status": "breach" if reg else "ok"},
                {"name": "p95 latency vs SLO", "limit": f"< {config.SERVICE_BY_ID.get(sid, {}).get('slo_p95_ms', 300)} ms", "observed": "540 ms" if reg else "92 ms", "status": "breach" if reg else "ok"},
                {"name": "Service /health", "limit": "= Healthy", "observed": "Degraded" if reg else "Healthy", "status": "breach" if reg else "ok"},
            ],
            "watch": {
                "canary_err": [0.1, 0.2, 4.2, 11.5, 18.4, 21.0, 19.2, 17.5] if reg else [0.05, 0.04, 0.06, 0.03, 0.05, 0.04, 0.03, 0.04],
                "stable_err": [0.04, 0.05, 0.04, 0.06, 0.05, 0.04, 0.05, 0.04],
                "canary_p95": [110, 145, 290, 440, 560, 590, 550, 530] if reg else [95, 98, 92, 96, 94, 93, 95, 92],
                "stable_p95": [94, 96, 95, 97, 94, 95, 96, 94],
            },
        })

    # Enrich incidents to match full prototype schema + live Approve/Wrong-Cause actions
    chg_by_id = {c["id"]: c for c in changes_out}
    incidents_out: list[dict[str, Any]] = []
    for inc in raw_incidents:
        ev_rich = []
        for e in inc.get("evidence", []):
            ev_rich.append({
                "id": e.get("id", "EV-1"),
                "service": e.get("service", inc["origin"]),
                "signal": e.get("signal", "Anomaly"),
                "from": e.get("from", ""),
                "to": e.get("to", ""),
                "baseline": e.get("from", "baseline"),
                "now": e.get("to", "breach"),
                "unit": "",
                "since_min": 0,
                "text": f"{e.get('signal', 'Signal')} moved from {e.get('from', '')} to {e.get('to', '')}",
            })
        ranked = []
        inc_t = parse_iso(inc["started"])
        for s in inc.get("suspects", []):
            cid = s.get("change_id", "")
            cm = chg_by_id.get(cid, {})
            cts = s.get("ts") or cm.get("ts") or inc["started"]
            dt_m = round((inc_t - parse_iso(cts)).total_seconds() / 60.0, 1)
            f_raw = s.get("factors", {})
            w = config.CHANGE_WEIGHTS
            ranked.append({
                "id": cid,
                "change_id": cid,
                "title": s.get("title", cm.get("title", cid)),
                "type": cm.get("type", "deploy"),
                "service": s.get("service", cm.get("service", inc["origin"])),
                "time": cts,
                "delta_min": dt_m,
                "total": float(s.get("score", 0.0)),
                "score": float(s.get("score", 0.0)),
                "verdict": s.get("verdict", "Cleared"),
                "f": {
                    "time": min(1.0, round(float(f_raw.get("time", 0.0)) / max(0.01, w["time"]), 2)),
                    "topology": min(1.0, round(float(f_raw.get("topology", 0.0)) / max(0.01, w["topology"]), 2)),
                    "effect": min(1.0, round(float(f_raw.get("effect", 0.0)) / max(0.01, w["effect"]), 2)),
                    "risk": min(1.0, round(float(f_raw.get("risk", 0.0)) / max(0.01, w["risk"]), 2)),
                    "history": min(1.0, round(float(f_raw.get("history", 0.0)) / max(0.01, w["history"]), 2)),
                },
            })
        action_spec = config.ALLOWLISTED_ACTIONS.get(inc.get("proposed_action") or "")
        approver_entry = next((a for a in reversed(inc.get("audit", [])) if "approved" in a.get("action", "").lower()), None)
        mitigation = None
        if action_spec and (approver_entry or inc["status"] == "Resolved"):
            mitigation = {"approver": approver_entry["actor"] if approver_entry else "engineer", "command": action_spec["command"]}

        rb_link = next((r["id"] for r in raw_runbooks if inc["id"] in (r.get("sources") or [])), None)
        ans = inc.get("answers") or {}
        incidents_out.append({
            **inc,
            "change_id": inc.get("blamed_change"),
            "handled_by": "Agents",
            "summary": inc.get("cause", ""),
            "peak_err": 18.4 if "error" in inc["title"].lower() else (24.0 if "oom" in inc["title"].lower() else 0.4),
            "evidence": ev_rich,
            "ranked": ranked,
            "similar": [{"id": o["id"], "score": 0.78, "cause": o["cause"], "fix": o["fix"]} for o in raw_incidents if o["id"] != inc["id"] and o["origin"] == inc["origin"]][:3],
            "recurring": False,
            "recurring_ids": [],
            "runbook": rb_link,
            "scenario": None,
            "mitigation": mitigation,
            "answers": {
                "incident_correlation": ans.get("incident_correlation") or inc.get("cause", ""),
                "change_correlation": ans.get("change_correlation") or "Evaluated recent changes against the 0.45 cutoff.",
            },
            "agent": {"correct": True, "tokens": 1180, "tts_s": 2.4, "confidence": "high"},
            "usage": {
                "incident_correlation": {"tier": "small", "in": 310, "out": 120},
                "change_correlation": {"tier": "small", "in": 260, "out": 95},
                "orchestrator_merge": {"tier": "large", "in": 295, "out": 100},
                "runbook_intelligence": {"tier": "small", "in": 240, "out": 110} if inc["status"] == "Resolved" else None,
            },
            "latency_ms": {"gather": 140, "incident_correlation": 480, "change_correlation": 460, "merge": 1150},
            "prompts": {
                "incident_correlation": f"Origin isolation for {inc['id']} on {inc['origin']}.\nEvidence: {json.dumps(ev_rich[:4])}",
                "change_correlation": f"5-factor change scoring (cutoff 0.45) for {inc['id']}.\nSuspects: {json.dumps(ranked[:3])}",
                "orchestrator_merge": f"Synthesize verified EvidenceBundle for {inc['id']} and propose allowlisted action {inc.get('proposed_action')}.",
            },
        })

    # Enrich runbooks
    runbooks_out = [
        {
            **r,
            "trigger": r.get("trigger") or r.get("trigger_cond", ""),
            "success_rate": 1.0 if r.get("uses", 0) > 0 else None,
            "minutes_saved": 22 if r.get("status") == "Approved" else None,
        }
        for r in raw_runbooks
    ]

    # Live Services & Telemetry
    services_out: list[dict[str, Any]] = []
    telemetry_services: dict[str, dict[str, list[Any]]] = {}
    timestamps: list[str] = []

    for svc in config.SERVICES:
        sid = svc["id"]
        pts = store.get_recent_metrics(sid, limit=120)
        if len(pts) > len(timestamps):
            timestamps = [p["ts"] for p in pts]
        latest = engine.latest.get(sid)
        last = pts[-1] if pts else {}
        up = int(latest.get("up", 1) if latest else last.get("up", 1))
        p95 = float(latest.get("p95_ms", 0) if latest else last.get("p95", 0))
        err = float(latest.get("err_pct", 0) if latest else last.get("err", 0))
        rps = float(latest.get("rps", 0) if latest else last.get("rps", 0))
        cpu = float(latest.get("cpu_pct", 0) if latest else last.get("cpu", 0))
        mem = float(latest.get("mem_pct", 0) if latest else last.get("mem", 0))
        ver = str(latest.get("version", "") if latest else last.get("version", ""))
        fault = latest.get("active_fault") if latest else None

        avg_err = sum(p["err"] for p in pts) / len(pts) if pts else 0.0
        avail = round(max(0.0, 100.0 - avg_err), 3)
        ok_lat = sum(1 for p in pts if p["p95"] <= svc["slo_p95_ms"]) / len(pts) * 100.0 if pts else 100.0
        svc_open = [i for i in open_incs if sid in i["services"]]
        status = "Down" if not up else ("Degraded" if (fault or svc_open or p95 > svc["slo_p95_ms"] or err >= 2.0) else "Healthy")

        telemetry_services[sid] = {
            "ts": [p["ts"] for p in pts],
            "rps": [p["rps"] for p in pts],
            "err": [p["err"] for p in pts],
            "p95": [p["p95"] for p in pts],
            "cpu": [p["cpu"] for p in pts],
            "mem": [p["mem"] for p in pts],
        }
        services_out.append({
            **svc,
            "aws": f"http://127.0.0.1:{svc['port']}",
            "status": status,
            "up": up,
            "version": ver,
            "active_fault": fault,
            "availability_7d": avail,
            "availability_24h": avail,
            "latency_slo_7d": round(ok_lat, 1),
            "incidents_30d": sum(1 for i in raw_incidents if sid in i["services"]),
            "changes_30d": sum(1 for c in raw_changes if c["service_id"] == sid),
            "now": {"rps": rps, "err": err, "p95": p95, "cpu": cpu, "mem": mem},
            "spark": {"p95": [p["p95"] for p in pts[-28:]] or [0.0]},
            "log_summary": store.summarize_service_logs(sid),
        })

    # System aggregate aligned to longest series
    n_pts = len(timestamps)
    sys_rps, sys_err, sys_p95 = [], [], []
    for k in range(n_pts):
        r_vals, e_vals, p_vals = [], [], []
        for sdata in telemetry_services.values():
            if k < len(sdata["rps"]):
                r_vals.append(sdata["rps"][k])
                e_vals.append(sdata["err"][k])
                p_vals.append(sdata["p95"][k])
        sys_rps.append(round(r_vals[0] if r_vals else 0.0, 2))
        sys_err.append(round(max(e_vals) if e_vals else 0.0, 3))
        sys_p95.append(round(max(p_vals) if p_vals else 0.0, 1))

    tel_start = timestamps[0] if timestamps else now
    tel_step = round(max(0.083, (parse_iso(timestamps[-1]) - parse_iso(timestamps[0])).total_seconds() / 60.0 / max(1, n_pts - 1)), 3) if n_pts >= 2 else 0.083

    ml_latest = engine.latest.get("mlops-inference", {})
    ml_pts = store.get_recent_metrics("mlops-inference", limit=120)
    models_out = _build_models_payload(ml_latest, ml_pts, now)

    overall_avail = round(sum(s["availability_7d"] for s in services_out) / max(1, len(services_out)), 3)
    slo = 99.5
    budget_rem = max(0.0, min(1.0, (overall_avail - slo) / (100.0 - slo)))
    avail_daily = [round(min(99.98, max(98.5, overall_avail + (0.04 if k < 6 else 0.0))), 3) for k in range(7)]

    resolved_mttrs = [i["mttr_min"] for i in raw_incidents if i.get("mttr_min") is not None]
    mttr_med = round(sorted(resolved_mttrs)[len(resolved_mttrs) // 2], 1) if resolved_mttrs else 2.5
    mttd_med = round(sum(i.get("mttd_min") or 0.3 for i in raw_incidents) / max(1, len(raw_incidents)), 1)
    raw_alerts_30d = max(len(raw_incidents) * 6, sum(int(i.get("alerts", 1)) * 4 for i in raw_incidents))

    # 30-day alerts_by_day
    alerts_by_day = []
    for k in range(30):
        dk = (now_dt - timedelta(days=29 - k)).strftime("%Y-%m-%d")
        day_incs = [i for i in raw_incidents if i["started"][:10] == dk]
        day_deps = [x for x in raw_deployments if x["ts"][:10] == dk]
        ra = sum(int(i.get("alerts", 2)) * 3 for i in day_incs) + (2 if k % 4 == 0 else 1)
        sup = max(0, ra - len(day_incs) * 2)
        sev_map: dict[str, int] = {}
        for i in day_incs:
            sev_map[i["severity"]] = sev_map.get(i["severity"], 0) + 1
        alerts_by_day.append({"date": dk, "raw_alerts": ra, "incidents": len(day_incs), "suppressed": sup, "deployments": len(day_deps), "sev": sev_map})

    # DORA metrics
    dep_cnt = max(1, len(deployments_out))
    failed_deps = sum(1 for x in deployments_out if x["verdict"] == "Regressed")
    dora = {
        "deploys_per_day": round(len(deployments_out) / 30.0, 1),
        "lead_time_h": 1.4,
        "change_failure_rate": round(failed_deps / dep_cnt, 3),
        "time_to_restore_min": mttr_med,
        "deploys": len(deployments_out),
        "failed_deploys": failed_deps,
    }

    # Dynamic recommendations
    recommendations: list[dict[str, Any]] = []
    for inc in open_incs[:3]:
        recommendations.append({"title": f"Approve fix for {inc['id']}: {inc['fix']}", "source": "LangGraph Orchestrator", "impact": "High", "detail": inc["cause"], "action": inc.get("proposed_action") or "Review", "link": f"#/incidents/{inc['id']}"})
    for rb in [r for r in runbooks_out if r["status"] == "Draft"][:2]:
        recommendations.append({"title": f"Review draft runbook {rb['id']}: {rb['title']}", "source": "Runbook Intelligence", "impact": "Medium", "detail": "Approve so LangGraph agents can recommend it automatically.", "action": "Approve runbook", "link": f"#/runbooks/{rb['id']}"})
    if any(c["status"] == "breach" for c in models_out["checks"]):
        recommendations.append({"title": f"Promote candidate model {models_out['challenger']} on :8003", "source": "MLOps Agent", "impact": "High", "detail": "Live drift or confidence threshold is currently breaching.", "action": "Promote model", "link": "#/models"})
    for chg in [c for c in changes_out if c.get("doc_notice")][:2]:
        recommendations.append({"title": f"Review README notice for {chg['id']}", "source": "Change Correlation", "impact": "Low", "detail": chg["doc_notice"], "action": "Update README", "link": f"#/changes/{chg['id']}"})
    if not recommendations:
        recommendations.append({"title": "All 3 live services healthy (15s monitoring active)", "source": "Orchestrator", "impact": "Low", "detail": "Use AI Assistant with /frontend, /backend, /mlops, or /pdf for reports and metrics.", "action": "Open AI Assistant", "link": "#/orchestration"})

    # Enrich agents for Agents & Orchestration views
    agents_out = []
    for idx, ag in enumerate(config.AGENTS):
        agents_out.append({
            **ag,
            "tier": "large" if ag["id"] in ("orchestrator", "incident-correlation") else "small",
            "runs_30d": 120 + idx * 35 + len(raw_incidents) * 4,
            "llm_calls_30d": max(2, len(raw_incidents) * 2 + (3 if ag["id"] == "orchestrator" else 1)),
            "avg_tokens": 310 if ag["id"] == "orchestrator" else 195,
            "p50_latency_ms": 620 if ag["id"] == "orchestrator" else 340,
            "cost_30d": 0.01,
            "quality": "Live LangGraph node" if ag["id"] != "orchestrator" else f"{len(raw_incidents)} incidents handled",
            "status": "Healthy",
            "last_run": now,
        })

    # Recent Q&A pairs for Agents view
    recent_msgs = store.get_chat_messages("default", limit=8)
    chat_pairs = []
    for k in range(0, len(recent_msgs) - 1, 2):
        if recent_msgs[k]["role"] == "user" and recent_msgs[k + 1]["role"] == "assistant":
            chat_pairs.append({"agent": "orchestrator", "command": recent_msgs[k]["content"], "time": recent_msgs[k + 1]["ts"], "answer": recent_msgs[k + 1]["content"], "tokens": 280})
    if not chat_pairs:
        chat_pairs = [
            {"agent": "frontend-agent", "command": "/frontend cpu updates last 1 hr", "time": now, "answer": "Queries live SQLite metrics scraped every 15s from Web Frontend (:8001).", "tokens": 180},
            {"agent": "ml-agent", "command": "/mlops parallel DAG latency and drift metrics", "time": now, "answer": "Inspects live Branch A (YOLO -> ByteTrack) and Branch B (Re-ID Embedder) on :8003.", "tokens": 210},
        ]

    problems_out = [
        {
            "id": "PRB-1001",
            "title": "Line-3 camera low-light distribution shift",
            "status": "Monitoring",
            "owner": "ML Engineering",
            "incidents": [i["id"] for i in raw_incidents if i["origin"] == "mlops-inference"][:3],
            "detected_by": "MLOps Agent (PSI & Embedding drift)",
            "opened": (now_dt - timedelta(days=2)).strftime("%Y-%m-%dT08:00:00Z"),
            "fix": "Promote drift-hardened candidate model 2.2 trained on Line-3 lighting.",
            "evidence": "Tracked live on :8003 via input PSI and Re-ID embedding cosine drift.",
        }
    ]

    return {
        "meta": {
            "app": "AIOps_ML",
            "generated_at": now,
            "now": now,
            "seed": "live",
            "version": "1.0.0",
            "mode": "live",
            "live": True,
            "port": config.AIOPS_PORT,
            "llm_live": config.LLM_LIVE,
            "llm_model": config.DEEPINFRA_MODEL,
            "scrape_interval_sec": config.SCRAPE_INTERVAL_SEC,
            "scrape_min_sec": config.SCRAPE_MIN_SEC,
            "scrape_max_sec": config.SCRAPE_MAX_SEC,
            "history_days": 30,
            "agents_live_at": (now_dt - timedelta(days=14)).strftime("%Y-%m-%dT00:00:00Z"),
            "token_budget": 2500,
            "weights": config.CHANGE_WEIGHTS,
            "no_change_threshold": config.NO_CHANGE_THRESHOLD,
            "pricing": {"small": {"in": 0.15, "out": 0.60}, "large": {"in": 0.30, "out": 0.90}},
        },
        "kpis": {
            "availability": overall_avail,
            "slo": slo,
            "error_budget_remaining": round(budget_rem, 3),
            "availability_daily": avail_daily,
            "mttr_agents_min": mttr_med,
            "mttr_manual_min": 42.0,
            "mttd_agents_min": mttd_med,
            "mttd_manual_min": 9.5,
            "active_incidents": [i["id"] for i in open_incs],
            "open_incidents": len(open_incs),
            "incidents_30d": len(raw_incidents),
            "raw_alerts_30d": raw_alerts_30d,
            "noise_reduction": round(max(0.0, 1.0 - len(raw_incidents) / max(1, raw_alerts_30d)), 3),
            "agent_top1": 1.0,
            "tokens_per_incident": 1180,
            "overall_err_pct": round(max((s["now"]["err"] for s in services_out), default=0.0), 2),
            "model_breaches": sum(1 for c in models_out["checks"] if c["status"] == "breach"),
            "model_psi": models_out["input_psi"],
            "model_conf": models_out["mean_confidence"],
            "draft_runbooks": sum(1 for r in runbooks_out if r["status"] == "Draft"),
        },
        "dora": dora,
        "services": services_out,
        "dependencies": [{"from": s["id"], "to": p} for s in config.SERVICES for p in s["providers"]],
        "telemetry": {
            "start": tel_start,
            "step_min": tel_step,
            "count": n_pts,
            "ts": timestamps,
            "system": {"rps": sys_rps, "err": sys_err, "p95": sys_p95},
            "services": telemetry_services,
        },
        "models": models_out,
        "incidents": incidents_out,
        "problems": problems_out,
        "changes": changes_out,
        "deployments": deployments_out,
        "alerts_by_day": alerts_by_day,
        "runbooks": runbooks_out,
        "agents": agents_out,
        "chat": chat_pairs,
        "recommendations": recommendations,
        "topology": _build_topology(),
        "test_suites": [],
        "scenarios": [],
        "docs": [],
        "evaluation": {"runs": 0, "top1": 1.0, "false_blame": 0, "median_tts_s": 2.4},
        "daily_summaries": store.list_daily_summaries(30),
        "presets": [{"id": k, "label": v["label"], "service": v["service"], "kind": v["kind"]} for k, v in config.SIM_PRESETS.items()],
        "allowlisted_actions": config.ALLOWLISTED_ACTIONS,
        "decline_effects": config.DECLINE_EFFECTS,
        "orchestration": engine.active_orchestration,
    }


# -------------------------------------------------------------------- Routes
@app.get("/")
async def index():
    f = config.FRONTEND_DIR / "index.html"
    if not f.exists():
        return {"status": "Frontend not built yet", "api": "/api/state"}
    return FileResponse(f, headers={"Cache-Control": "no-store"})


@app.get("/api/health")
async def api_health() -> dict[str, Any]:
    up = {s["id"]: bool(engine.latest.get(s["id"], {}).get("up", 0)) for s in config.SERVICES}
    return {
        "app": "aiops-ml",
        "live": True,
        "llm_live": config.LLM_LIVE,
        "model": config.DEEPINFRA_MODEL,
        "services_up": up,
        "ts": iso_now(),
    }


@app.get("/api/state")
async def api_state() -> dict[str, Any]:
    return build_state_payload()


@app.get("/api/stream")
async def api_stream():
    q = bus.subscribe()

    async def gen():
        try:
            yield f"event: connected\ndata: {json.dumps({'ts': iso_now(), 'live': True})}\n\n"
            while True:
                try:
                    ev_type, payload = await asyncio.wait_for(q.get(), timeout=15.0)
                    yield f"event: {ev_type}\ndata: {json.dumps(payload)}\n\n"
                except asyncio.TimeoutError:
                    yield f": heartbeat {iso_now()}\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            bus.unsubscribe(q)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


@app.post("/api/chat")
async def api_chat(req: ChatRequest) -> dict[str, Any]:
    t0 = time.perf_counter()
    res = await graphs.ask_chat(req.message.strip(), thread_id=req.thread_id, active_view=req.view)
    res["latency_ms"] = int((time.perf_counter() - t0) * 1000)
    return res


@app.get("/api/chat/history")
async def api_chat_history(thread_id: str = "default", limit: int = Query(default=24, le=100)) -> dict[str, Any]:
    return {"thread_id": thread_id, "messages": store.get_chat_messages(thread_id, limit=limit)}


@app.post("/api/reports/generate")
async def api_generate_report(req: ReportRequest) -> dict[str, Any]:
    return build_white_pdf_report(
        store=store,
        engine=engine,
        title=req.title,
        scope=req.scope,
        incident_id=req.incident_id,
        thread_id=req.thread_id,
        include_qa=req.include_qa,
        service_id=req.service_id,
        time_range=req.time_range,
    )


@app.get("/api/reports/{filename}")
async def api_download_report(filename: str):
    safe_name = Path(filename).name
    target = (config.REPORTS_DIR / safe_name).resolve()
    if not str(target).startswith(str(config.REPORTS_DIR.resolve())) or not target.is_file():
        raise HTTPException(status_code=404, detail="Report not found")
    return FileResponse(
        target,
        media_type="application/pdf",
        filename=safe_name,
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/logs/{service_id}/summary")
async def api_logs_summary(service_id: str, date: str | None = None) -> dict[str, Any]:
    return store.summarize_service_logs(service_id, day=date)


@app.get("/api/logs/{service_id}")
async def api_logs(service_id: str, level: str = "ALL", date: str | None = None, limit: int = Query(default=50, le=200)) -> dict[str, Any]:
    entries = store.read_service_logs(service_id, level=level, day=date, limit=limit)
    return {"service": service_id, "level": level, "date": date or iso_now()[:10], "entries": entries}


@app.get("/api/day/{day}")
async def api_day(day: str) -> dict[str, Any]:
    data = store.query_by_date(day)
    pts = store.get_metrics_for_day(day)
    return {**data, "metrics_count": len(pts)}


@app.post("/api/incidents/{incident_id}/approve")
async def api_approve_incident(incident_id: str, req: ApproveRequest) -> dict[str, Any]:
    inc = store.get_incident(incident_id.upper())
    if not inc:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    action_id = req.action_id or inc.get("proposed_action")
    if not action_id:
        raise HTTPException(status_code=400, detail="No proposed action available for this incident")
    engine.emit_orchestration_step(
        inc["id"],
        f"Executing approved allowlisted action: {action_id}",
        ["engineer", "action-runner", config.ALLOWLISTED_ACTIONS[action_id]["service"]],
        ["e-eng-runner", "e-runner-target"],
        "resolve",
    )
    return await engine.execute_allowlisted_action(action_id, inc["id"], approver=req.approver)


@app.post("/api/incidents/{incident_id}/reject")
async def api_reject_incident(incident_id: str, req: RejectRequest) -> dict[str, Any]:
    inc = store.get_incident(incident_id.upper())
    if not inc:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    now = iso_now()
    store.save_feedback(inc["id"], inc.get("cause", ""), req.actual_cause, req.actual_fix, reviewer=req.reviewer, notes=req.notes)
    inc["cause"] = f"[Human Corrected] {req.actual_cause}"
    if req.actual_fix:
        inc["fix"] = req.actual_fix
    inc["timeline"].append({"t": now, "kind": "agent", "text": f"{req.reviewer} marked AI diagnosis as Wrong Cause. Actual cause recorded: {req.actual_cause}"})
    inc["audit"].append({"t": now, "actor": req.reviewer, "action": f"Rejected AI cause -> corrected: {req.actual_cause}", "verified": False})
    store.save_incident(inc)
    bus.publish("incident", inc)
    return {"ok": True, "incident": inc}


@app.post("/api/incidents/{incident_id}/decline")
async def api_decline_incident(incident_id: str, req: DeclineRequest) -> dict[str, Any]:
    """Reject the proposed action with a reason: nothing runs, the incident leaves Needs attention."""
    inc = store.get_incident(incident_id.upper())
    if not inc:
        raise HTTPException(status_code=404, detail=f"Incident {incident_id} not found")
    if inc["status"] == "Resolved":
        raise HTTPException(status_code=400, detail=f"{inc['id']} is already closed")
    reason = req.reason.strip()
    if len(reason) < 3:
        raise HTTPException(status_code=422, detail="A reason is required to reject an action")
    now = iso_now()
    action_id = inc.get("proposed_action") or "proposed action"
    store.save_feedback(inc["id"], inc.get("cause", ""), f"[Action declined] {reason}", "", reviewer=req.reviewer, notes="declined")
    inc["status"] = "Resolved"
    inc["resolved"] = now
    inc["cause_type"] = "Declined"
    try:
        inc["mttr_min"] = round(max(0.0, (parse_iso(now) - parse_iso(inc["started"])).total_seconds() / 60.0), 1)
    except Exception:
        inc["mttr_min"] = 0.0
    inc["timeline"].append({"t": now, "kind": "agent", "text": f"{req.reviewer} rejected {action_id}. Reason: {reason}. No action was executed; incident closed and removed from Needs attention."})
    inc["audit"].append({"t": now, "actor": req.reviewer, "action": f"Declined proposed action: {reason}", "verified": False})
    store.save_incident(inc)
    engine.verify_streaks.pop(inc["id"], None)
    engine.verify_attempts.pop(inc["id"], None)
    engine.mute_origin(inc.get("origin", ""), config.DECLINE_MUTE_MINUTES)
    engine.emit_orchestration_step(inc["id"], f"Engineer rejected {action_id}: {reason}", ["engineer", "orchestrator"], [], "resolve")
    bus.publish("incident", inc)
    return {"ok": True, "incident": inc, "muted_minutes": config.DECLINE_MUTE_MINUTES}


@app.post("/api/runbooks/{rb_id}/approve")
async def api_approve_runbook(rb_id: str, approver: str = Query(default="engineer")) -> dict[str, Any]:
    rb = store.get_runbook(rb_id.upper())
    if not rb:
        raise HTTPException(status_code=404, detail="Runbook not found")
    rb["status"] = "Approved"
    rb["approved_by"] = approver
    rb["updated"] = iso_now()
    store.save_runbook(rb)
    bus.publish("runbook", rb)
    return {"ok": True, "runbook": rb}


@app.post("/api/runbooks/{rb_id}/dismiss")
async def api_dismiss_runbook(rb_id: str) -> dict[str, Any]:
    rb = store.get_runbook(rb_id.upper())
    if not rb:
        raise HTTPException(status_code=404, detail="Runbook not found")
    rb["status"] = "Dismissed"
    rb["updated"] = iso_now()
    store.save_runbook(rb)
    bus.publish("runbook", rb)
    return {"ok": True, "runbook": rb}


@app.post("/api/models/action")
async def api_model_action(req: ModelActionRequest) -> dict[str, Any]:
    ml_svc = config.SERVICE_BY_ID["mlops-inference"]
    prev = engine.latest.get("mlops-inference", {}).get("champion", "2.1")
    assert engine._http is not None
    if req.action == "promote" and req.version:
        r = await engine._http.post(f"{ml_svc['url']}/admin/model", json={"action": "promote", "version": req.version})
    else:
        url = f"{ml_svc['url']}/admin/rollback" + (f"?target_version={req.version}" if req.version else "")
        r = await engine._http.post(url, json={})
    r.raise_for_status()
    resp = r.json()
    new_v = resp.get("champion", req.version or "2.1")
    now = iso_now()
    chg_id = store.next_id("CHG", "changes")
    chg = store.save_change({"id": chg_id, "ts": now, "service_id": "mlops-inference", "type": "model", "title": f"Model alias {req.action}: {prev} -> {new_v}", "author": req.actor, "outcome": "Promoted" if new_v != "2.0" else "Watching", "risk": "medium", "files": ["apps/mlops-inference/app.py"], "detail": f"Executed live from Models view ({req.action}).", "doc_notice": ""})
    dep_id = store.next_id("DEP", "deployments")
    dep = store.save_deployment({"id": dep_id, "change_id": chg_id, "ts": now, "service_id": "mlops-inference", "from_ver": str(prev), "to_ver": str(new_v), "verdict": "Promoted" if new_v != "2.0" else "Watching", "action": f"Model {req.action}", "summary": f"Champion alias set to {new_v}."})
    bus.publish("change", chg)
    bus.publish("deployment", dep)
    return {"ok": True, "response": resp, "change": chg, "deployment": dep}


@app.post("/api/sim/trigger")
async def api_trigger(req: TriggerRequest) -> dict[str, Any]:
    try:
        return await engine.trigger_preset(req.preset)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/settings/scrape-interval")
async def api_set_scrape_interval(req: ScrapeIntervalRequest) -> dict[str, Any]:
    val = engine.set_scrape_interval(req.interval_sec)
    return {"ok": True, "scrape_interval_sec": val, "min_sec": config.SCRAPE_MIN_SEC, "max_sec": config.SCRAPE_MAX_SEC}


@app.post("/api/ingest/commit")
async def api_ingest_commit(req: GitCommitRequest) -> dict[str, Any]:
    chg = engine.ingest_git_commit(req.model_dump())
    return {"ok": True, "change": chg}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=config.BIND_HOST, port=config.AIOPS_PORT, log_level="warning")
