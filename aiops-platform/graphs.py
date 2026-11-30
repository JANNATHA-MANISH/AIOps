"""LangChain + LangGraph Workflows for AIOps_ML.

Contains BOTH stateful LangGraph StateGraphs:
  1. Main AI Chatbot Agent (tool-calling ReAct graph with MemorySaver + an OpenAI-compatible LLM)
  2. Incident Orchestration Graph (gather_evidence -> parallel [incident_correlator,
     change_correlator] -> propose_fix_llm -> Waiting approval; plus Runbook Intelligence
     after verified recovery).
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Annotated, Any, TypedDict

from langchain_core.messages import AIMessage, AnyMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.prebuilt import ToolNode, tools_condition

import config
from db import Store, iso_now
from engine import LiveEngine, write_aiops_log
from tools import build_white_pdf_report, make_langchain_tools, normalize_service_id


SLASH_AGENT_MAP = {
    "frontend": ("frontend-agent", "Frontend Agent", "web-frontend"),
    "fontend": ("frontend-agent", "Frontend Agent", "web-frontend"),
    "web": ("frontend-agent", "Frontend Agent", "web-frontend"),
    "web-frontend": ("frontend-agent", "Frontend Agent", "web-frontend"),
    "backend": ("backend-agent", "Backend Agent", "backend-api"),
    "api": ("backend-agent", "Backend Agent", "backend-api"),
    "backend-api": ("backend-agent", "Backend Agent", "backend-api"),
    "mlops": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "ml": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "model": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "models": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "inference": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "mlops-inference": ("ml-agent", "MLOps Agent", "mlops-inference"),
    "incidents": ("incident-correlation", "Incident Correlation", ""),
    "incident": ("incident-correlation", "Incident Correlation", ""),
    "changes": ("change-correlation", "Change Correlation", ""),
    "change": ("change-correlation", "Change Correlation", ""),
    "runbooks": ("runbook-intelligence", "Runbook Intelligence", ""),
    "runbook": ("runbook-intelligence", "Runbook Intelligence", ""),
    "pdf": ("orchestrator", "Orchestrator -> PDF Report", ""),
    "report": ("orchestrator", "Orchestrator -> PDF Report", ""),
}


def parse_slash_intent(text: str) -> dict[str, str]:
    raw = (text or "").strip()
    agent_id, agent_name, target_svc = "orchestrator", "Orchestrator", ""
    rest = raw
    m_cmd = re.match(r"^/([A-Za-z0-9_-]+)\b(.*)$", raw)
    if m_cmd:
        cmd = m_cmd.group(1).lower()
        rest = m_cmd.group(2).strip()
        if cmd in SLASH_AGENT_MAP:
            agent_id, agent_name, target_svc = SLASH_AGENT_MAP[cmd]
        else:
            ns = normalize_service_id(cmd)
            if ns:
                target_svc = ns
                agent_id = config.SERVICE_BY_ID[ns]["agent"]
                agent_name = next((a["name"] for a in config.AGENTS if a["id"] == agent_id), agent_id)
        if not target_svc and rest:
            ns_rest = normalize_service_id(rest)
            if ns_rest:
                target_svc = ns_rest
    else:
        ns = normalize_service_id(raw)
        if ns:
            target_svc = ns
            agent_id = config.SERVICE_BY_ID[ns]["agent"]
            agent_name = next((a["name"] for a in config.AGENTS if a["id"] == agent_id), agent_id)

    tr = ""
    m_tr = re.search(r"\b(last\s+\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)|today|yesterday|this\s+week|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?)\b", raw, re.I)
    if m_tr:
        tr = m_tr.group(1)
    return {"agent_id": agent_id, "agent_name": agent_name, "target_service": target_svc, "time_range": tr}


def _make_llm(temperature: float = 0.15) -> ChatOpenAI | None:
    if not config.LLM_LIVE:
        return None
    return ChatOpenAI(
        api_key=config.DEEPINFRA_API_KEY,
        base_url=config.DEEPINFRA_BASE_URL,
        model=config.DEEPINFRA_MODEL,
        temperature=temperature,
        max_tokens=config.DEEPINFRA_MAX_TOKENS,
        timeout=45,
    )


# ============================================================================
# 1. LangGraph Main Feature: AI Chatbot Agent (Tool-Calling + Thread Memory)
# ============================================================================

CHAT_SYSTEM = """You are the AIOps_ML Assistant monitoring 3 independent local services:
- Web Frontend (Node.js :8001, id: web-frontend)
- Backend API (Python FastAPI :8002, id: backend-api)
- MLOps Inference (Python FastAPI :8003, id: mlops-inference — parallel + chained video tracking DAG: YOLO Detector -> ByteTrack Tracker in parallel with Re-ID Embedder -> Track Fusion)

Deterministic Context Rules:
1. Always call tools first before stating metrics, logs, incidents, or root causes. Never invent numbers or IDs.
2. Follow deterministic order:
   - Specific ID (INC-*, CHG-*, DEP-*, RB-*) -> get_record
   - Specific date/time window ("today", "yesterday", "last 2h", "28/11/26") -> query_by_date
   - Live status -> get_live_overview or get_model_pipeline
   - Raw error details -> read_service_logs
   - Keyword history lookup -> search_history
3. If the user asks for a PDF report or export, ALWAYS call generate_pdf_report and include the returned download link in your answer.
4. For an incident question, write only a 1-2 sentence summary naming the incident ID(s) and status. The UI renders the full incident card (details, Approve / Reject buttons, consequences, report) from that ID, so never ask the user to approve in text and never claim an action was executed.
5. Keep answers clear and concise: 1-2 direct summary sentences, then concise bullets using exact record IDs (INC-1001, CHG-1002, RB-003) and status words (SEV1, SEV2, SEV3, Waiting approval, Verifying, Resolved, Healthy, Degraded, Breach) so the UI turns them into clickable links and cards.
"""


class ChatState(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]
    active_view: str
    routed_agent: str
    target_service: str
    time_range: str


class AIOpsGraphs:
    def __init__(self, store: Store, engine: LiveEngine) -> None:
        self.store = store
        self.engine = engine
        self._active_thread_ref: dict[str, str] = {"thread_id": "default"}
        self.tools = make_langchain_tools(store, engine, self._active_thread_ref)
        self.llm = _make_llm(temperature=0.15)
        self.chat_memory = MemorySaver()
        self.chat_graph = self._build_chatbot_graph()
        self.incident_graph = self._build_incident_graph()

    def _build_chatbot_graph(self):
        llm_with_tools = self.llm.bind_tools(self.tools) if self.llm else None

        async def orchestrator_router(state: ChatState) -> dict[str, Any]:
            last_user = next((m.content for m in reversed(state["messages"]) if isinstance(m, HumanMessage)), "")
            route = parse_slash_intent(str(last_user))
            nodes = ["command-center", "orchestrator"]
            if route["agent_id"] != "orchestrator":
                nodes.append(route["agent_id"])
            if route["target_service"]:
                nodes.append(route["target_service"])
            self.engine.emit_orchestration_step(
                "CHAT",
                f"Orchestrator routed query to {route['agent_name']}" + (f" ({route['target_service']})" if route["target_service"] else ""),
                nodes,
                ["e-orch-cmd"],
                "investigate",
            )
            return {
                "routed_agent": route["agent_name"],
                "target_service": route["target_service"],
                "time_range": route["time_range"],
            }

        async def agent_node(state: ChatState) -> dict[str, Any]:
            view = state.get("active_view", "overview")
            routed = state.get("routed_agent", "Orchestrator")
            tsvc = state.get("target_service", "")
            tr = state.get("time_range", "")
            hint = (
                f"\nOrchestrator Routing Decision: Active Agent = {routed}"
                + (f", Target Service = {tsvc}" if tsvc else "")
                + (f", Time Window = {tr}" if tr else "")
                + ".\nUse query_service_metrics(service_id, time_range) for CPU/GPU/p95/err/RPS updates over a time range, query_by_date(date_expr, service_id) for incidents/changes/deploys, and generate_pdf_report(title, scope, incident_id, service_id, time_range) whenever a report or PDF is requested."
            )
            sys_msg = SystemMessage(content=f"{CHAT_SYSTEM}\nThe engineer is currently viewing the '{view}' page.{hint}")
            msgs = [sys_msg] + list(state["messages"])
            assert llm_with_tools is not None
            resp = await llm_with_tools.ainvoke(msgs)
            return {"messages": [resp]}

        g = StateGraph(ChatState)
        g.add_node("orchestrator_router", orchestrator_router)
        g.add_node("agent", agent_node)
        g.add_node("tools", ToolNode(self.tools))
        g.add_edge(START, "orchestrator_router")
        g.add_edge("orchestrator_router", "agent")
        g.add_conditional_edges("agent", tools_condition)
        g.add_edge("tools", "agent")
        return g.compile(checkpointer=self.chat_memory)

    def _deterministic_fallback_chat(self, user_text: str, thread_id: str) -> dict[str, Any]:
        """Deterministic SQLite + live metrics answer if the LLM is offline or unavailable."""
        q = user_text.lower()
        route = parse_slash_intent(user_text)
        tsvc = route["target_service"]
        tr = route["time_range"] or "last 1h"
        tools_used: list[str] = []

        # Check PDF / Report request (supports '/frontend last 2 days report' and 'pdf')
        wants_pdf = "pdf" in q or ("report" in q and (bool(tsvc) or bool(route["time_range"]) or any(w in q for w in ("export", "download", "generate", "create", "give", "provide", "make"))))
        if wants_pdf:
            m_inc = re.search(r"\b(INC-\d{4})\b", user_text, re.I)
            svc_name = config.SERVICE_BY_ID[tsvc]["name"] if tsvc in config.SERVICE_BY_ID else "All Services"
            pdf_info = build_white_pdf_report(
                store=self.store,
                engine=self.engine,
                title=f"AIOps Report - {m_inc.group(1).upper()}" if m_inc else f"AIOps {svc_name} Report ({tr})",
                scope=m_inc.group(1).upper() if m_inc else (tsvc or "live"),
                incident_id=m_inc.group(1).upper() if m_inc else "",
                thread_id=thread_id,
                include_qa=True,
                service_id=tsvc,
                time_range=route["time_range"] or "today",
            )
            tools_used.extend(["query_service_metrics" if tsvc else "get_live_overview", "generate_pdf_report"])
            summary_extra = ""
            if tsvc:
                mr = self.store.query_metrics_range(tsvc, route["time_range"] or "last 2 days")
                st = mr["stats"]
                summary_extra = f"\n- {svc_name} ({route['time_range'] or 'recent'}): CPU/GPU avg {st['cpu']['avg']}% (peak {st['cpu']['max']}%), p95 avg {st['p95']['avg']} ms (peak {st['p95']['max']} ms), errors peak {st['err']['max']}%."
            return {
                "reply": f"[{route['agent_name']}] Generated white-mode PDF report ({pdf_info['pages']} page(s)) for {svc_name} ({route['time_range'] or 'live'}) with vector graphs, timeline, and Q&A.{summary_extra}\n\nDownload: {pdf_info['url']}",
                "tools_used": tools_used,
                "routed_agent": route["agent_name"],
                "pdf_url": pdf_info["url"],
                "pdf_filename": pdf_info["filename"],
                "model": "deterministic-fallback",
            }

        # Service metric query like '/frontend cpu updates last 1 hr'
        if tsvc and (route["time_range"] or any(w in q for w in ("cpu", "gpu", "mem", "p95", "latency", "rps", "err", "metric", "update", "status"))):
            mr = self.store.query_metrics_range(tsvc, tr)
            dr = self.store.query_by_date(tr, tsvc)
            tools_used.extend(["query_service_metrics", "query_by_date"])
            st = mr["stats"]
            svc_name = config.SERVICE_BY_ID[tsvc]["name"]
            comp = "GPU" if tsvc == "mlops-inference" else "CPU"
            return {
                "reply": (
                    f"[{route['agent_name']}] {svc_name} ({tr}, {mr['points_count']} samples):\n"
                    f"- {comp}: latest {st['cpu']['latest']}% (min {st['cpu']['min']}%, avg {st['cpu']['avg']}%, max {st['cpu']['max']}%)\n"
                    f"- Memory: latest {st['mem']['latest']}% (peak {st['mem']['max']}%)\n"
                    f"- p95 Latency: latest {st['p95']['latest']} ms (avg {st['p95']['avg']} ms, max {st['p95']['max']} ms)\n"
                    f"- Errors: peak {st['err']['max']}% · Incidents in window: {len(dr['incidents'])}, Changes: {len(dr['changes'])}"
                ),
                "tools_used": tools_used,
                "routed_agent": route["agent_name"],
                "pdf_url": None,
                "pdf_filename": None,
                "model": "deterministic-fallback",
            }

        # Tier 1: Exact ID
        m_id = re.search(r"\b((?:INC|CHG|DEP)-\d{4}|RB-\d{3})\b", user_text, re.I)
        if m_id:
            rid = m_id.group(1).upper()
            rec = self.store.get_record_by_id(rid)
            tools_used.append("get_record")
            if rec and rec["kind"] == "incident":
                i = rec["record"]
                return {
                    "reply": f"{i['id']} ({i['severity']}, {i['status']}) originated on {i['origin']}: {i['title']}.\n- Cause: {i['cause']}\n- Change Correlation: {i.get('answers', {}).get('change_correlation', i.get('blamed_change') or 'No change blamed')}\n- Remediation: {i['fix']}",
                    "tools_used": tools_used,
                    "pdf_url": None,
                    "pdf_filename": None,
                    "model": "deterministic-fallback",
                }
            if rec:
                return {"reply": f"Record {rid} ({rec['kind']}): {json.dumps(rec['record'])[:600]}", "tools_used": tools_used, "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

        # Tier 2: Date / logs / pipeline / live status
        if "log" in q:
            sid = "mlops-inference" if any(w in q for w in ("ml", "model", "infer", "8003", "drift", "reid")) else ("web-frontend" if any(w in q for w in ("front", "8001", "node")) else "backend-api")
            lvl = "ERROR" if "err" in q else ("WARN" if "warn" in q else "ALL")
            logs = self.store.read_service_logs(sid, level=lvl, limit=8)
            tools_used.append("read_service_logs")
            if not logs:
                return {"reply": f"No {lvl} logs recorded today yet for {sid}.", "tools_used": tools_used, "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}
            bullets = "\n".join(f"- {l.get('ts','')[11:19]} UTC [{l.get('level')}] {l.get('event')}: {l.get('detail', l.get('error', ''))}" for l in logs[-6:])
            return {"reply": f"Latest {lvl} logs for {sid}:\n{bullets}", "tools_used": tools_used, "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

        if any(w in q for w in ("model", "drift", "dag", "parallel", "reid", "yolo", "confidence", "8003")):
            m = self.engine.latest.get("mlops-inference", {})
            tools_used.append("get_model_pipeline")
            st = m.get("stages") or {}
            st_txt = ", ".join(f"{v['name']} {v['p95_ms']}ms ({v['status']})" for v in st.values()) if st else "warming up"
            return {
                "reply": f"MLOps Inference (:8003) is running champion {m.get('champion','2.1')} (candidate {m.get('challenger','2.2')}).\n- Quality: mean confidence {m.get('mean_confidence','-')}, input PSI {m.get('input_psi','-')}, embedding drift {m.get('embedding_drift','-')}\n- Parallel DAG: {st_txt}",
                "tools_used": tools_used,
                "pdf_url": None,
                "pdf_filename": None,
                "model": "deterministic-fallback",
            }

        if route["agent_id"] == "change-correlation" or "change" in q:
            dr = self.store.query_by_date(route["time_range"] or "last 2 days", tsvc or None)
            tools_used.append("query_by_date")
            chgs = dr["changes"][:6]
            if not chgs:
                return {"reply": f"[{route['agent_name']}] No changes found for {tsvc or 'all services'} in '{route['time_range'] or 'last 2 days'}'.", "tools_used": tools_used, "routed_agent": route["agent_name"], "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}
            lines = [f"- {c['id']} ({c['service_id']}, {c['outcome']}): {c['title']} by {c['author']}" + (f" [Doc notice: {c['doc_notice']}]" if c.get("doc_notice") else "") for c in chgs]
            return {"reply": f"[{route['agent_name']}] Recent changes ({len(dr['changes'])} total):\n" + "\n".join(lines), "tools_used": tools_used, "routed_agent": route["agent_name"], "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

        if route["agent_id"] == "runbook-intelligence" or "runbook" in q:
            rbs = [r for r in self.store.list_runbooks() if (not tsvc or r["service_id"] == tsvc) and ("draft" not in q or r["status"] == "Draft")]
            tools_used.append("get_live_overview")
            if not rbs:
                return {"reply": f"[{route['agent_name']}] No matching runbooks found.", "tools_used": tools_used, "routed_agent": route["agent_name"], "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}
            lines = [f"- {r['id']} v{r['version']} ({r['status']} · {r['service_id']}): {r['title']}" for r in rbs[:6]]
            return {"reply": f"[{route['agent_name']}] Runbooks ({len(rbs)}):\n" + "\n".join(lines), "tools_used": tools_used, "routed_agent": route["agent_name"], "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

        if route["time_range"] and not tsvc:
            dr = self.store.query_by_date(route["time_range"])
            tools_used.append("query_by_date")
            lines = [f"- {i['id']} ({i['severity']}, {i['status']} · {i['origin']}): {i['title']}" for i in dr["incidents"][:5]]
            lines += [f"- {c['id']} ({c['service_id']}): {c['title']} ({c['outcome']})" for c in dr["changes"][:4]]
            return {"reply": f"[{route['agent_name']}] Activity for {route['time_range']} ({len(dr['incidents'])} incidents, {len(dr['changes'])} changes):\n" + ("\n".join(lines) or "- No incidents or changes recorded."), "tools_used": tools_used, "routed_agent": route["agent_name"], "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

        open_incs = [i for i in self.store.list_incidents(20) if i["status"] not in ("Resolved",)]
        tools_used.append("get_live_overview")
        if open_incs:
            lines = [f"- {i['origin']}, {i['started'][11:16]} UTC, {i['id']} ({i['severity']}, {i['status']}): {i['title']}. {i['fix']}" for i in open_incs[:5]]
            return {"reply": f"{len(open_incs)} active incident(s) right now:\n" + "\n".join(lines), "tools_used": tools_used, "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}
        svcs = [f"{s['name']} (:{s['port']}) p95 {self.engine.latest.get(s['id'],{}).get('p95_ms',0):.0f}ms" for s in config.SERVICES]
        return {"reply": f"All 3 services are Healthy with no open incidents.\n- " + "\n- ".join(svcs), "tools_used": tools_used, "pdf_url": None, "pdf_filename": None, "model": "deterministic-fallback"}

    async def ask_chat(self, message: str, thread_id: str = "default", active_view: str = "overview") -> dict[str, Any]:
        self._active_thread_ref["thread_id"] = thread_id
        self.store.save_chat_message(thread_id, "user", message, {"view": active_view})

        route = parse_slash_intent(message)
        if not self.llm:
            res = self._deterministic_fallback_chat(message, thread_id)
            res.setdefault("routed_agent", route["agent_name"])
            self.store.save_chat_message(thread_id, "assistant", res["reply"], {"tools": res["tools_used"], "routed_agent": res["routed_agent"], "pdf_url": res["pdf_url"], "pdf_filename": res.get("pdf_filename")})
            return res

        tools_used: list[str] = []
        pdf_url: str | None = None
        pdf_filename: str | None = None
        reply_text = ""
        routed_agent = route["agent_name"]
        try:
            out = await self.chat_graph.ainvoke(
                {"messages": [HumanMessage(content=message)], "active_view": active_view, "routed_agent": routed_agent, "target_service": route["target_service"], "time_range": route["time_range"]},
                config={"configurable": {"thread_id": thread_id}, "recursion_limit": 8},
            )
            routed_agent = out.get("routed_agent") or routed_agent
            msgs: list[AnyMessage] = out.get("messages", [])
            last_human_idx = max((i for i, m in enumerate(msgs) if isinstance(m, HumanMessage)), default=0)
            for m in msgs[last_human_idx + 1 :]:
                if isinstance(m, AIMessage) and getattr(m, "tool_calls", None):
                    for tc in m.tool_calls:
                        tools_used.append(tc.get("name", "tool"))
                if isinstance(m, ToolMessage):
                    try:
                        parsed = json.loads(str(m.content))
                        if isinstance(parsed, dict) and parsed.get("url", "").startswith("/api/reports/"):
                            pdf_url = parsed["url"]
                            pdf_filename = parsed.get("filename")
                    except Exception:
                        pass
                if isinstance(m, AIMessage) and m.content and not getattr(m, "tool_calls", None):
                    reply_text = str(m.content).strip()

            # Safeguard: auto-generate white-mode PDF if user requested a PDF or service/date report
            wants_pdf = "pdf" in message.lower() or ("report" in message.lower() and (bool(route["target_service"]) or bool(route["time_range"])))
            if not pdf_url and wants_pdf:
                m_inc = re.search(r"\b(INC-\d{4})\b", message, re.I)
                svc_name = config.SERVICE_BY_ID[route["target_service"]]["name"] if route["target_service"] in config.SERVICE_BY_ID else "All Services"
                pdf_res = build_white_pdf_report(
                    store=self.store,
                    engine=self.engine,
                    title=f"AIOps Report - {m_inc.group(1).upper()}" if m_inc else f"AIOps {svc_name} Report ({route['time_range'] or 'live'})",
                    scope=m_inc.group(1).upper() if m_inc else (route["target_service"] or "live"),
                    incident_id=m_inc.group(1).upper() if m_inc else "",
                    thread_id=thread_id,
                    include_qa=True,
                    service_id=route["target_service"],
                    time_range=route["time_range"],
                )
                pdf_url = pdf_res["url"]
                pdf_filename = pdf_res["filename"]
                tools_used.append("generate_pdf_report")
                reply_text = (reply_text + f"\n\nWhite-mode PDF report generated ({pdf_res['pages']} page(s)): {pdf_url}").strip()

            if not reply_text:
                reply_text = self._deterministic_fallback_chat(message, thread_id)["reply"]
            model_used = config.DEEPINFRA_MODEL
        except Exception as exc:
            write_aiops_log("WARN", "langgraph_chat_fallback", error=str(exc))
            fb = self._deterministic_fallback_chat(message, thread_id)
            reply_text = fb["reply"]
            tools_used = fb["tools_used"]
            pdf_url = fb["pdf_url"]
            pdf_filename = fb["pdf_filename"]
            model_used = f"fallback ({type(exc).__name__})"

        self.store.save_chat_message(thread_id, "assistant", reply_text, {"tools": tools_used, "routed_agent": routed_agent, "pdf_url": pdf_url, "pdf_filename": pdf_filename, "model": model_used})
        return {
            "reply": reply_text,
            "tools_used": list(dict.fromkeys(tools_used)),
            "routed_agent": routed_agent,
            "pdf_url": pdf_url,
            "pdf_filename": pdf_filename,
            "model": model_used,
        }

    # ========================================================================
    # 2. LangGraph Incident Orchestration Graph (Parallel Correlation -> Human Gate)
    # ========================================================================
    def _build_incident_graph(self):
        class IncidentState(TypedDict):
            incident_id: str
            origin: str
            logs_sample: list[dict[str, Any]]
            ic_result: dict[str, Any]
            cc_result: dict[str, Any]
            proposal: dict[str, Any]

        async def gather_evidence(state: IncidentState) -> dict[str, Any]:
            inc_id = state["incident_id"]
            origin = state["origin"]
            agent_id = config.SERVICE_BY_ID[origin]["agent"]
            self.engine.emit_orchestration_step(
                inc_id,
                "Gathering live metrics & service error logs",
                [origin, "metrics-scraper", agent_id, "orchestrator"],
                ["e-target-obs", "e-obs-domain", "e-domain-orch"],
                "detect",
            )
            await asyncio.sleep(0.4)
            logs = self.store.read_service_logs(origin, level="ERROR", limit=6) or self.store.read_service_logs(origin, level="WARN", limit=6)
            return {"logs_sample": logs}

        async def incident_correlator(state: IncidentState) -> dict[str, Any]:
            inc = self.store.get_incident(state["incident_id"])
            if not inc:
                return {"ic_result": {}}
            self.engine.emit_orchestration_step(
                inc["id"],
                "Running Incident Correlation & Change Correlation in parallel",
                ["orchestrator", "incident-correlation", "change-correlation", "sqlite-store"],
                ["e-orch-ic", "e-orch-cc", "e-store-cap"],
                "investigate",
            )
            await asyncio.sleep(0.5)
            return {"ic_result": self.engine.correlate_incident(inc)}

        async def change_correlator(state: IncidentState) -> dict[str, Any]:
            inc = self.store.get_incident(state["incident_id"])
            if not inc:
                return {"cc_result": {}}
            await asyncio.sleep(0.5)
            return {"cc_result": self.engine.correlate_changes(inc)}

        async def propose_fix(state: IncidentState) -> dict[str, Any]:
            inc = self.store.get_incident(state["incident_id"])
            if not inc:
                return {"proposal": {}}
            ic = state.get("ic_result", {})
            cc = state.get("cc_result", {})
            default_action = self.engine.pick_default_action(inc, ic)
            action_spec = config.ALLOWLISTED_ACTIONS[default_action]
            blamed = cc.get("blamed_change")

            self.engine.emit_orchestration_step(
                inc["id"],
                "Synthesizing evidence with the LLM & waiting for human approval",
                ["orchestrator", "llm-gateway", "command-center", "engineer"],
                ["e-cap-llm", "e-orch-cmd", "e-cmd-eng"],
                "inform",
            )

            cause_text = ic.get("summary", inc["cause"])
            fix_text = action_spec["label"]
            if self.llm:
                try:
                    prompt = (
                        "Summarize this verified AIOps EvidenceBundle in 2 concise sentences (root cause + recommended fix). "
                        "Rules: Do NOT invent numbers or IDs. If blamed_change is null, explicitly state no deploy/commit is blamed.\n"
                        f"Incident: {inc['id']} - {inc['title']}\n"
                        f"Evidence: {json.dumps(inc['evidence'])}\n"
                        f"Incident Correlation: {ic.get('summary')}\n"
                        f"Change Correlation: {cc.get('summary')} (blamed_change={blamed})\n"
                        f"Recent logs: {json.dumps(state.get('logs_sample', [])[:3])}\n"
                        f"Allowlisted Fix: {default_action} -> {action_spec['label']}"
                    )
                    resp = await self.llm.ainvoke([SystemMessage(content="Return crisp plain text, max 2 sentences."), HumanMessage(content=prompt)])
                    txt = str(resp.content or "").strip()
                    if txt:
                        cause_text = txt
                except Exception as exc:
                    write_aiops_log("WARN", "propose_llm_fallback", incident_id=inc["id"], error=str(exc))

            now = iso_now()
            inc["status"] = "Waiting approval"
            inc["cause_type"] = "Change regression" if blamed else (ic.get("model_stage") or "Runtime anomaly")
            inc["cause"] = cause_text
            inc["fix"] = fix_text
            inc["proposed_action"] = default_action
            inc["blamed_change"] = blamed
            inc["suspects"] = cc.get("suspects", [])
            inc["answers"] = {
                "incident_correlation": ic.get("summary", ""),
                "change_correlation": cc.get("summary", ""),
            }
            inc["timeline"].append({"t": now, "kind": "agent", "text": f"Parallel correlation complete. Incident Correlation: {ic.get('summary', '')}"})
            inc["timeline"].append({"t": now, "kind": "agent", "text": f"Change Correlation: {cc.get('summary', '')} Proposed {default_action} — awaiting human approval."})
            inc["audit"].append({"t": now, "actor": "LangGraph Orchestrator", "action": f"Proposed allowlisted action {default_action} (blamed_change={blamed})", "verified": False})
            self.store.save_incident(inc)
            self.engine.bus.publish("proposal", inc)
            return {"proposal": {"action_id": default_action, "cause": cause_text, "blamed_change": blamed}}

        g = StateGraph(IncidentState)
        g.add_node("gather_evidence", gather_evidence)
        g.add_node("incident_correlator", incident_correlator)
        g.add_node("change_correlator", change_correlator)
        g.add_node("propose_fix", propose_fix)
        g.add_edge(START, "gather_evidence")
        # True parallel fan-out + join
        g.add_edge("gather_evidence", "incident_correlator")
        g.add_edge("gather_evidence", "change_correlator")
        g.add_edge("incident_correlator", "propose_fix")
        g.add_edge("change_correlator", "propose_fix")
        g.add_edge("propose_fix", END)
        return g.compile()

    async def run_incident_workflow(self, inc: dict[str, Any]) -> None:
        try:
            await self.incident_graph.ainvoke(
                {
                    "incident_id": inc["id"],
                    "origin": inc["origin"],
                    "logs_sample": [],
                    "ic_result": {},
                    "cc_result": {},
                    "proposal": {},
                }
            )
        except Exception as exc:
            write_aiops_log("ERROR", "incident_graph_failed", incident_id=inc["id"], error=str(exc))

    async def run_runbook_intelligence(self, inc: dict[str, Any]) -> dict[str, Any]:
        """Invoked ONLY after post-action metric verification passes.

        Deduplicates against existing runbooks for the same service/remediation so
        repeated incidents reuse & increment the existing approved runbook instead
        of generating duplicate drafts or forcing manual admin re-approval.
        """
        self.engine.emit_orchestration_step(
            inc["id"],
            "Updating verified Runbook Intelligence",
            ["orchestrator", "runbook-intelligence", "sqlite-store", "llm-gateway"],
            ["e-orch-ri", "e-store-cap", "e-cap-llm"],
            "resolve",
        )
        now = iso_now()
        action_id = inc.get("proposed_action") or ""
        is_allowlisted = action_id in config.ALLOWLISTED_ACTIONS
        cmd = config.ALLOWLISTED_ACTIONS.get(action_id, {}).get("command") or ""

        stop_w = {"mlops", "inference", "backend", "api", "web", "frontend", "detected", "elevated", "rate", "service", "error"}
        sig_words = [w for w in re.findall(r"[a-z0-9]+", f"{inc['title']} {inc.get('cause_type', '')}".lower()) if len(w) > 3 and w not in stop_w]

        def _matches_existing(r: dict[str, Any]) -> bool:
            if r.get("status") == "Dismissed" or r.get("service_id") != inc["origin"]:
                return False
            if cmd:
                step_cmds = " ".join(str(s.get("command") or "") for s in r.get("steps", []))
                if cmd in step_cmds:
                    return True
            hay = f"{r.get('title', '')} {r.get('trigger_cond', '')}".lower()
            return bool(sig_words and any(w in hay for w in sig_words))

        candidates = [r for r in self.store.list_runbooks() if _matches_existing(r)]
        # Prefer already-Approved runbook so repeated incidents reuse it seamlessly
        existing = next((r for r in candidates if r.get("status") == "Approved"), candidates[0] if candidates else None)

        diff_note = f"Verified recovery from {inc['id']} (MTTR {inc.get('mttr_min')} min, action {action_id or 'manual'})."
        if self.llm and not existing:
            try:
                resp = await self.llm.ainvoke([
                    SystemMessage(content="Write 1 concise runbook note line summarizing the verified fix. Plain text only."),
                    HumanMessage(content=f"Incident {inc['id']}: {inc['title']}. Cause: {inc['cause']}. Verified fix: {inc['fix']}."),
                ])
                if str(resp.content or "").strip():
                    diff_note = str(resp.content).strip()[:220]
            except Exception:
                pass

        if existing:
            rb = dict(existing)
            rb["uses"] = int(rb.get("uses", 0)) + 1
            rb["updated"] = now
            rb["sources"] = sorted(set(rb.get("sources", []) + [inc["id"]]))
            # Never demote an Approved runbook; auto-promote a Draft once verified via allowlisted recovery
            if rb.get("status") == "Draft" and is_allowlisted:
                rb["status"] = "Approved"
                rb["approved_by"] = rb.get("approved_by") or "Auto-verified (allowlisted)"
                rb["version"] = int(rb.get("version", 1)) + 1
                rb["diff"] = list(rb.get("diff", [])) + [{"op": "add", "text": diff_note}]
            self.store.save_runbook(rb)
            self.engine.bus.publish("runbook", rb)
            return rb

        # Only create a brand-new runbook when no existing runbook covers this service + remediation.
        # Verified allowlisted recoveries are auto-approved so admins are not gated on routine playbooks;
        # novel/non-allowlisted remediations remain Draft for admin review.
        rb_id = self.store.next_id("RB", "runbooks")
        svc_name = config.SERVICE_BY_ID[inc["origin"]]["name"]
        auto_status = "Approved" if is_allowlisted else "Draft"
        rb = self.store.save_runbook(
            {
                "id": rb_id,
                "title": f"{svc_name}: {inc['title']}",
                "status": auto_status,
                "version": 1,
                "service_id": inc["origin"],
                "sources": [inc["id"]],
                "created": now,
                "updated": now,
                "created_by": "Runbook Intelligence",
                "approved_by": "Auto-verified (allowlisted)" if is_allowlisted else None,
                "uses": 1 if is_allowlisted else 0,
                "trigger_cond": "; ".join(f"{e['signal']} -> {e['to']}" for e in inc.get("evidence", [])[:2]) or inc["title"],
                "steps": [
                    {"title": f"Verify origin on {svc_name}", "detail": inc.get("answers", {}).get("incident_correlation", inc["cause"]), "command": f"GET {config.SERVICE_BY_ID[inc['origin']]['url']}/metrics"},
                    {"title": "Apply verified remediation", "detail": inc["fix"], "command": cmd or None},
                    {"title": "Confirm recovery", "detail": "Verify 3 consecutive healthy 15s scrapes inside SLO.", "command": f"GET {config.SERVICE_BY_ID[inc['origin']]['url']}/health"},
                ],
                "diff": [{"op": "add", "text": diff_note}],
            }
        )
        self.engine.bus.publish("runbook", rb)
        return rb
