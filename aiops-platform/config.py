"""Configuration, service/model catalog, allowlisted actions, and portable .env loader.

Loads configuration from project-root `.env` (copy `sample.env` -> `.env`) or OS
environment variables. Zero hardcoded machine-specific paths so `git clone` works
identically on macOS, Linux, and Windows.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

AIOPS_DIR = Path(__file__).resolve().parent
ROOT_DIR = AIOPS_DIR.parent
FRONTEND_DIR = AIOPS_DIR / "frontend"
DATA_DIR = ROOT_DIR / "data"
LOGS_DIR = ROOT_DIR / "logs"
REPORTS_DIR = DATA_DIR / "reports"
DB_PATH = DATA_DIR / "aiops.db"

for _d in (DATA_DIR, LOGS_DIR, LOGS_DIR / "aiops", LOGS_DIR / "summaries", REPORTS_DIR):
    _d.mkdir(parents=True, exist_ok=True)


def _parse_env_file(path: Path) -> dict[str, str]:
    found: dict[str, str] = {}
    if not path.is_file():
        return found
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return found
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
        if not m:
            continue
        key, val = m.group(1), m.group(2)
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        found[key] = val
    return found


def load_env_keys() -> dict[str, str]:
    """Load env vars from project-root `.env` (and optional AIOPS_ENV_FILE)."""
    candidates: list[Path] = [ROOT_DIR / ".env", AIOPS_DIR / ".env"]
    custom = os.getenv("AIOPS_ENV_FILE", "").strip()
    if custom:
        candidates.insert(0, Path(custom))

    merged: dict[str, str] = {}
    for p in candidates:
        for k, v in _parse_env_file(p).items():
            if k not in merged and v:
                merged[k] = v

    for k, v in merged.items():
        if k not in os.environ:
            os.environ[k] = v
    return merged


_LOADED_ENV = load_env_keys()

BIND_HOST = os.getenv("BIND_HOST", "127.0.0.1").strip() or "127.0.0.1"
AIOPS_PORT = int(os.getenv("AIOPS_PORT", "8000"))
SCRAPE_MIN_SEC = 5.0
SCRAPE_MAX_SEC = 60.0
SCRAPE_INTERVAL_SEC = max(SCRAPE_MIN_SEC, min(SCRAPE_MAX_SEC, float(os.getenv("SCRAPE_INTERVAL_SEC", "15.0"))))

def _env_first(*names: str) -> str:
    """First non-empty value among the given environment variables, or an empty string."""
    for name in names:
        value = os.getenv(name, "").strip()
        if value:
            return value
    return ""


# LLM provider: any OpenAI-compatible endpoint, such as OpenAI or Claude (Anthropic's OpenAI-compatible API).
# LLM_* are the current names. The older DEEPINFRA_* names still work, so an existing .env keeps running unchanged.
_LEGACY_DEEPINFRA = not _env_first("LLM_API_KEY", "OPENAI_API_KEY") and bool(
    _env_first("DEEPINFRA_API_KEY", "DEEPINFRA_TOKEN", "DEEPINFRA_KEY")
)
LLM_API_KEY = _env_first("LLM_API_KEY", "OPENAI_API_KEY", "DEEPINFRA_API_KEY", "DEEPINFRA_TOKEN", "DEEPINFRA_KEY")
LLM_BASE_URL = (
    _env_first("LLM_BASE_URL", "OPENAI_BASE_URL", "DEEPINFRA_BASE_URL")
    or ("https://api.deepinfra.com/v1/openai" if _LEGACY_DEEPINFRA else "https://api.openai.com/v1")
).rstrip("/")
LLM_MODEL = _env_first("LLM_MODEL", "OPENAI_MODEL", "DEEPINFRA_MODEL") or (
    "deepseek-ai/DeepSeek-V3" if _LEGACY_DEEPINFRA else "gpt-6-luna"
)
LLM_MAX_TOKENS = int(_env_first("LLM_MAX_TOKENS", "DEEPINFRA_MAX_TOKENS") or "1024")
LLM_LIVE = bool(LLM_API_KEY) and not re.search(r"your_|placeholder", LLM_API_KEY, re.I)

# Names the rest of the code already uses.
DEEPINFRA_API_KEY = LLM_API_KEY
DEEPINFRA_BASE_URL = LLM_BASE_URL
DEEPINFRA_MODEL = LLM_MODEL
DEEPINFRA_MAX_TOKENS = LLM_MAX_TOKENS

SERVICES: list[dict[str, Any]] = [
    {
        "id": "web-frontend",
        "name": "Web Frontend",
        "kind": "Frontend",
        "stack": "Node.js 22, SPA",
        "owner": "Experience",
        "tier": 1,
        "port": int(os.getenv("WEB_FRONTEND_PORT", "8001")),
        "url": os.getenv("WEB_FRONTEND_URL", "http://127.0.0.1:8001").rstrip("/"),
        "agent": "frontend-agent",
        "slo_availability": 99.5,
        "slo_p95_ms": 500,
        "slo_err_pct": 1.0,
        "providers": ["backend-api"],
        "consumers": [],
        "log_dir": str(LOGS_DIR / "web-frontend"),
    },
    {
        "id": "backend-api",
        "name": "Backend API",
        "kind": "Backend",
        "stack": "Python 3.12, FastAPI",
        "owner": "Platform",
        "tier": 1,
        "port": int(os.getenv("BACKEND_API_PORT", "8002")),
        "url": os.getenv("BACKEND_API_URL", "http://127.0.0.1:8002").rstrip("/"),
        "agent": "backend-agent",
        "slo_availability": 99.5,
        "slo_p95_ms": 300,
        "slo_err_pct": 1.0,
        "providers": ["mlops-inference"],
        "consumers": ["web-frontend"],
        "log_dir": str(LOGS_DIR / "backend-api"),
    },
    {
        "id": "mlops-inference",
        "name": "MLOps Inference",
        "kind": "ML serving",
        "stack": "Python 3.12, FastAPI, Parallel Video DAG",
        "owner": "ML Engineering",
        "tier": 1,
        "port": int(os.getenv("MLOPS_INFERENCE_PORT", "8003")),
        "url": os.getenv("MLOPS_INFERENCE_URL", "http://127.0.0.1:8003").rstrip("/"),
        "agent": "ml-agent",
        "slo_availability": 99.5,
        "slo_p95_ms": 180,
        "slo_err_pct": 1.0,
        "providers": [],
        "consumers": ["backend-api"],
        "log_dir": str(LOGS_DIR / "mlops-inference"),
    },
]

SERVICE_BY_ID: dict[str, dict[str, Any]] = {s["id"]: s for s in SERVICES}
DEPENDENCIES: dict[str, list[str]] = {s["id"]: list(s["providers"]) for s in SERVICES}

AGENTS: list[dict[str, Any]] = [
    {"id": "orchestrator", "name": "Orchestrator (LangGraph)", "kind": "Coordinator", "role": "Runs the stateful LangGraph incident workflow, fans out correlation in parallel, pauses for human approval, and verifies recovery.", "watches": ["All services"]},
    {"id": "frontend-agent", "name": "Frontend Agent", "kind": "Domain agent", "role": "Watches Web Frontend (:8001): HTTP 4xx/5xx, asset availability, end-to-end latency, bundle releases.", "watches": ["web-frontend"]},
    {"id": "backend-agent", "name": "Backend Agent", "kind": "Domain agent", "role": "Watches Backend API (:8002): FastAPI p95, error rate, DB pool wait, OpenAPI route changes.", "watches": ["backend-api"]},
    {"id": "ml-agent", "name": "MLOps Agent", "kind": "Domain agent", "role": "Watches MLOps Inference (:8003): parallel video tracking DAG, confidence, PSI/embedding drift, ID switches, GPU VRAM.", "watches": ["mlops-inference"]},
    {"id": "incident-correlation", "name": "Incident Correlation", "kind": "Capability agent", "role": "Groups connected alerts, walks the Service & Model DAG upstream-first, and matches SQLite history + human feedback.", "watches": []},
    {"id": "change-correlation", "name": "Change Correlation", "kind": "Capability agent", "role": "Scores recent deploys, model alias switches, and Git commits with a 0.45 no-blame threshold.", "watches": []},
    {"id": "runbook-intelligence", "name": "Runbook Intelligence", "kind": "Capability agent", "role": "Drafts new runbooks and README updates from verified incident recoveries and Git commits.", "watches": []},
]

CHANGE_WEIGHTS = {"time": 0.35, "topology": 0.25, "effect": 0.20, "risk": 0.10, "history": 0.10}
NO_CHANGE_THRESHOLD = 0.45
DETECT_WINDOW = 20
DETECT_Z_THRESHOLD = 4.5
DETECT_CONSECUTIVE = 3

_FE_URL = SERVICE_BY_ID["web-frontend"]["url"]
_BE_URL = SERVICE_BY_ID["backend-api"]["url"]
_ML_URL = SERVICE_BY_ID["mlops-inference"]["url"]

ALLOWLISTED_ACTIONS: dict[str, dict[str, Any]] = {
    "rollback_frontend": {"label": "Roll back Web Frontend (:8001) to previous healthy bundle", "service": "web-frontend", "method": "POST", "path": "/admin/rollback", "payload": {}, "command": f"POST {_FE_URL}/admin/rollback"},
    "rollback_backend_api": {"label": "Roll back Backend API (:8002) and restore DB pool size", "service": "backend-api", "method": "POST", "path": "/admin/rollback", "payload": {}, "command": f"POST {_BE_URL}/admin/rollback"},
    "promote_model_2_2": {"label": "Promote drift-hardened candidate model 2.2 on MLOps Inference (:8003)", "service": "mlops-inference", "method": "POST", "path": "/admin/model", "payload": {"action": "promote", "version": "2.2"}, "command": f"POST {_ML_URL}/admin/model {{action: promote, version: 2.2}}"},
    "rollback_model_2_1": {"label": "Restore stable champion model 2.1 on MLOps Inference (:8003)", "service": "mlops-inference", "method": "POST", "path": "/admin/rollback?target_version=2.1", "payload": {}, "command": f"POST {_ML_URL}/admin/rollback?target_version=2.1"},
    "restore_mlops_pipeline": {"label": "Restore healthy MLOps pipeline limits & clear contention on :8003", "service": "mlops-inference", "method": "POST", "path": "/admin/rollback", "payload": {}, "command": f"POST {_ML_URL}/admin/rollback"},
}

# Plain-language consequences shown next to Approve / Reject in the chat and incident views.
_ACTION_EFFECTS: dict[str, dict[str, Any]] = {
    "rollback_frontend": {"effects": [
        "Web Frontend (:8001) switches back to the previous healthy bundle.",
        "Users may see a brief reload while the bundle swaps.",
        "Missing-asset 404s should clear; recovery is checked over 3 healthy scrapes.",
        "The rollback is logged as a change and the incident moves to Verifying.",
    ]},
    "rollback_backend_api": {"effects": [
        "Backend API (:8002) returns to the previous release and restores the DB pool size.",
        "In-flight requests may fail for a few seconds during the switch.",
        "Error rate and p95 latency should fall back under their SLOs; recovery is checked over 3 healthy scrapes.",
        "The rollback is logged as a change and the incident moves to Verifying.",
    ]},
    "promote_model_2_2": {"effects": [
        "MLOps Inference (:8003) serves the drift-hardened model 2.2 instead of the current champion.",
        "Predictions change immediately; confidence and drift metrics are re-checked over 3 scrapes.",
        "Model 2.1 stays registered, so you can restore it later.",
    ]},
    "rollback_model_2_1": {"effects": [
        "MLOps Inference (:8003) restores the stable champion model 2.1.",
        "Detections come from the previous model; confidence should recover.",
        "The candidate model stays registered for later review.",
    ]},
    "restore_mlops_pipeline": {"effects": [
        "MLOps Inference (:8003) resets pipeline limits and clears GPU/branch contention.",
        "Running inference calls may be interrupted briefly.",
        "Latency and stage timings should recover; recovery is checked over 3 healthy scrapes.",
    ]},
}
for _aid, _extra in _ACTION_EFFECTS.items():
    if _aid in ALLOWLISTED_ACTIONS:
        ALLOWLISTED_ACTIONS[_aid].update(_extra)

DECLINE_EFFECTS: list[str] = [
    "Nothing is executed on any service.",
    "The incident is closed and removed from Needs attention.",
    "The underlying fault is not fixed; detection for this service is paused for 30 minutes.",
    "Your reason is saved in the audit trail and the feedback store, and included in the report.",
]
DECLINE_MUTE_MINUTES = 30

SIM_PRESETS: dict[str, dict[str, Any]] = {
    "bad_api_deploy": {"label": "Backend API: Deploy v1.5.0 (DB pool shrunk to 4)", "service": "backend-api", "kind": "deploy", "endpoint": "/admin/deploy", "payload": {"version": "1.5.0", "db_pool_size": 4, "fault": "db_pool_exhaustion"}, "change": {"type": "code", "title": "Deploy Backend API 1.5.0 (max_pool=4)", "author": "k.okafor", "risk": "high"}},
    "camera_drift": {"label": "MLOps Inference: Line-3 camera input & embedding drift (No deploy)", "service": "mlops-inference", "kind": "external", "endpoint": "/admin/model", "payload": {"fault": "camera_drift"}, "change": None},
    "bad_model_promote": {"label": "MLOps Inference: Promote model 2.0 (RGB/BGR swap, gate bypassed)", "service": "mlops-inference", "kind": "model", "endpoint": "/admin/model", "payload": {"action": "promote", "version": "2.0"}, "change": {"type": "model", "title": "Promote champion 2.1 -> 2.0 (--skip-gate)", "author": "s.iyer", "risk": "high"}},
    "reid_branch_slow": {"label": "MLOps Inference: Parallel Re-ID branch slowdown (No deploy)", "service": "mlops-inference", "kind": "external", "endpoint": "/admin/model", "payload": {"fault": "reid_branch_slow"}, "change": None},
    "gpu_contention": {"label": "MLOps Inference: Parallel GPU contention after pipeline update", "service": "mlops-inference", "kind": "infra", "endpoint": "/admin/model", "payload": {"fault": "gpu_contention"}, "change": {"type": "infra", "title": "Add parallel auxiliary stage on shared GPU", "author": "r.nakamura", "risk": "high"}},
    "oom_memory_cut": {"label": "MLOps Inference: Memory limit cut to 1.0 GiB (OOMKilled)", "service": "mlops-inference", "kind": "infra", "endpoint": "/admin/model", "payload": {"fault": "oom_memory_cut", "mem_limit_gib": 1.0}, "change": {"type": "infra", "title": "Lower inference memory limit 2.0 -> 1.0 GiB", "author": "r.nakamura", "risk": "high"}},
    "bad_frontend_bundle": {"label": "Web Frontend: Deploy v2.5.0 (missing CDN asset 404)", "service": "web-frontend", "kind": "deploy", "endpoint": "/admin/deploy", "payload": {"version": "2.5.0", "fault": "bad_bundle_404"}, "change": {"type": "config", "title": "Deploy Web Frontend 2.5.0 with mismatched asset_prefix", "author": "l.martin", "risk": "medium"}},
    "clear_all": {"label": "Reset all services to healthy baseline", "service": "all", "kind": "reset", "endpoint": "/admin/rollback", "payload": {}, "change": None},
}
