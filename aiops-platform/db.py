"""Primary operational SQLite store (tables + FTS5 + daily summaries + audit trail).

Handles deterministic Tier 1 (exact ID), Tier 2 (date/service window), and Tier 3
(SQLite FTS5 keyword) context queries, plus reading per-service daily JSONL logs.
"""

from __future__ import annotations

import json
import math
import random
import re
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import config

UTC = timezone.utc


def iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(ts: str) -> datetime:
    return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(UTC)


class Store:
    def __init__(self, db_path: Path = config.DB_PATH) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        self._log_summary_cache: dict[tuple[str, str], tuple[int, int, dict[str, Any]]] = {}
        self._conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._init_schema()
        self._seed_if_empty()

    def _init_schema(self) -> None:
        with self._lock:
            c = self._conn
            c.executescript(
                """
                CREATE TABLE IF NOT EXISTS metrics_points (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts TEXT NOT NULL,
                    service_id TEXT NOT NULL,
                    up INTEGER NOT NULL DEFAULT 1,
                    version TEXT NOT NULL DEFAULT '',
                    rps REAL NOT NULL DEFAULT 0,
                    err_pct REAL NOT NULL DEFAULT 0,
                    p50_ms REAL NOT NULL DEFAULT 0,
                    p95_ms REAL NOT NULL DEFAULT 0,
                    p99_ms REAL NOT NULL DEFAULT 0,
                    cpu_pct REAL NOT NULL DEFAULT 0,
                    mem_pct REAL NOT NULL DEFAULT 0,
                    mean_conf REAL,
                    input_psi REAL,
                    emb_drift REAL,
                    id_switches REAL,
                    stages_json TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_mp_svc_ts ON metrics_points(service_id, ts);
                CREATE INDEX IF NOT EXISTS idx_mp_ts ON metrics_points(ts);

                CREATE TABLE IF NOT EXISTS incidents (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    status TEXT NOT NULL,
                    origin TEXT NOT NULL,
                    services_json TEXT NOT NULL,
                    started TEXT NOT NULL,
                    detected TEXT,
                    resolved TEXT,
                    mttd_min REAL,
                    mttr_min REAL,
                    handled_by TEXT NOT NULL DEFAULT 'LangGraph Agents',
                    cause_type TEXT NOT NULL DEFAULT '',
                    cause TEXT NOT NULL DEFAULT '',
                    fix TEXT NOT NULL DEFAULT '',
                    proposed_action TEXT,
                    alerts INTEGER NOT NULL DEFAULT 1,
                    blamed_change TEXT,
                    timeline_json TEXT NOT NULL DEFAULT '[]',
                    evidence_json TEXT NOT NULL DEFAULT '[]',
                    suspects_json TEXT NOT NULL DEFAULT '[]',
                    answers_json TEXT NOT NULL DEFAULT '{}',
                    audit_json TEXT NOT NULL DEFAULT '[]',
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS changes (
                    id TEXT PRIMARY KEY,
                    ts TEXT NOT NULL,
                    service_id TEXT NOT NULL,
                    type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    author TEXT NOT NULL,
                    commit_sha TEXT,
                    outcome TEXT NOT NULL DEFAULT 'Watching',
                    risk TEXT NOT NULL DEFAULT 'medium',
                    files_json TEXT NOT NULL DEFAULT '[]',
                    detail TEXT NOT NULL DEFAULT '',
                    doc_notice TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS deployments (
                    id TEXT PRIMARY KEY,
                    change_id TEXT,
                    ts TEXT NOT NULL,
                    service_id TEXT NOT NULL,
                    from_ver TEXT NOT NULL,
                    to_ver TEXT NOT NULL,
                    verdict TEXT NOT NULL DEFAULT 'Watching',
                    action TEXT NOT NULL DEFAULT 'Canary watch',
                    summary TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS runbooks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    status TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    service_id TEXT NOT NULL,
                    sources_json TEXT NOT NULL DEFAULT '[]',
                    created TEXT NOT NULL,
                    updated TEXT NOT NULL,
                    created_by TEXT NOT NULL,
                    approved_by TEXT,
                    uses INTEGER NOT NULL DEFAULT 0,
                    trigger_cond TEXT NOT NULL,
                    steps_json TEXT NOT NULL DEFAULT '[]',
                    diff_json TEXT NOT NULL DEFAULT '[]'
                );

                CREATE TABLE IF NOT EXISTS wrong_cause_feedback (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    incident_id TEXT NOT NULL,
                    ts TEXT NOT NULL,
                    predicted_cause TEXT NOT NULL,
                    actual_cause TEXT NOT NULL,
                    actual_fix TEXT NOT NULL,
                    reviewer TEXT NOT NULL DEFAULT 'oncall',
                    notes TEXT NOT NULL DEFAULT ''
                );

                CREATE TABLE IF NOT EXISTS daily_summaries (
                    day TEXT PRIMARY KEY,
                    incidents_opened INTEGER NOT NULL DEFAULT 0,
                    incidents_resolved INTEGER NOT NULL DEFAULT 0,
                    changes_count INTEGER NOT NULL DEFAULT 0,
                    deploys_count INTEGER NOT NULL DEFAULT 0,
                    peak_rps REAL NOT NULL DEFAULT 0,
                    peak_err REAL NOT NULL DEFAULT 0,
                    peak_p95 REAL NOT NULL DEFAULT 0,
                    summary_text TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chat_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    thread_id TEXT NOT NULL,
                    ts TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    meta_json TEXT NOT NULL DEFAULT '{}'
                );

                CREATE VIRTUAL TABLE IF NOT EXISTS fts_docs USING fts5(
                    record_id,
                    kind,
                    service_id,
                    day,
                    title,
                    body
                );
                """
            )
            c.commit()

    def _fts_upsert(self, record_id: str, kind: str, service_id: str, day: str, title: str, body: str) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM fts_docs WHERE record_id = ?", (record_id,))
            self._conn.execute(
                "INSERT INTO fts_docs(record_id, kind, service_id, day, title, body) VALUES(?,?,?,?,?,?)",
                (record_id, kind, service_id, day, title, body),
            )
            self._conn.commit()

    def _seed_if_empty(self) -> None:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS n FROM incidents").fetchone()
            if row and row["n"] > 0:
                return

        now = datetime.now(UTC)
        rng = random.Random(42)

        for k in range(36, 0, -1):
            ts = (now - timedelta(seconds=k * 15)).strftime("%Y-%m-%dT%H:%M:%SZ")
            wave = 0.92 + 0.08 * math.sin(k / 5.0)
            self.insert_metric_point({"ts": ts, "service": "web-frontend", "up": 1, "version": "2.4.0", "rps": round(1.8 * wave + rng.uniform(-0.1, 0.1), 2), "err_pct": 0.0, "p50_ms": round(72 + rng.uniform(-6, 6), 1), "p95_ms": round(115 + rng.uniform(-10, 12), 1), "p99_ms": round(140 + rng.uniform(-10, 14), 1), "cpu_pct": round(17 + rng.uniform(-2, 2), 1), "mem_pct": round(34 + rng.uniform(-1, 1), 1)})
            self.insert_metric_point({"ts": ts, "service": "backend-api", "up": 1, "version": "1.4.2", "rps": round(1.8 * wave + rng.uniform(-0.1, 0.1), 2), "err_pct": 0.0, "p50_ms": round(58 + rng.uniform(-5, 5), 1), "p95_ms": round(94 + rng.uniform(-8, 10), 1), "p99_ms": round(118 + rng.uniform(-8, 12), 1), "cpu_pct": round(25 + rng.uniform(-2, 2), 1), "mem_pct": round(46 + rng.uniform(-1, 1), 1)})
            self.insert_metric_point({"ts": ts, "service": "mlops-inference", "up": 1, "version": "2.1", "rps": round(1.8 * wave + rng.uniform(-0.1, 0.1), 2), "err_pct": 0.0, "p50_ms": round(44 + rng.uniform(-4, 4), 1), "p95_ms": round(64 + rng.uniform(-5, 6), 1), "p99_ms": round(78 + rng.uniform(-5, 7), 1), "cpu_pct": round(45 + rng.uniform(-3, 3), 1), "mem_pct": round(56 + rng.uniform(-1, 1), 1), "mean_confidence": round(0.931 + rng.uniform(-0.008, 0.008), 3), "input_psi": round(0.082 + rng.uniform(-0.01, 0.01), 3), "embedding_drift": round(0.091 + rng.uniform(-0.01, 0.01), 3), "id_switches_per_min": round(0.45 + rng.uniform(-0.1, 0.1), 2), "stages": {"yolo-detector": {"p95_ms": 31.2, "status": "Healthy"}, "bytetrack-tracker": {"p95_ms": 11.8, "status": "Healthy"}, "reid-embedder": {"p95_ms": 36.4, "status": "Healthy"}, "track-fusion": {"p95_ms": 6.5, "status": "Healthy"}}})

        t_2d = (now - timedelta(days=2, hours=3)).strftime("%Y-%m-%dT%H:%M:%SZ")
        t_2d_res = (now - timedelta(days=2, hours=2, minutes=44)).strftime("%Y-%m-%dT%H:%M:%SZ")
        t_1d = (now - timedelta(days=1, hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        t_1d_res = (now - timedelta(days=1, hours=4, minutes=46)).strftime("%Y-%m-%dT%H:%M:%SZ")
        t_6h = (now - timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%SZ")

        self.save_change({"id": "CHG-1001", "ts": (now - timedelta(days=2, hours=3, minutes=6)).strftime("%Y-%m-%dT%H:%M:%SZ"), "service_id": "backend-api", "type": "code", "title": "Deploy Backend API 1.4.1 -> 1.4.2 (pool size fix)", "author": "k.okafor", "commit_sha": "7a4e1c2", "outcome": "Promoted", "risk": "low", "files": ["apps/backend-api/app.py"], "detail": "Restored DB connection pool to 20 after previous canary regression.", "doc_notice": ""})
        self.save_deployment({"id": "DEP-1001", "change_id": "CHG-1001", "ts": (now - timedelta(days=2, hours=3, minutes=6)).strftime("%Y-%m-%dT%H:%M:%SZ"), "service_id": "backend-api", "from_ver": "1.4.1", "to_ver": "1.4.2", "verdict": "Promoted", "action": "Promoted after watch", "summary": "Canary p95 stayed at 94 ms with 0% errors."})
        self.save_change({"id": "CHG-1002", "ts": (now - timedelta(days=1, hours=5, minutes=4)).strftime("%Y-%m-%dT%H:%M:%SZ"), "service_id": "mlops-inference", "type": "model", "title": "Register drift-hardened candidate model 2.2 (golden gate passed)", "author": "s.iyer", "commit_sha": "9f2b81a", "outcome": "Ready", "risk": "low", "files": ["apps/mlops-inference/app.py", "README.md"], "detail": "Retrained YOLOv8n detector with 4,800 Line-3 camera glare samples; F1 = 0.958.", "doc_notice": ""})
        self.save_deployment({"id": "DEP-1002", "change_id": "CHG-1002", "ts": t_6h, "service_id": "web-frontend", "from_ver": "2.3.1", "to_ver": "2.4.0", "verdict": "Promoted", "action": "Promoted after watch", "summary": "Node.js SPA bundle 2.4.0 verified with 0% 4xx/5xx."})

        self.save_incident({"id": "INC-1001", "title": "Backend API DB pool exhaustion after canary deploy", "severity": "SEV2", "status": "Resolved", "origin": "backend-api", "services": ["backend-api", "web-frontend"], "started": t_2d, "detected": (parse_iso(t_2d) + timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "resolved": t_2d_res, "mttd_min": 2.0, "mttr_min": 16.0, "handled_by": "LangGraph Agents", "cause_type": "Code change", "cause": "Canary release lowered DB connection pool below peak concurrency; requests queued and returned 503.", "fix": "Rolled back Backend API (:8002) and restored DB pool to 20.", "proposed_action": "rollback_backend_api", "alerts": 6, "blamed_change": "CHG-1001", "timeline": [{"t": t_2d, "kind": "start", "text": "Backend API p95 spiked from 94 ms to 540 ms; 503 errors rose to 22%."}, {"t": (parse_iso(t_2d) + timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "detect", "text": "LangGraph Detector grouped 6 alerts across Backend API and Web Frontend."}, {"t": (parse_iso(t_2d) + timedelta(minutes=3)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "agent", "text": "Incident Correlation traced origin to Backend API; Change Correlation scored CHG-1001 at 0.89."}, {"t": (parse_iso(t_2d) + timedelta(minutes=7)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "approve", "text": "k.okafor approved rollback_backend_api."}, {"t": (parse_iso(t_2d) + timedelta(minutes=8)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "action", "text": "POST :8002/admin/rollback restored healthy pool size (20)."}, {"t": t_2d_res, "kind": "resolve", "text": "Verified p95 < 120 ms and 0% errors; incident closed."}], "evidence": [{"id": "EV-1", "service": "backend-api", "signal": "p95 latency", "from": "94 ms", "to": "540 ms"}, {"id": "EV-2", "service": "backend-api", "signal": "Error rate (503)", "from": "0.0%", "to": "22.4%"}], "suspects": [{"change_id": "CHG-1001", "title": "Deploy Backend API pool config", "score": 0.89, "verdict": "Primary suspect", "factors": {"time": 0.34, "topology": 0.25, "effect": 0.18, "risk": 0.06, "history": 0.06}}], "answers": {"incident_correlation": "Origin is Backend API (:8002); Web Frontend errors followed 30s later due to upstream 503 responses.", "change_correlation": "CHG-1001 scored 0.89 (above 0.45 threshold) matching deploy time, origin service, and pool timeout signature."}, "audit": [{"t": (parse_iso(t_2d) + timedelta(minutes=7)).strftime("%Y-%m-%dT%H:%M:%SZ"), "actor": "k.okafor", "action": "Approved rollback_backend_api", "verified": True}]})
        self.save_incident({"id": "INC-1002", "title": "MLOps Inference parallel Re-ID branch latency spike", "severity": "SEV3", "status": "Resolved", "origin": "mlops-inference", "services": ["mlops-inference", "backend-api"], "started": t_1d, "detected": (parse_iso(t_1d) + timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "resolved": t_1d_res, "mttd_min": 2.0, "mttr_min": 14.0, "handled_by": "LangGraph Agents", "cause_type": "Parallel branch bottleneck", "cause": "Parallel Branch B (reid-embedder) slowed to 210 ms while Branch A (YOLO + ByteTrack) remained healthy at 42 ms.", "fix": "Restored healthy MLOps pipeline concurrency on :8003.", "proposed_action": "restore_mlops_pipeline", "alerts": 4, "blamed_change": None, "timeline": [{"t": t_1d, "kind": "start", "text": "End-to-end inference p95 rose from 64 ms to 228 ms."}, {"t": (parse_iso(t_1d) + timedelta(minutes=2)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "detect", "text": "MLOps Agent isolated parallel Branch B (reid-embedder = 210 ms vs Branch A = 42 ms)."}, {"t": (parse_iso(t_1d) + timedelta(minutes=3)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "agent", "text": "Change Correlation max score 0.18 < 0.45 threshold — no deploy blamed."}, {"t": (parse_iso(t_1d) + timedelta(minutes=8)).strftime("%Y-%m-%dT%H:%M:%SZ"), "kind": "approve", "text": "s.iyer approved restore_mlops_pipeline."}, {"t": t_1d_res, "kind": "resolve", "text": "Re-ID stage returned to 36 ms; incident closed."}], "evidence": [{"id": "EV-1", "service": "mlops-inference", "signal": "reid-embedder p95", "from": "36 ms", "to": "210 ms"}, {"id": "EV-2", "service": "mlops-inference", "signal": "yolo-detector p95", "from": "31 ms", "to": "33 ms (healthy)"}], "suspects": [], "answers": {"incident_correlation": "Model DAG critical-path check isolated Branch B (reid-embedder); Branch A (YOLO -> ByteTrack) was unaffected.", "change_correlation": "No recent change scored >= 0.45. No deploy or commit is blamed."}, "audit": [{"t": (parse_iso(t_1d) + timedelta(minutes=8)).strftime("%Y-%m-%dT%H:%M:%SZ"), "actor": "s.iyer", "action": "Approved restore_mlops_pipeline", "verified": True}]})

        for rb in (
            {"id": "RB-001", "title": "Backend API (:8002): DB pool exhaustion after deploy", "status": "Approved", "version": 2, "service_id": "backend-api", "sources": ["INC-1001"], "created": t_2d_res, "updated": t_2d_res, "created_by": "Runbook Intelligence", "approved_by": "k.okafor", "uses": 1, "trigger_cond": "Backend API p95 > 300 ms and db_pool_wait_ms > 150 ms after a release", "steps": [{"title": "Confirm origin on Backend API (:8002)", "detail": "Verify pool timeout errors in logs/backend-api and healthy MLOps latency.", "command": "GET http://127.0.0.1:8002/metrics"}, {"title": "Roll back release", "detail": "Execute allowlisted rollback to restore pool size >= 20.", "command": "POST http://127.0.0.1:8002/admin/rollback"}, {"title": "Verify recovery", "detail": "Confirm p95 < 150 ms and 0% 503s for 3 consecutive scrapes.", "command": "GET http://127.0.0.1:8002/health"}], "diff": [{"op": "add", "text": "Added db_pool_wait_ms verification threshold from INC-1001"}]},
            {"id": "RB-002", "title": "MLOps Inference (:8003): Parallel Re-ID branch slowdown", "status": "Approved", "version": 1, "service_id": "mlops-inference", "sources": ["INC-1002"], "created": t_1d_res, "updated": t_1d_res, "created_by": "Runbook Intelligence", "approved_by": "s.iyer", "uses": 1, "trigger_cond": "reid-embedder p95 > 100 ms while yolo-detector p95 < 60 ms", "steps": [{"title": "Compare parallel DAG branches", "detail": "Check /pipeline to confirm Branch A (YOLO + ByteTrack) is healthy while Branch B (Re-ID) stalls.", "command": "GET http://127.0.0.1:8003/pipeline"}, {"title": "Confirm no-blame threshold", "detail": "Ensure no recent model deploy scored >= 0.45 before reverting weights.", "command": None}, {"title": "Restore pipeline concurrency", "detail": "Clear Re-ID bottleneck via allowlisted endpoint.", "command": "POST http://127.0.0.1:8003/admin/rollback"}], "diff": []},
            {"id": "RB-003", "title": "MLOps Inference (:8003): Camera input & embedding drift", "status": "Approved", "version": 1, "service_id": "mlops-inference", "sources": ["CHG-1002"], "created": t_6h, "updated": t_6h, "created_by": "Runbook Intelligence", "approved_by": "Auto-verified (golden gate)", "uses": 1, "trigger_cond": "Input PSI >= 0.20 or embedding cosine drift >= 0.20 with ID switches >= 3/min", "steps": [{"title": "Check upstream Detector vs Tracker", "detail": "Verify Detector input PSI breached first before blaming ByteTrack.", "command": "GET http://127.0.0.1:8003/metrics"}, {"title": "Promote drift-hardened candidate 2.2", "detail": "Move champion alias to 2.2 trained on Line-3 glare samples.", "command": "POST http://127.0.0.1:8003/admin/model {\"action\":\"promote\",\"version\":\"2.2\"}"}, {"title": "Verify PSI & confidence recovery", "detail": "Confirm PSI < 0.15 and mean confidence >= 0.90.", "command": "GET http://127.0.0.1:8003/pipeline"}], "diff": [{"op": "add", "text": "Auto-approved after candidate 2.2 passed golden release gate (CHG-1002)"}]},
            {"id": "RB-004", "title": "Web Frontend (:8001): Missing bundle assets after deploy", "status": "Approved", "version": 1, "service_id": "web-frontend", "sources": ["DEP-1002"], "created": t_6h, "updated": t_6h, "created_by": "l.martin", "approved_by": "l.martin", "uses": 0, "trigger_cond": "Web Frontend 4xx > 5% with asset_bundle_missing logs after a release", "steps": [{"title": "Inspect frontend logs", "detail": "Confirm 404 asset_prefix mismatch in logs/web-frontend.", "command": "GET http://127.0.0.1:8001/logs?limit=20"}, {"title": "Roll back bundle", "detail": "Restore previous healthy SPA release.", "command": "POST http://127.0.0.1:8001/admin/rollback"}], "diff": []},
        ):
            self.save_runbook(rb)

        for d_off in (2, 1, 0):
            self.rebuild_daily_summary((now - timedelta(days=d_off)).strftime("%Y-%m-%d"))

    def insert_metric_point(self, m: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT INTO metrics_points(ts, service_id, up, version, rps, err_pct, p50_ms, p95_ms, p99_ms, cpu_pct, mem_pct, mean_conf, input_psi, emb_drift, id_switches, stages_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (m["ts"], m["service"], int(m.get("up", 1)), str(m.get("version", "")), float(m.get("rps", 0)), float(m.get("err_pct", 0)), float(m.get("p50_ms", 0)), float(m.get("p95_ms", 0)), float(m.get("p99_ms", 0)), float(m.get("cpu_pct", 0)), float(m.get("mem_pct", 0)), m.get("mean_confidence"), m.get("input_psi"), m.get("embedding_drift"), m.get("id_switches_per_min"), json.dumps(m.get("stages")) if m.get("stages") is not None else None),
            )
            self._conn.commit()

    def next_id(self, prefix: str, table: str) -> str:
        with self._lock:
            rows = self._conn.execute(f"SELECT id FROM {table}").fetchall()
        nums = [int(m.group(1)) for r in rows if (m := re.search(r"(\d+)$", r["id"]))]
        nxt = max(nums, default=1000 if prefix != "RB" else 0) + 1
        pad = 3 if prefix == "RB" else 4
        return f"{prefix}-{nxt:0{pad}d}"

    def save_incident(self, inc: dict[str, Any]) -> dict[str, Any]:
        inc.setdefault("updated_at", iso_now())
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO incidents(id, title, severity, status, origin, services_json, started, detected, resolved, mttd_min, mttr_min, handled_by, cause_type, cause, fix, proposed_action, alerts, blamed_change, timeline_json, evidence_json, suspects_json, answers_json, audit_json, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (inc["id"], inc["title"], inc["severity"], inc["status"], inc["origin"], json.dumps(inc.get("services", [inc["origin"]])), inc["started"], inc.get("detected"), inc.get("resolved"), inc.get("mttd_min"), inc.get("mttr_min"), inc.get("handled_by", "LangGraph Agents"), inc.get("cause_type", ""), inc.get("cause", ""), inc.get("fix", ""), inc.get("proposed_action"), int(inc.get("alerts", 1)), inc.get("blamed_change"), json.dumps(inc.get("timeline", [])), json.dumps(inc.get("evidence", [])), json.dumps(inc.get("suspects", [])), json.dumps(inc.get("answers", {})), json.dumps(inc.get("audit", [])), inc["updated_at"]),
            )
            self._conn.commit()
        self._fts_upsert(inc["id"], "incident", inc["origin"], inc["started"][:10], inc["title"], f"{inc.get('cause_type','')} {inc.get('cause','')} {inc.get('fix','')} {json.dumps(inc.get('answers', {}))}")
        return inc

    def save_change(self, chg: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO changes(id, ts, service_id, type, title, author, commit_sha, outcome, risk, files_json, detail, doc_notice) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (chg["id"], chg["ts"], chg["service_id"], chg["type"], chg["title"], chg.get("author", "engineer"), chg.get("commit_sha"), chg.get("outcome", "Watching"), chg.get("risk", "medium"), json.dumps(chg.get("files", [])), chg.get("detail", ""), chg.get("doc_notice", "")),
            )
            self._conn.commit()
        self._fts_upsert(chg["id"], "change", chg["service_id"], chg["ts"][:10], chg["title"], f"{chg.get('type','')} {chg.get('author','')} {chg.get('detail','')} {chg.get('doc_notice','')} {' '.join(chg.get('files', []))}")
        return chg

    def save_deployment(self, dep: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO deployments(id, change_id, ts, service_id, from_ver, to_ver, verdict, action, summary) VALUES(?,?,?,?,?,?,?,?,?)",
                (dep["id"], dep.get("change_id"), dep["ts"], dep["service_id"], dep["from_ver"], dep["to_ver"], dep.get("verdict", "Watching"), dep.get("action", "Canary watch"), dep.get("summary", "")),
            )
            self._conn.commit()
        self._fts_upsert(dep["id"], "deployment", dep["service_id"], dep["ts"][:10], f"{dep['service_id']} {dep['from_ver']} -> {dep['to_ver']}", f"{dep.get('verdict','')} {dep.get('action','')} {dep.get('summary','')}")
        return dep

    def save_runbook(self, rb: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO runbooks(id, title, status, version, service_id, sources_json, created, updated, created_by, approved_by, uses, trigger_cond, steps_json, diff_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rb["id"], rb["title"], rb["status"], int(rb.get("version", 1)), rb.get("service_id", "mlops-inference"), json.dumps(rb.get("sources", [])), rb["created"], rb["updated"], rb.get("created_by", "Runbook Intelligence"), rb.get("approved_by"), int(rb.get("uses", 0)), rb.get("trigger_cond", ""), json.dumps(rb.get("steps", [])), json.dumps(rb.get("diff", []))),
            )
            self._conn.commit()
        self._fts_upsert(rb["id"], "runbook", rb.get("service_id", ""), rb["updated"][:10], rb["title"], f"{rb.get('trigger_cond','')} {json.dumps(rb.get('steps', []))}")
        return rb

    def save_feedback(self, incident_id: str, predicted_cause: str, actual_cause: str, actual_fix: str, reviewer: str = "engineer", notes: str = "") -> None:
        ts = iso_now()
        with self._lock:
            self._conn.execute(
                "INSERT INTO wrong_cause_feedback(incident_id, ts, predicted_cause, actual_cause, actual_fix, reviewer, notes) VALUES(?,?,?,?,?,?,?)",
                (incident_id, ts, predicted_cause, actual_cause, actual_fix, reviewer, notes),
            )
            self._conn.commit()
        self._fts_upsert(f"FB-{incident_id}", "feedback", "", ts[:10], f"Correction for {incident_id}", f"predicted: {predicted_cause}; actual: {actual_cause}; fix: {actual_fix}; {notes}")

    def save_chat_message(self, thread_id: str, role: str, content: str, meta: dict[str, Any] | None = None) -> None:
        with self._lock:
            self._conn.execute("INSERT INTO chat_messages(thread_id, ts, role, content, meta_json) VALUES(?,?,?,?,?)", (thread_id, iso_now(), role, content, json.dumps(meta or {})))
            self._conn.commit()

    def get_chat_messages(self, thread_id: str, limit: int = 24) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT ts, role, content, meta_json FROM chat_messages WHERE thread_id = ? ORDER BY id DESC LIMIT ?", (thread_id, limit)).fetchall()
        return [{"ts": r["ts"], "role": r["role"], "content": r["content"], "meta": json.loads(r["meta_json"])} for r in reversed(rows)]

    def _row_incident(self, r: sqlite3.Row) -> dict[str, Any]:
        return {"id": r["id"], "title": r["title"], "severity": r["severity"], "status": r["status"], "origin": r["origin"], "services": json.loads(r["services_json"]), "started": r["started"], "detected": r["detected"], "resolved": r["resolved"], "mttd_min": r["mttd_min"], "mttr_min": r["mttr_min"], "handled_by": r["handled_by"], "cause_type": r["cause_type"], "cause": r["cause"], "fix": r["fix"], "proposed_action": r["proposed_action"], "alerts": r["alerts"], "blamed_change": r["blamed_change"], "timeline": json.loads(r["timeline_json"]), "evidence": json.loads(r["evidence_json"]), "suspects": json.loads(r["suspects_json"]), "answers": json.loads(r["answers_json"]), "audit": json.loads(r["audit_json"]), "updated_at": r["updated_at"]}

    def list_incidents(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM incidents ORDER BY started DESC LIMIT ?", (limit,)).fetchall()
        return [self._row_incident(r) for r in rows]

    def get_incident(self, inc_id: str) -> dict[str, Any] | None:
        with self._lock:
            r = self._conn.execute("SELECT * FROM incidents WHERE id = ?", (inc_id,)).fetchone()
        return self._row_incident(r) if r else None

    def list_changes(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM changes ORDER BY ts DESC LIMIT ?", (limit,)).fetchall()
        return [{"id": r["id"], "time": r["ts"], "ts": r["ts"], "service": r["service_id"], "service_id": r["service_id"], "type": r["type"], "title": r["title"], "author": r["author"], "commit_sha": r["commit_sha"], "outcome": r["outcome"], "risk": r["risk"], "files": json.loads(r["files_json"]), "detail": r["detail"], "doc_notice": r["doc_notice"]} for r in rows]

    def list_deployments(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM deployments ORDER BY ts DESC LIMIT ?", (limit,)).fetchall()
        return [{"id": r["id"], "change_id": r["change_id"], "started": r["ts"], "ts": r["ts"], "service": r["service_id"], "service_id": r["service_id"], "from": r["from_ver"], "to": r["to_ver"], "verdict": r["verdict"], "action": r["action"], "summary": r["summary"]} for r in rows]

    def list_runbooks(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM runbooks ORDER BY updated DESC").fetchall()
        return [{"id": r["id"], "title": r["title"], "status": r["status"], "version": r["version"], "service_id": r["service_id"], "sources": json.loads(r["sources_json"]), "created": r["created"], "updated": r["updated"], "created_by": r["created_by"], "approved_by": r["approved_by"], "uses": r["uses"], "trigger": r["trigger_cond"], "trigger_cond": r["trigger_cond"], "steps": json.loads(r["steps_json"]), "diff": json.loads(r["diff_json"])} for r in rows]

    def get_runbook(self, rb_id: str) -> dict[str, Any] | None:
        return next((r for r in self.list_runbooks() if r["id"] == rb_id), None)

    def list_feedback(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM wrong_cause_feedback ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]

    def get_recent_metrics(self, service_id: str, limit: int = 90) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM metrics_points WHERE service_id = ? ORDER BY ts DESC LIMIT ?", (service_id, limit)).fetchall()
        return [{"ts": r["ts"], "service": r["service_id"], "up": r["up"], "version": r["version"], "rps": r["rps"], "err": r["err_pct"], "p50": r["p50_ms"], "p95": r["p95_ms"], "p99": r["p99_ms"], "cpu": r["cpu_pct"], "mem": r["mem_pct"], "mean_conf": r["mean_conf"], "input_psi": r["input_psi"], "emb_drift": r["emb_drift"], "id_switches": r["id_switches"], "stages": json.loads(r["stages_json"]) if r["stages_json"] else None} for r in reversed(rows)]

    def get_metrics_for_day(self, day: str, service_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if service_id:
                rows = self._conn.execute("SELECT * FROM metrics_points WHERE service_id = ? AND ts LIKE ? ORDER BY ts ASC", (service_id, f"{day}%")).fetchall()
            else:
                rows = self._conn.execute("SELECT * FROM metrics_points WHERE ts LIKE ? ORDER BY ts ASC", (f"{day}%",)).fetchall()
        return [dict(r) for r in rows]

    def get_record_by_id(self, record_id: str) -> dict[str, Any] | None:
        rid = record_id.strip().upper()
        if rid.startswith("INC-"):
            rec = self.get_incident(rid)
            return {"kind": "incident", "record": rec} if rec else None
        if rid.startswith("CHG-"):
            rec = next((c for c in self.list_changes(200) if c["id"] == rid), None)
            return {"kind": "change", "record": rec} if rec else None
        if rid.startswith("DEP-"):
            rec = next((d for d in self.list_deployments(200) if d["id"] == rid), None)
            return {"kind": "deployment", "record": rec} if rec else None
        if rid.startswith("RB-"):
            rec = self.get_runbook(rid)
            return {"kind": "runbook", "record": rec} if rec else None
        return None

    def resolve_date_range(self, expr: str) -> tuple[str, str]:
        now = datetime.now(UTC)
        q = (expr or "today").strip().lower()
        if q in ("today", "now"):
            d = now.strftime("%Y-%m-%d")
            return f"{d}T00:00:00Z", f"{d}T23:59:59Z"
        if q == "yesterday":
            d = (now - timedelta(days=1)).strftime("%Y-%m-%d")
            return f"{d}T00:00:00Z", f"{d}T23:59:59Z"
        m_days = re.search(r"last\s+(\d+)\s*(?:days?|d)\b", q)
        if m_days:
            days = max(1, min(30, int(m_days.group(1))))
            return (now - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ"), now.strftime("%Y-%m-%dT%H:%M:%SZ")
        m_hrs = re.search(r"last\s+(\d+)\s*(?:hours?|hrs?|h)\b", q)
        if m_hrs:
            hrs = max(1, min(168, int(m_hrs.group(1))))
            return (now - timedelta(hours=hrs)).strftime("%Y-%m-%dT%H:%M:%SZ"), now.strftime("%Y-%m-%dT%H:%M:%SZ")
        m_min = re.search(r"last\s+(\d+)\s*(?:minutes?|mins?|m)\b", q)
        if m_min:
            mins = max(1, min(1440, int(m_min.group(1))))
            return (now - timedelta(minutes=mins)).strftime("%Y-%m-%dT%H:%M:%SZ"), now.strftime("%Y-%m-%dT%H:%M:%SZ")
        if "week" in q or "7d" in q:
            return (now - timedelta(days=7)).strftime("%Y-%m-%dT00:00:00Z"), now.strftime("%Y-%m-%dT23:59:59Z")
        m_iso = re.search(r"(\d{4}-\d{2}-\d{2})", q)
        if m_iso:
            d = m_iso.group(1)
            return f"{d}T00:00:00Z", f"{d}T23:59:59Z"
        m_dmy = re.search(r"(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?", q)
        if m_dmy:
            dd, mm = int(m_dmy.group(1)), int(m_dmy.group(2))
            yy = int(m_dmy.group(3)) if m_dmy.group(3) else now.year
            if yy < 100:
                yy += 2000
            try:
                d = datetime(yy, mm, dd, tzinfo=UTC).strftime("%Y-%m-%d")
                return f"{d}T00:00:00Z", f"{d}T23:59:59Z"
            except ValueError:
                pass
        d = now.strftime("%Y-%m-%d")
        return f"{d}T00:00:00Z", f"{d}T23:59:59Z"

    def query_metrics_range(self, service_id: str, date_expr: str = "last 1h") -> dict[str, Any]:
        t0, t1 = self.resolve_date_range(date_expr)
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM metrics_points WHERE service_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC",
                (service_id, t0, t1),
            ).fetchall()
        pts = [
            {
                "ts": r["ts"], "rps": r["rps"], "err": r["err_pct"], "p95": r["p95_ms"],
                "cpu": r["cpu_pct"], "mem": r["mem_pct"], "mean_conf": r["mean_conf"],
                "input_psi": r["input_psi"], "emb_drift": r["emb_drift"],
                "stages": json.loads(r["stages_json"]) if r["stages_json"] else None,
            }
            for r in rows
        ]
        def _stat(key: str) -> dict[str, Any]:
            vals = [p[key] for p in pts if p.get(key) is not None]
            if not vals:
                return {"min": 0, "avg": 0, "max": 0, "latest": 0}
            return {"min": round(min(vals), 3), "avg": round(sum(vals) / len(vals), 3), "max": round(max(vals), 3), "latest": round(vals[-1], 3)}

        step = max(1, len(pts) // 16)
        samples = [{"ts": p["ts"][11:19], "cpu": p["cpu"], "mem": p["mem"], "p95": p["p95"], "err": p["err"], "rps": p["rps"]} for p in pts[::step]][-16:]
        return {
            "service_id": service_id,
            "range": [t0, t1],
            "points_count": len(pts),
            "stats": {k: _stat(k) for k in ("cpu", "mem", "p95", "err", "rps", "mean_conf", "input_psi", "emb_drift")},
            "samples": samples,
            "points": pts,
        }

    def query_by_date(self, date_expr: str, service_id: str | None = None) -> dict[str, Any]:
        t0, t1 = self.resolve_date_range(date_expr)
        sid = service_id.strip().lower() if service_id else None
        incs = [i for i in self.list_incidents(200) if t0 <= i["started"] <= t1 and (not sid or sid in i["services"])]
        chgs = [c for c in self.list_changes(200) if t0 <= c["ts"] <= t1 and (not sid or c["service_id"] == sid)]
        deps = [d for d in self.list_deployments(200) if t0 <= d["ts"] <= t1 and (not sid or d["service_id"] == sid)]
        return {"range": [t0, t1], "service_filter": sid, "daily_summary": self.get_daily_summary(t0[:10]), "incidents": incs, "changes": chgs, "deployments": deps}

    def search_fts(self, query: str, limit: int = 8) -> list[dict[str, Any]]:
        tokens = [t for t in re.findall(r"[A-Za-z0-9_-]{2,}", query) if len(t) >= 2]
        if not tokens:
            return []
        fts_q = " OR ".join(f'"{t}"' for t in tokens[:8])
        with self._lock:
            try:
                rows = self._conn.execute("SELECT record_id, kind, service_id, day, title, snippet(fts_docs, 5, '[', ']', '...', 18) AS snip FROM fts_docs WHERE fts_docs MATCH ? LIMIT ?", (fts_q, limit)).fetchall()
            except sqlite3.OperationalError:
                return []
        return [dict(r) for r in rows]

    def read_service_logs(self, service_id: str, level: str | None = None, day: str | None = None, limit: int = 40) -> list[dict[str, Any]]:
        svc = config.SERVICE_BY_ID.get(service_id)
        log_dir = Path(svc["log_dir"]) if svc else (config.LOGS_DIR / service_id)
        p = log_dir / f"{day or iso_now()[:10]}.jsonl"
        if not p.exists():
            return []
        entries: list[dict[str, Any]] = []
        for raw in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            if not raw.strip():
                continue
            try:
                obj = json.loads(raw)
            except json.JSONDecodeError:
                obj = {"ts": "", "level": "INFO", "event": raw}
            if level and level.upper() != "ALL" and str(obj.get("level", "")).upper() != level.upper():
                continue
            entries.append(obj)
        return entries[-limit:]

    def summarize_service_logs(self, service_id: str, day: str | None = None) -> dict[str, Any]:
        """Aggregate daily JSONL logs into lightweight chart buckets and event summaries (O(1) memory)."""
        svc = config.SERVICE_BY_ID.get(service_id)
        log_dir = Path(svc["log_dir"]) if svc else (config.LOGS_DIR / service_id)
        day_key = day or iso_now()[:10]
        p = log_dir / f"{day_key}.jsonl"
        rel_file = f"logs/{service_id}/{day_key}.jsonl"
        empty = {
            "service": service_id,
            "date": day_key,
            "file": rel_file,
            "total": 0,
            "info": 0,
            "warn": 0,
            "error": 0,
            "error_pct": 0.0,
            "warn_pct": 0.0,
            "first_ts": "",
            "last_ts": "",
            "buckets": [],
            "events": [],
            "statuses": [],
        }
        if not p.exists():
            return empty
        try:
            st = p.stat()
        except OSError:
            return empty

        cache_key = (service_id, day_key)
        cached = self._log_summary_cache.get(cache_key)
        if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2]

        total = info_n = warn_n = error_n = 0
        first_ts = last_ts = ""
        minute_buckets: dict[str, dict[str, Any]] = {}
        events_acc: dict[str, dict[str, Any]] = {}
        status_groups: dict[str, int] = {}

        def _fmt_detail(obj: dict[str, Any]) -> str:
            parts: list[str] = []
            if obj.get("status") is not None:
                parts.append(f"HTTP {obj['status']}")
            for key in ("detail", "upstream_error", "error", "fault"):
                if obj.get(key):
                    parts.append(str(obj[key]))
            if obj.get("previous_version") and obj.get("version"):
                parts.append(f"v{obj['previous_version']} -> v{obj['version']}")
            elif obj.get("champion") and obj.get("event") in ("model_switched", "model_promoted", "model_rollback"):
                parts.append(f"champion v{obj['champion']}")
            if obj.get("db_pool_size") is not None:
                parts.append(f"pool={obj['db_pool_size']}")
            if obj.get("pool_wait_ms") is not None:
                parts.append(f"pool_wait {round(float(obj['pool_wait_ms']), 1)} ms")
            if obj.get("conf") is not None:
                parts.append(f"conf {round(float(obj['conf']), 3)}")
            if obj.get("psi") is not None:
                parts.append(f"PSI {round(float(obj['psi']), 3)}")
            if obj.get("camera_id"):
                parts.append(str(obj["camera_id"]))
            if obj.get("pipeline_id"):
                parts.append(str(obj["pipeline_id"]))
            if not parts:
                skip = {"ts", "level", "service", "port", "event", "latency_ms", "total_ms", "stages"}
                extras = [f"{k}={v}" for k, v in obj.items() if k not in skip and not isinstance(v, (dict, list))]
                parts.extend(extras[:3])
            return " · ".join(parts)[:140] or "Standard service event"

        try:
            with p.open("r", encoding="utf-8", errors="ignore") as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        obj = {"ts": "", "level": "INFO", "event": "raw_log", "detail": raw[:100]}
                    total += 1
                    ts = str(obj.get("ts") or "")
                    if ts:
                        if not first_ts:
                            first_ts = ts
                        last_ts = ts
                    lvl = str(obj.get("level") or "INFO").upper()
                    if lvl in ("ERROR", "CRITICAL", "FATAL"):
                        lvl_norm = "ERROR"
                        error_n += 1
                    elif lvl in ("WARN", "WARNING"):
                        lvl_norm = "WARN"
                        warn_n += 1
                    else:
                        lvl_norm = "INFO"
                        info_n += 1

                    ev = str(obj.get("event") or "log_entry")
                    mkey = ts[:16] if len(ts) >= 16 else f"{day_key}T00:00"
                    mb = minute_buckets.get(mkey)
                    if mb is None:
                        mb = {"key": mkey, "info": 0, "warn": 0, "error": 0, "total": 0, "ev_counts": {}}
                        minute_buckets[mkey] = mb
                    mb[lvl_norm.lower()] += 1
                    mb["total"] += 1
                    mb["ev_counts"][ev] = mb["ev_counts"].get(ev, 0) + 1

                    ea = events_acc.get(ev)
                    if ea is None:
                        ea = {
                            "event": ev,
                            "count": 0,
                            "info": 0,
                            "warn": 0,
                            "error": 0,
                            "lat_sum": 0.0,
                            "lat_n": 0,
                            "lat_max": 0.0,
                            "statuses": {},
                            "last_ts": "",
                            "detail": "",
                        }
                        events_acc[ev] = ea
                    ea["count"] += 1
                    ea[lvl_norm.lower()] += 1
                    if ts:
                        ea["last_ts"] = ts
                    ea["detail"] = _fmt_detail(obj)

                    lat_val = obj.get("latency_ms")
                    if lat_val is None:
                        lat_val = obj.get("total_ms")
                    if isinstance(lat_val, (int, float)):
                        fv = float(lat_val)
                        ea["lat_sum"] += fv
                        ea["lat_n"] += 1
                        if fv > ea["lat_max"]:
                            ea["lat_max"] = fv

                    st_code = obj.get("status")
                    if isinstance(st_code, int):
                        ea["statuses"][str(st_code)] = ea["statuses"].get(str(st_code), 0) + 1
                        grp = f"{st_code // 100}xx"
                        status_groups[grp] = status_groups.get(grp, 0) + 1
        except OSError:
            return empty

        if total == 0:
            return empty

        # Collapse minute keys into at most 14 clean chart buckets
        sorted_mins = sorted(minute_buckets.values(), key=lambda x: x["key"])
        max_buckets = 14
        step = max(1, math.ceil(len(sorted_mins) / max_buckets))
        buckets: list[dict[str, Any]] = []
        for idx in range(0, len(sorted_mins), step):
            chunk = sorted_mins[idx : idx + step]
            c_info = sum(c["info"] for c in chunk)
            c_warn = sum(c["warn"] for c in chunk)
            c_err = sum(c["error"] for c in chunk)
            ev_merge: dict[str, int] = {}
            for c in chunk:
                for ek, ev_n in c["ev_counts"].items():
                    ev_merge[ek] = ev_merge.get(ek, 0) + ev_n
            top_ev = max(ev_merge.items(), key=lambda kv: kv[1])[0] if ev_merge else ""
            lbl_from = chunk[0]["key"][11:16]
            lbl_to = chunk[-1]["key"][11:16]
            buckets.append({
                "label": lbl_from,
                "from": lbl_from,
                "to": lbl_to,
                "info": c_info,
                "warn": c_warn,
                "error": c_err,
                "total": c_info + c_warn + c_err,
                "top_event": top_ev,
            })

        events_out: list[dict[str, Any]] = []
        for ea in sorted(events_acc.values(), key=lambda x: (-x["count"], -x["error"], -x["warn"]))[:12]:
            worst = "ERROR" if ea["error"] > 0 else ("WARN" if ea["warn"] > 0 else "INFO")
            avg_ms = round(ea["lat_sum"] / ea["lat_n"], 1) if ea["lat_n"] else None
            max_ms = round(ea["lat_max"], 1) if ea["lat_n"] else None
            pretty = ea["event"].replace("_", " ").strip().capitalize()
            events_out.append({
                "event": ea["event"],
                "label": pretty,
                "level": worst,
                "count": ea["count"],
                "share_pct": round(ea["count"] / total * 100.0, 1),
                "info": ea["info"],
                "warn": ea["warn"],
                "error": ea["error"],
                "avg_ms": avg_ms,
                "max_ms": max_ms,
                "statuses": sorted(ea["statuses"].keys()),
                "last_ts": ea["last_ts"],
                "detail": ea["detail"],
            })

        result = {
            "service": service_id,
            "date": day_key,
            "file": rel_file,
            "total": total,
            "info": info_n,
            "warn": warn_n,
            "error": error_n,
            "error_pct": round(error_n / total * 100.0, 1),
            "warn_pct": round(warn_n / total * 100.0, 1),
            "first_ts": first_ts,
            "last_ts": last_ts,
            "buckets": buckets,
            "events": events_out,
            "statuses": [{"group": k, "count": status_groups[k]} for k in sorted(status_groups.keys())],
        }
        self._log_summary_cache[cache_key] = (st.st_mtime_ns, st.st_size, result)
        return result

    def rebuild_daily_summary(self, day: str) -> dict[str, Any]:
        t0, t1 = f"{day}T00:00:00Z", f"{day}T23:59:59Z"
        incs = [i for i in self.list_incidents(200) if t0 <= i["started"] <= t1]
        res = [i for i in self.list_incidents(200) if i.get("resolved") and t0 <= i["resolved"] <= t1]
        chgs = [c for c in self.list_changes(200) if t0 <= c["ts"] <= t1]
        deps = [d for d in self.list_deployments(200) if t0 <= d["ts"] <= t1]
        pts = self.get_metrics_for_day(day)
        peak_rps = round(max((p["rps"] for p in pts), default=0.0), 2)
        peak_err = round(max((p["err_pct"] for p in pts), default=0.0), 2)
        peak_p95 = round(max((p["p95_ms"] for p in pts), default=0.0), 1)
        obj = {"day": day, "incidents_opened": len(incs), "incidents_resolved": len(res), "changes_count": len(chgs), "deploys_count": len(deps), "peak_rps": peak_rps, "peak_err": peak_err, "peak_p95": peak_p95, "summary_text": f"{day}: {len(incs)} incident(s) opened, {len(res)} resolved, {len(chgs)} change(s), {len(deps)} deployment(s). Peak p95 {peak_p95} ms, peak error {peak_err}%.", "updated_at": iso_now()}
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO daily_summaries(day, incidents_opened, incidents_resolved, changes_count, deploys_count, peak_rps, peak_err, peak_p95, summary_text, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", (obj["day"], obj["incidents_opened"], obj["incidents_resolved"], obj["changes_count"], obj["deploys_count"], obj["peak_rps"], obj["peak_err"], obj["peak_p95"], obj["summary_text"], obj["updated_at"]))
            self._conn.commit()
        try:
            (config.LOGS_DIR / "summaries" / f"{day}.summary.json").write_text(json.dumps(obj, indent=2), encoding="utf-8")
        except OSError:
            pass
        return obj

    def get_daily_summary(self, day: str) -> dict[str, Any] | None:
        with self._lock:
            r = self._conn.execute("SELECT * FROM daily_summaries WHERE day = ?", (day,)).fetchone()
        return dict(r) if r else None

    def list_daily_summaries(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM daily_summaries ORDER BY day DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]
