"""Live scraper, deterministic anomaly/drift detector, DAG + 5-factor change
correlation, allowlisted HTTP action runner, and SSE event broadcaster.
"""

from __future__ import annotations

import asyncio
import json
import math
import statistics
import time
from typing import Any, Awaitable, Callable

import httpx

import config
from db import Store, iso_now, parse_iso


def write_aiops_log(level: str, event: str, **extra: Any) -> None:
    p = config.LOGS_DIR / "aiops" / f"{iso_now()[:10]}.jsonl"
    rec = {"ts": iso_now(), "service": "aiops-platform", "port": config.AIOPS_PORT, "level": level, "event": event, **extra}
    try:
        with p.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError:
        pass


class EventBus:
    """Async Server-Sent Events pub/sub bus."""

    def __init__(self) -> None:
        self._subs: set[asyncio.Queue[tuple[str, dict[str, Any]]]] = set()

    def subscribe(self) -> asyncio.Queue[tuple[str, dict[str, Any]]]:
        q: asyncio.Queue[tuple[str, dict[str, Any]]] = asyncio.Queue(maxsize=200)
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[tuple[str, dict[str, Any]]]) -> None:
        self._subs.discard(q)

    def publish(self, event_type: str, payload: dict[str, Any]) -> None:
        for q in list(self._subs):
            try:
                q.put_nowait((event_type, payload))
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait((event_type, payload))
                except Exception:
                    pass


def all_providers(service_id: str) -> set[str]:
    seen: set[str] = set()
    stack = list(config.DEPENDENCIES.get(service_id, []))
    while stack:
        s = stack.pop()
        if s not in seen:
            seen.add(s)
            stack.extend(config.DEPENDENCIES.get(s, []))
    return seen


def all_consumers(service_id: str) -> set[str]:
    seen: set[str] = set()
    stack = [s for s, ps in config.DEPENDENCIES.items() if service_id in ps]
    while stack:
        s = stack.pop()
        if s not in seen:
            seen.add(s)
            stack.extend([x for x, ps in config.DEPENDENCIES.items() if s in ps])
    return seen


def robust_z(values: list[float], latest: float) -> float:
    if len(values) < 6:
        return 0.0
    med = statistics.median(values)
    mad = statistics.median([abs(v - med) for v in values])
    scale = max(1.4826 * mad, max(abs(med) * 0.05, 0.5))
    return (latest - med) / scale


class LiveEngine:
    def __init__(self, store: Store, bus: EventBus) -> None:
        self.store = store
        self.bus = bus
        self.latest: dict[str, dict[str, Any]] = {}
        self.last_openapi_paths: set[str] = set()
        self.breach_streaks: dict[str, int] = {s["id"]: 0 for s in config.SERVICES}
        self.verify_streaks: dict[str, int] = {}
        self.verify_attempts: dict[str, int] = {}
        self.active_orchestration: dict[str, Any] = {"incident_id": None, "step": None, "nodes": [], "edges": [], "phase": "idle"}
        self._incident_callback: Callable[[dict[str, Any]], Awaitable[None]] | None = None
        self._verify_done_callback: Callable[[dict[str, Any]], Awaitable[None]] | None = None
        self._task: asyncio.Task | None = None
        self._http: httpx.AsyncClient | None = None
        self._wake: asyncio.Event = asyncio.Event()

    def set_scrape_interval(self, seconds: float) -> float:
        val = round(max(config.SCRAPE_MIN_SEC, min(config.SCRAPE_MAX_SEC, float(seconds))), 1)
        config.SCRAPE_INTERVAL_SEC = val
        env_path = config.ROOT_DIR / ".env"
        if env_path.is_file():
            try:
                lines = env_path.read_text(encoding="utf-8", errors="ignore").splitlines()
                out_lines = []
                updated = False
                for ln in lines:
                    if ln.strip().startswith("SCRAPE_INTERVAL_SEC="):
                        out_lines.append(f"SCRAPE_INTERVAL_SEC={val:g}")
                        updated = True
                    else:
                        out_lines.append(ln)
                if not updated:
                    out_lines.append(f"SCRAPE_INTERVAL_SEC={val:g}")
                env_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
            except OSError:
                pass
        self._wake.set()
        write_aiops_log("INFO", "scrape_interval_updated", interval_sec=val)
        return val

    def set_callbacks(
        self,
        on_incident_opened: Callable[[dict[str, Any]], Awaitable[None]],
        on_incident_verified: Callable[[dict[str, Any]], Awaitable[None]],
    ) -> None:
        self._incident_callback = on_incident_opened
        self._verify_done_callback = on_incident_verified

    async def start(self) -> None:
        self._http = httpx.AsyncClient(timeout=2.5)
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        if self._http:
            await self._http.aclose()

    async def _scrape_one(self, svc: dict[str, Any]) -> dict[str, Any]:
        assert self._http is not None
        try:
            r = await self._http.get(f"{svc['url']}/metrics")
            r.raise_for_status()
            data = r.json()
            data["up"] = 1
            data["service"] = svc["id"]
            data["ts"] = iso_now()
            return data
        except Exception as exc:
            write_aiops_log("ERROR", "scrape_failed", target=svc["id"], url=svc["url"], error=str(exc))
            return {
                "service": svc["id"],
                "name": svc["name"],
                "kind": svc["kind"],
                "stack": svc["stack"],
                "port": svc["port"],
                "version": self.latest.get(svc["id"], {}).get("version", "unknown"),
                "up": 0,
                "active_fault": "unreachable",
                "ts": iso_now(),
                "rps": 0.0,
                "err_pct": 100.0,
                "p50_ms": 0.0,
                "p95_ms": 0.0,
                "p99_ms": 0.0,
                "cpu_pct": 0.0,
                "mem_pct": 0.0,
                "error": str(exc),
            }

    async def _check_openapi_discovery(self) -> None:
        assert self._http is not None
        api_svc = config.SERVICE_BY_ID["backend-api"]
        try:
            r = await self._http.get(f"{api_svc['url']}/openapi.json")
            if r.status_code != 200:
                return
            paths = {p for p in r.json().get("paths", {}).keys() if p.startswith("/v1/")}
            if not self.last_openapi_paths:
                self.last_openapi_paths = paths
                return
            added = sorted(paths - self.last_openapi_paths)
            if added:
                self.last_openapi_paths = paths
                chg_id = self.store.next_id("CHG", "changes")
                chg = self.store.save_change(
                    {
                        "id": chg_id,
                        "ts": iso_now(),
                        "service_id": "backend-api",
                        "type": "api",
                        "title": f"Auto-discovered new Backend API route(s): {', '.join(added)}",
                        "author": "OpenAPI Discovery",
                        "outcome": "Watching",
                        "risk": "medium",
                        "files": ["apps/backend-api/app.py"],
                        "detail": f"Detected via /openapi.json diff on port {api_svc['port']}.",
                        "doc_notice": f"New API route(s) {', '.join(added)} detected — review README.md API documentation.",
                    }
                )
                self.bus.publish("change", chg)
        except Exception:
            pass

    async def _loop(self) -> None:
        tick_n = 0
        while True:
            try:
                await self.scrape_once(check_openapi=(tick_n % 6 == 0))
                tick_n += 1
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                write_aiops_log("ERROR", "scrape_loop_error", error=str(exc))
            self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=config.SCRAPE_INTERVAL_SEC)
            except asyncio.TimeoutError:
                pass

    def _service_anomalies(self, svc_id: str, m: dict[str, Any]) -> list[dict[str, Any]]:
        svc = config.SERVICE_BY_ID[svc_id]
        hist = self.store.get_recent_metrics(svc_id, limit=config.DETECT_WINDOW)
        reasons: list[dict[str, Any]] = []
        if not m.get("up", 1):
            reasons.append({"signal": "availability", "from": "UP", "to": "DOWN (unreachable)", "severity": "SEV1", "kind": "down"})
            return reasons
        err = float(m.get("err_pct", 0.0))
        p95 = float(m.get("p95_ms", 0.0))
        z_p95 = robust_z([h["p95"] for h in hist[:-1]], p95)
        if err >= max(2.5, svc["slo_err_pct"] * 2.5):
            reasons.append({"signal": "Error rate", "from": "< 0.5%", "to": f"{err:.2f}%", "severity": "SEV1" if err >= 15 else "SEV2", "kind": "errors"})
        if p95 > svc["slo_p95_ms"] or (z_p95 >= config.DETECT_Z_THRESHOLD and p95 > svc["slo_p95_ms"] * 0.85):
            reasons.append({"signal": "p95 latency", "from": f"SLO {svc['slo_p95_ms']} ms", "to": f"{p95:.0f} ms (z={z_p95:.1f})", "severity": "SEV2" if p95 > svc["slo_p95_ms"] * 1.5 else "SEV3", "kind": "latency"})
        if float(m.get("mem_pct", 0.0)) >= 93.0:
            reasons.append({"signal": "Memory % of limit", "from": "56%", "to": f"{m['mem_pct']:.1f}% (OOM risk)", "severity": "SEV1", "kind": "oom"})

        if svc_id == "mlops-inference":
            psi = m.get("input_psi")
            emb = m.get("embedding_drift")
            conf = m.get("mean_confidence")
            stages = m.get("stages") or {}
            if psi is not None and psi >= 0.20:
                reasons.append({"signal": "Input feature PSI", "from": "< 0.20", "to": f"{psi:.3f}", "severity": "SEV2", "kind": "drift"})
            if emb is not None and emb >= 0.20:
                reasons.append({"signal": "Embedding cosine drift", "from": "< 0.20", "to": f"{emb:.3f}", "severity": "SEV2", "kind": "drift"})
            if conf is not None and conf < 0.85:
                reasons.append({"signal": "Mean confidence", "from": ">= 0.88", "to": f"{conf:.3f}", "severity": "SEV1" if conf < 0.72 else "SEV2", "kind": "confidence"})
            reid_p95 = (stages.get("reid-embedder") or {}).get("p95_ms", 0)
            det_p95 = (stages.get("yolo-detector") or {}).get("p95_ms", 0)
            gpu = float(m.get("cpu_pct", 0.0))
            if reid_p95 > 110 and det_p95 < 65:
                reasons.append({"signal": "Parallel Branch B (reid-embedder)", "from": "36 ms", "to": f"{reid_p95:.0f} ms (Branch A {det_p95:.0f} ms)", "severity": "SEV3", "kind": "parallel_branch"})
            elif det_p95 > 70 and reid_p95 > 95 and gpu >= 86:
                reasons.append({"signal": "Shared GPU contention", "from": "GPU 45%", "to": f"GPU {gpu:.0f}% (Det {det_p95:.0f} ms, Re-ID {reid_p95:.0f} ms)", "severity": "SEV2", "kind": "gpu_contention"})
        return reasons

    async def scrape_once(self, check_openapi: bool = False) -> dict[str, Any]:
        results = await asyncio.gather(*(self._scrape_one(s) for s in config.SERVICES))
        if check_openapi:
            await self._check_openapi_discovery()

        ts = iso_now()
        anomalous_now: dict[str, list[dict[str, Any]]] = {}

        for m in results:
            sid = m["service"]
            self.latest[sid] = m
            self.store.insert_metric_point(m)
            reasons = self._service_anomalies(sid, m)
            if reasons:
                self.breach_streaks[sid] = self.breach_streaks.get(sid, 0) + 1
                anomalous_now[sid] = reasons
            else:
                self.breach_streaks[sid] = 0

        self.store.rebuild_daily_summary(ts[:10])

        self.bus.publish(
            "tick",
            {
                "ts": ts,
                "services": {
                    sid: {
                        "up": m.get("up", 1),
                        "version": m.get("version", ""),
                        "rps": m.get("rps", 0),
                        "err": m.get("err_pct", 0),
                        "p95": m.get("p95_ms", 0),
                        "cpu": m.get("cpu_pct", 0),
                        "mem": m.get("mem_pct", 0),
                        "active_fault": m.get("active_fault"),
                        "mean_confidence": m.get("mean_confidence"),
                        "input_psi": m.get("input_psi"),
                        "embedding_drift": m.get("embedding_drift"),
                        "stages": m.get("stages"),
                        "checks": m.get("checks"),
                    }
                    for sid, m in self.latest.items()
                },
            },
        )

        await self._check_verifying_incidents(anomalous_now)

        confirmed = {sid: reasons for sid, reasons in anomalous_now.items() if self.breach_streaks.get(sid, 0) >= config.DETECT_CONSECUTIVE}
        if confirmed:
            await self._maybe_open_incident(confirmed)

        return {"ts": ts, "services": self.latest}

    def mute_origin(self, origin: str, minutes: float) -> None:
        """Pause new incidents for a service after an engineer rejected the proposed fix."""
        if not origin:
            return
        if not hasattr(self, "_muted"):
            self._muted: dict[str, float] = {}
        self._muted[origin] = time.monotonic() + minutes * 60.0

    async def _maybe_open_incident(self, confirmed: dict[str, list[dict[str, Any]]]) -> None:
        candidates = [s for s in confirmed if not (all_providers(s) & set(confirmed.keys()))]
        origin = sorted(candidates)[0] if candidates else sorted(confirmed.keys())[0]

        if time.monotonic() < getattr(self, "_muted", {}).get(origin, 0.0):
            return
        open_incs = [i for i in self.store.list_incidents(50) if i["status"] not in ("Resolved", "Escalated")]
        if any(i["origin"] == origin or origin in i["services"] for i in open_incs):
            return

        reasons = confirmed[origin]
        sev_order = {"SEV1": 0, "SEV2": 1, "SEV3": 2, "SEV4": 3}
        worst_sev = min((r["severity"] for r in reasons), key=lambda x: sev_order.get(x, 3))
        kinds = {r["kind"] for r in reasons}
        svc_name = config.SERVICE_BY_ID[origin]["name"]

        if "down" in kinds:
            title = f"{svc_name} unreachable (port {config.SERVICE_BY_ID[origin]['port']} down)"
        elif "oom" in kinds:
            title = f"{svc_name} OOMKilled / memory limit exhausted"
        elif "confidence" in kinds and "drift" not in kinds:
            title = f"{svc_name} model confidence collapse"
        elif "drift" in kinds:
            title = f"{svc_name} input & embedding drift detected"
        elif "parallel_branch" in kinds:
            title = f"{svc_name} parallel Re-ID branch slowdown"
        elif "gpu_contention" in kinds:
            title = f"{svc_name} shared-GPU contention across parallel branches"
        elif "errors" in kinds:
            title = f"{svc_name} elevated error rate"
        else:
            title = f"{svc_name} p95 latency SLO breach"

        inc_id = self.store.next_id("INC", "incidents")
        now = iso_now()
        affected = sorted(set(confirmed.keys()) | {origin})
        evidence = [
            {"id": f"EV-{k + 1}", "service": sid, "signal": r["signal"], "from": r["from"], "to": r["to"]}
            for k, (sid, r) in enumerate((sid, r) for sid, rs in confirmed.items() for r in rs)
        ]

        inc = self.store.save_incident(
            {
                "id": inc_id,
                "title": title,
                "severity": worst_sev,
                "status": "Investigating",
                "origin": origin,
                "services": affected,
                "started": now,
                "detected": now,
                "mttd_min": 0.3,
                "handled_by": "LangGraph Agents",
                "cause_type": "Investigating",
                "cause": "LangGraph Orchestrator gathering evidence and running parallel correlation...",
                "fix": "Awaiting agent proposal",
                "alerts": len(evidence),
                "timeline": [
                    {"t": now, "kind": "start", "text": f"Sustained anomaly confirmed across {len(affected)} service(s) (3 consecutive scrapes)."},
                    {"t": now, "kind": "detect", "text": f"LangGraph Detector opened {inc_id} ({worst_sev}) with origin {svc_name}."},
                ],
                "evidence": evidence,
                "suspects": [],
                "answers": {},
                "audit": [{"t": now, "actor": "LangGraph Detector", "action": f"Opened {inc_id}", "verified": False}],
            }
        )
        write_aiops_log("WARN", "incident_opened", incident_id=inc_id, origin=origin, severity=worst_sev, title=title)
        self.bus.publish("incident", inc)
        if self._incident_callback:
            asyncio.create_task(self._incident_callback(inc))

    async def _check_verifying_incidents(self, anomalous_now: dict[str, list[dict[str, Any]]]) -> None:
        verifying = [i for i in self.store.list_incidents(50) if i["status"] == "Verifying"]
        for inc in verifying:
            inc_id = inc["id"]
            origin = inc["origin"]
            self.verify_attempts[inc_id] = self.verify_attempts.get(inc_id, 0) + 1
            if origin not in anomalous_now:
                self.verify_streaks[inc_id] = self.verify_streaks.get(inc_id, 0) + 1
                if self.verify_streaks[inc_id] >= 3:
                    now = iso_now()
                    mttr = round(max(0.5, (parse_iso(now) - parse_iso(inc["started"])).total_seconds() / 60.0), 1)
                    inc["status"] = "Resolved"
                    inc["resolved"] = now
                    inc["mttr_min"] = mttr
                    inc["timeline"].append({"t": now, "kind": "resolve", "text": f"Post-action verification passed (3 healthy scrapes). Restored in {mttr} min."})
                    inc["audit"].append({"t": now, "actor": "Verification Loop", "action": "Metrics returned within SLO; incident resolved", "verified": True})
                    self.store.save_incident(inc)
                    self.verify_streaks.pop(inc_id, None)
                    self.verify_attempts.pop(inc_id, None)
                    self.bus.publish("resolved", inc)
                    if self._verify_done_callback:
                        asyncio.create_task(self._verify_done_callback(inc))
            else:
                self.verify_streaks[inc_id] = 0
                if self.verify_attempts[inc_id] >= 12:
                    now = iso_now()
                    inc["status"] = "Escalated"
                    inc["timeline"].append({"t": now, "kind": "alert", "text": "Post-action verification failed: metrics did not recover. Escalated to on-call engineer; runbook draft blocked."})
                    inc["audit"].append({"t": now, "actor": "Verification Loop", "action": "Recovery failed; escalated & blocked runbook creation", "verified": False})
                    self.store.save_incident(inc)
                    self.verify_attempts.pop(inc_id, None)
                    self.bus.publish("incident", inc)

    def correlate_incident(self, inc: dict[str, Any]) -> dict[str, Any]:
        origin = inc["origin"]
        m = self.latest.get(origin, {})
        kinds_note = []
        model_stage = None
        if origin == "mlops-inference":
            stages = m.get("stages") or {}
            det_p95 = (stages.get("yolo-detector") or {}).get("p95_ms", 0)
            reid_p95 = (stages.get("reid-embedder") or {}).get("p95_ms", 0)
            psi = m.get("input_psi") or 0
            emb = m.get("embedding_drift") or 0
            conf = m.get("mean_confidence") or 1.0
            if m.get("mem_pct", 0) >= 93:
                model_stage = "worker-container"
                kinds_note.append(f"Inference worker hit {m['mem_pct']}% memory (OOMKilled) with limit {m.get('mem_limit_gib')} GiB.")
            elif psi >= 0.20 or emb >= 0.20:
                model_stage = "yolo-detector"
                kinds_note.append(f"Upstream input PSI ({psi:.3f}) and embedding drift ({emb:.3f}) breached first at Detector; downstream Tracker ID-switches followed.")
            elif conf < 0.85:
                model_stage = "yolo-detector"
                kinds_note.append(f"Mean confidence dropped to {conf:.3f} while input PSI stayed normal ({psi:.3f}) — points to model weights / channel-order regression.")
            elif reid_p95 > 110 and det_p95 < 65:
                model_stage = "reid-embedder"
                kinds_note.append(f"Parallel Branch B (reid-embedder p95 = {reid_p95} ms) bottlenecked total latency while Branch A (YOLO {det_p95} ms) stayed healthy.")
            elif det_p95 > 70 and reid_p95 > 95:
                model_stage = "shared-gpu"
                kinds_note.append(f"Both parallel branches slowed simultaneously (Detector {det_p95} ms, Re-ID {reid_p95} ms) at GPU {m.get('cpu_pct')}% — shared GPU contention.")
        elif origin == "backend-api":
            if m.get("db_pool_wait_ms", 0) > 120:
                kinds_note.append(f"Backend API (:8002) DB pool wait jumped to {m['db_pool_wait_ms']} ms (pool size = {m.get('db_pool_size')}).")
            else:
                kinds_note.append(f"Backend API (:8002) p95 = {m.get('p95_ms')} ms, err = {m.get('err_pct')}% while MLOps Inference (:8003) remained healthy.")
        elif origin == "web-frontend":
            kinds_note.append(f"Web Frontend (:8001) returning {m.get('err_4xx_pct', m.get('err_pct'))}% errors while Backend API (:8002) is healthy.")

        similar = self.store.search_fts(f"{inc['title']} {origin}", limit=4)
        similar = [s for s in similar if s["record_id"] != inc["id"]]
        feedback = self.store.list_feedback(limit=5)
        return {
            "origin": origin,
            "model_stage": model_stage,
            "summary": " ".join(kinds_note) or f"Origin isolated to {config.SERVICE_BY_ID[origin]['name']} via upstream-first dependency walk.",
            "similar_records": similar,
            "human_feedback": feedback,
        }

    def correlate_changes(self, inc: dict[str, Any]) -> dict[str, Any]:
        origin = inc["origin"]
        anomalous = set(inc.get("services", [origin]))
        started = parse_iso(inc["started"])
        changes = self.store.list_changes(50)
        scored: list[dict[str, Any]] = []

        for chg in changes:
            dt_min = (started - parse_iso(chg["ts"])).total_seconds() / 60.0
            if dt_min < -2.0 or dt_min > 120.0:
                continue
            f_time = math.exp(-max(0.0, dt_min) / 25.0)
            cs = chg["service_id"]
            if cs == origin:
                f_topo = 1.0
            elif cs in anomalous:
                f_topo = 0.8
            elif cs in all_providers(origin):
                f_topo = 0.65
            elif cs in all_consumers(origin):
                f_topo = 0.2
            else:
                f_topo = 0.1

            title_l = f"{chg['title']} {chg['detail']}".lower()
            inc_l = inc["title"].lower()
            f_effect = 0.35
            if ("pool" in title_l and ("error" in inc_l or "latency" in inc_l)) or ("2.0" in title_l and "confidence" in inc_l) or ("memory" in title_l and "oom" in inc_l) or ("gpu" in title_l and "gpu" in inc_l) or ("asset" in title_l and "web frontend" in inc_l):
                f_effect = 1.0
            elif chg["type"] in ("code", "model", "infra") and cs == origin:
                f_effect = 0.72

            f_risk = {"high": 1.0, "medium": 0.6, "low": 0.25}.get(chg.get("risk", "medium"), 0.5)
            f_hist = 0.7 if chg.get("outcome") in ("Watching", "Regressed") else 0.25

            w = config.CHANGE_WEIGHTS
            total = round(w["time"] * f_time + w["topology"] * f_topo + w["effect"] * f_effect + w["risk"] * f_risk + w["history"] * f_hist, 2)
            scored.append(
                {
                    "change_id": chg["id"],
                    "title": chg["title"],
                    "service": cs,
                    "ts": chg["ts"],
                    "score": total,
                    "verdict": "Primary suspect" if total >= config.NO_CHANGE_THRESHOLD else "Below threshold",
                    "factors": {
                        "time": round(w["time"] * f_time, 2),
                        "topology": round(w["topology"] * f_topo, 2),
                        "effect": round(w["effect"] * f_effect, 2),
                        "risk": round(w["risk"] * f_risk, 2),
                        "history": round(w["history"] * f_hist, 2),
                    },
                }
            )

        scored.sort(key=lambda x: x["score"], reverse=True)
        top = scored[0] if scored else None
        blamed = top["change_id"] if (top and top["score"] >= config.NO_CHANGE_THRESHOLD) else None
        if blamed and top:
            summary = f"{blamed} ({top['title']}) scored {top['score']:.2f} (>= {config.NO_CHANGE_THRESHOLD} threshold) and is the likely trigger."
        else:
            max_s = f"{top['score']:.2f}" if top else "0.00"
            summary = f"No responsible change found (highest score {max_s} < {config.NO_CHANGE_THRESHOLD} cutoff). No commit or deploy is blamed."
        return {"blamed_change": blamed, "suspects": scored[:4], "summary": summary}

    def pick_default_action(self, inc: dict[str, Any], ic: dict[str, Any]) -> str:
        origin = inc["origin"]
        stage = ic.get("model_stage")
        title_l = inc["title"].lower()
        if origin == "web-frontend":
            return "rollback_frontend"
        if origin == "backend-api":
            return "rollback_backend_api"
        if "drift" in title_l:
            return "promote_model_2_2"
        if "confidence" in title_l:
            return "rollback_model_2_1"
        if stage in ("reid-embedder", "shared-gpu", "worker-container"):
            return "restore_mlops_pipeline"
        return "restore_mlops_pipeline"

    async def execute_allowlisted_action(self, action_id: str, incident_id: str, approver: str = "engineer") -> dict[str, Any]:
        if action_id not in config.ALLOWLISTED_ACTIONS:
            raise ValueError(f"Action '{action_id}' is not in the allowlist.")
        spec = config.ALLOWLISTED_ACTIONS[action_id]
        svc = config.SERVICE_BY_ID[spec["service"]]
        assert self._http is not None
        r = await self._http.request(spec["method"], f"{svc['url']}{spec['path']}", json=spec["payload"])
        r.raise_for_status()
        resp = r.json()

        inc = self.store.get_incident(incident_id)
        if inc:
            now = iso_now()
            inc["status"] = "Verifying"
            inc["timeline"].append({"t": now, "kind": "approve", "text": f"{approver} approved {action_id} ({spec['label']})."})
            inc["timeline"].append({"t": now, "kind": "action", "text": f"Action Runner executed {spec['command']} -> HTTP {r.status_code}."})
            inc["audit"].append({"t": now, "actor": approver, "action": f"Approved & executed {action_id}", "verified": False})
            self.store.save_incident(inc)
            self.verify_streaks[incident_id] = 0
            self.verify_attempts[incident_id] = 0
            self.bus.publish("action", {"incident": inc, "action_id": action_id, "response": resp})
        write_aiops_log("INFO", "allowlisted_action_executed", incident_id=incident_id, action_id=action_id, approver=approver, result=resp)
        return {"ok": True, "action_id": action_id, "service": svc["id"], "response": resp}

    async def trigger_preset(self, preset_id: str) -> dict[str, Any]:
        if preset_id not in config.SIM_PRESETS:
            raise ValueError(f"Unknown preset: {preset_id}")
        p = config.SIM_PRESETS[preset_id]
        assert self._http is not None

        if p["kind"] == "reset":
            for svc in config.SERVICES:
                try:
                    await self._http.post(f"{svc['url']}/admin/rollback", json={})
                except Exception:
                    pass
            return {"ok": True, "preset": preset_id, "message": "All services reset to healthy baseline."}

        svc = config.SERVICE_BY_ID[p["service"]]
        prev_ver = self.latest.get(svc["id"], {}).get("version", "current")
        r = await self._http.post(f"{svc['url']}{p['endpoint']}", json=p["payload"])
        r.raise_for_status()
        resp = r.json()
        now = iso_now()

        chg_obj = None
        dep_obj = None
        if p.get("change"):
            chg_id = self.store.next_id("CHG", "changes")
            chg_obj = self.store.save_change(
                {
                    "id": chg_id,
                    "ts": now,
                    "service_id": svc["id"],
                    "type": p["change"]["type"],
                    "title": p["change"]["title"],
                    "author": p["change"]["author"],
                    "outcome": "Watching",
                    "risk": p["change"]["risk"],
                    "files": [f"apps/{svc['id']}/"],
                    "detail": f"Triggered live via AIOps control ({preset_id}).",
                    "doc_notice": "",
                }
            )
            self.bus.publish("change", chg_obj)
            new_ver = resp.get("version") or resp.get("champion")
            if new_ver and new_ver != prev_ver:
                dep_id = self.store.next_id("DEP", "deployments")
                dep_obj = self.store.save_deployment(
                    {
                        "id": dep_id,
                        "change_id": chg_id,
                        "ts": now,
                        "service_id": svc["id"],
                        "from_ver": str(prev_ver),
                        "to_ver": str(new_ver),
                        "verdict": "Watching",
                        "action": "Canary watch started",
                        "summary": p["change"]["title"],
                    }
                )
                self.bus.publish("deployment", dep_obj)

        write_aiops_log("INFO", "preset_triggered", preset=preset_id, service=svc["id"], response=resp)
        return {"ok": True, "preset": preset_id, "service": svc["id"], "response": resp, "change": chg_obj, "deployment": dep_obj}

    def ingest_git_commit(self, payload: dict[str, Any]) -> dict[str, Any]:
        files = payload.get("files") or []
        sha = str(payload.get("sha", ""))[:7]
        msg = str(payload.get("message", "Git commit")).strip()
        author = str(payload.get("author", "developer")).strip()

        service_id = "backend-api"
        chg_type = "code"
        if any("mlops-inference" in f or "model" in f for f in files):
            service_id = "mlops-inference"
            chg_type = "model"
        elif any("web-frontend" in f or "frontend" in f for f in files):
            service_id = "web-frontend"
            chg_type = "code"

        readme_touched = any("readme" in f.lower() for f in files)
        code_touched = any(f.endswith((".py", ".js", ".mjs", ".css", ".yaml", ".yml")) for f in files)
        doc_notice = ""
        if code_touched and not readme_touched:
            doc_notice = f"Commit {sha} updated {service_id} code ({len(files)} file(s)) without updating README.md — review docs & runbooks."
        elif readme_touched:
            doc_notice = f"README.md updated in commit {sha} and indexed into AIOps FTS search."

        chg_id = self.store.next_id("CHG", "changes")
        chg = self.store.save_change(
            {
                "id": chg_id,
                "ts": iso_now(),
                "service_id": service_id,
                "type": chg_type,
                "title": f"[{sha}] {msg}" if sha else msg,
                "author": author,
                "commit_sha": sha,
                "outcome": "Watching",
                "risk": "high" if chg_type == "model" else "medium",
                "files": files,
                "detail": str(payload.get("diff_stat", "")),
                "doc_notice": doc_notice,
            }
        )
        self.bus.publish("change", chg)
        write_aiops_log("INFO", "git_commit_ingested", change_id=chg_id, sha=sha, service=service_id, doc_notice=doc_notice)
        return chg

    def emit_orchestration_step(self, incident_id: str, step: str, nodes: list[str], edges: list[str], phase: str) -> None:
        self.active_orchestration = {"incident_id": incident_id, "step": step, "nodes": nodes, "edges": edges, "phase": phase, "ts": iso_now()}
        self.bus.publish("agent_step", self.active_orchestration)
