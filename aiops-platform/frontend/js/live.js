/* Live SSE Client (/api/stream) + REST Actions (Approve, Wrong Cause, Model Promote, Runbook, Trigger, View PDF). */
App.live = (() => {
  let es = null;
  let connected = false;
  let syncTimer = null;

  const api = async (path, opts = {}) => {
    const r = await fetch(path, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.detail || data.error || `HTTP ${r.status}`);
    return data;
  };

  const fetchState = async () => {
    const data = await api("/api/state");
    App.data = data;
    return data;
  };

  const scheduleSoftRefresh = () => {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      try {
        await fetchState();
        if (App.refreshLiveUI) App.refreshLiveUI();
      } catch { /* retry on next scrape */ }
    }, 220);
  };

  const connect = () => {
    if (es) es.close();
    es = new EventSource("/api/stream");
    es.addEventListener("connected", () => {
      connected = true;
      if (App.notify) App.notify.setLive(true);
      if (App.refreshChrome) App.refreshChrome();
    });
    es.onerror = () => {
      connected = false;
      if (App.notify) App.notify.setLive(false);
      if (App.refreshChrome) App.refreshChrome();
    };
    es.addEventListener("tick", () => {
      connected = true;
      if (App.notify) App.notify.setLive(true);
      scheduleSoftRefresh();
    });
    es.addEventListener("incident", (e) => {
      const inc = JSON.parse(e.data);
      if (App.notify) App.notify.push({ t: inc.updated_at || inc.started, emergency: true, tone: inc.severity === "SEV1" ? "critical" : "high", svcs: inc.services, title: `${inc.id}: ${inc.title}`, meta: `${inc.status}. ${inc.cause}`, action: "open-incident", id: inc.id, kind: "Incident" });
      scheduleSoftRefresh();
    });
    es.addEventListener("proposal", (e) => {
      const inc = JSON.parse(e.data);
      if (App.notify) App.notify.push({ t: inc.updated_at, emergency: true, tone: "ai", svcs: inc.services, title: `Approval needed: ${inc.id}`, meta: inc.fix, action: "open-incident", id: inc.id, kind: "AI Proposal" });
      scheduleSoftRefresh();
    });
    es.addEventListener("action", () => scheduleSoftRefresh());
    es.addEventListener("resolved", (e) => {
      const inc = JSON.parse(e.data);
      if (App.notify) App.notify.push({ t: inc.resolved, emergency: false, tone: "ok", svcs: inc.services, title: `${inc.id} resolved`, meta: `Verified in ${inc.mttr_min} min`, action: "open-incident", id: inc.id, kind: "Resolved" });
      scheduleSoftRefresh();
    });
    es.addEventListener("change", (e) => {
      const c = JSON.parse(e.data);
      if (App.notify) App.notify.push({ t: c.ts, emergency: !!c.doc_notice, tone: c.doc_notice ? "warning" : "info", svcs: [c.service_id], title: `${c.id}: ${c.title}`, meta: c.doc_notice || c.detail, action: "open-change", id: c.id, kind: c.doc_notice ? "Doc Notice" : "Change" });
      scheduleSoftRefresh();
    });
    es.addEventListener("runbook", (e) => {
      const rb = JSON.parse(e.data);
      if (App.notify) App.notify.push({ t: rb.updated, emergency: rb.status === "Draft", tone: "ai", svcs: [rb.service_id], title: `${rb.id}: ${rb.title}`, meta: `Status: ${rb.status}`, action: "open-runbook", id: rb.id, kind: "Runbook" });
      scheduleSoftRefresh();
    });
    es.addEventListener("agent_step", (e) => {
      const st = JSON.parse(e.data);
      if (App.data) App.data.orchestration = st;
      if (App.orch && App.orch.applyLive) App.orch.applyLive(st);
    });
  };

  return {
    api,
    fetchState,
    connect,
    get connected() { return connected; },
    async approveIncident(id, actionId) {
      const res = await api(`/api/incidents/${encodeURIComponent(id)}/approve`, { method: "POST", body: JSON.stringify({ action_id: actionId || null, approver: "engineer" }) });
      App.toast(`Approved ${res.action_id} — verifying 3 healthy scrapes`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      if (App.drawer.isOpen) App.openIncident(id);
      return res;
    },
    async rejectIncident(id, actualCause, actualFix) {
      await api(`/api/incidents/${encodeURIComponent(id)}/reject`, { method: "POST", body: JSON.stringify({ actual_cause: actualCause, actual_fix: actualFix || "", reviewer: "engineer" }) });
      App.toast("Saved human correction to SQLite feedback store");
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      if (App.drawer.isOpen) App.openIncident(id);
    },
    async declineIncident(id, reason) {
      const res = await api(`/api/incidents/${encodeURIComponent(id)}/decline`, { method: "POST", body: JSON.stringify({ reason, reviewer: "engineer" }) });
      App.toast(`${id} rejected and removed from Needs attention`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      if (App.drawer.isOpen) App.openIncident(id);
      return res;
    },
    async approveRunbook(id) {
      await api(`/api/runbooks/${encodeURIComponent(id)}/approve`, { method: "POST" });
      App.toast(`${id} approved`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      if (App.drawer.isOpen) App.openRunbook(id);
    },
    async dismissRunbook(id) {
      await api(`/api/runbooks/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
      App.toast(`${id} dismissed`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      if (App.drawer.isOpen) App.openRunbook(id);
    },
    async modelAction(action, version) {
      await api("/api/models/action", { method: "POST", body: JSON.stringify({ action, version, actor: "engineer" }) });
      App.toast(`Model ${action} ${version || ""} applied live on :8003`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
    },
    async triggerPreset(preset) {
      const res = await api("/api/sim/trigger", { method: "POST", body: JSON.stringify({ preset }) });
      App.toast(res.message || `Triggered ${preset} on ${res.service}`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
    },
    async generatePdf(opts = {}) {
      const res = await api("/api/reports/generate", { method: "POST", body: JSON.stringify(opts) });
      App.toast(`PDF ready (${res.pages} pages), opening it now`);
      window.open(res.url, "_blank");
      return res;
    },
    async setScrapeInterval(seconds) {
      const res = await api("/api/settings/scrape-interval", { method: "POST", body: JSON.stringify({ interval_sec: Number(seconds) }) });
      App.toast(`Live updates set to ${Math.round(res.scrape_interval_sec)}s`);
      await fetchState();
      if (App.refreshLiveUI) App.refreshLiveUI(true);
      return res;
    },
  };
})();
