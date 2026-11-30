# AIOps ML

A live AIOps platform that watches three independent applications, detects incidents, finds the likely cause, and fixes them with human approval. Built with **LangChain**, **LangGraph**, **FastAPI**, **SQLite** and **Server-Sent Events**, using any OpenAI-compatible LLM (OpenAI or Claude).

## Introduction

<a href="docs/screenshots/overview.png"><img src="docs/screenshots/overview.png" alt="AIOps architecture and live LangGraph incident workflow"></a>

<table>
  <tr>
    <td align="center">
      <a href="docs/screenshots/overview-resolved.png"><img src="docs/screenshots/overview-resolved.png" width="140" alt="Dashboard with resolved incidents and service metrics"></a><br>
      <sub>Overview</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/overview-needs-attention.png"><img src="docs/screenshots/overview-needs-attention.png" width="140" alt="Dashboard highlighting an incident that needs attention"></a><br>
      <sub>Needs attention</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/incidents.png"><img src="docs/screenshots/incidents.png" width="140" alt="Incident timeline and list across the monitored services"></a><br>
      <sub>Incidents</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/orchestration.png"><img src="docs/screenshots/orchestration.png" width="140" alt="LangGraph agent workflow and incident replay"></a><br>
      <sub>Orchestration</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="docs/screenshots/models.png"><img src="docs/screenshots/models.png" width="140" alt="Model quality, drift metrics, and the video tracking pipeline"></a><br>
      <sub>Models</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/assistant-query.png"><img src="docs/screenshots/assistant-query.png" width="140" alt="AIOps Assistant query for MLOps CPU and latency details"></a><br>
      <sub>Assistant query</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/assistant-response.png"><img src="docs/screenshots/assistant-response.png" width="140" alt="AIOps Assistant response about inference performance and service health"></a><br>
      <sub>Assistant reply</sub>
    </td>
    <td align="center">
      <a href="docs/screenshots/vision-detector.png"><img src="docs/screenshots/vision-detector.png" width="140" alt="Vision app showing a detected person and inference timings"></a><br>
      <sub>Vision detector</sub>
    </td>
  </tr>
</table>

### Sample incident reports

The AIOps Assistant generated both PDFs for the same MLOps incident (`INC-1008`).

- [Rollback action report (PDF)](docs/reports/inc-1008-action-report.pdf) covers the approved rollback, live telemetry, and the assistant Q&A while recovery was being verified.
- [Verified resolution report (PDF)](docs/reports/inc-1008-resolution-report.pdf) shows the restored service, verification checks, and final incident timeline.

## How it works

1. **Detect:** every 15 seconds by default the platform scrapes each service and flags anomalies (z-score, SLO breaches, model drift).
2. **Correlate:** agents group related alerts, then score recent deploys, model switches and Git commits to find the likely cause. A change is only blamed above a `0.45` score.
3. **Propose:** an LLM writes a short summary and a recommended fix, such as rolling back a model.
4. **Approve:** an engineer approves or rejects the fix in the dashboard.
5. **Fix and verify:** an allowlisted action runs against the service, then recovery is checked with fresh scrapes.
6. **Learn:** verified recoveries become draft runbooks.

## Services

| Port | App | Stack |
| :--- | :--- | :--- |
| `8000` | `aiops-platform`: dashboard, agents, API | Python, FastAPI, LangGraph, SQLite |
| `8001` | `apps/web-frontend`: live camera UI | Node.js 22 |
| `8002` | `apps/backend-api`: tracking API | Python, FastAPI |
| `8003` | `apps/mlops-inference`: YOLOv8n video tracking pipeline | Python, FastAPI, Ultralytics |

The three apps share no code with the platform and talk to it only over HTTP.

## Quick start

Requires Python 3.11+, [uv](https://docs.astral.sh/uv/) and Node.js 22. Works on Windows, macOS and Linux.

```bash
git clone https://github.com/JANNATHA-MANISH/AIOps.git
cd AIOps
cp sample.env .env      # then set LLM_API_KEY in .env
uv sync
uv run python start_all.py
```

Open **http://127.0.0.1:8000**. Press `Ctrl+C` to stop all four services.

## Configuration

Settings live in `.env` (copied from `sample.env`, never committed).

| Variable | Purpose |
| :--- | :--- |
| `LLM_API_KEY` | API key for the LLM provider |
| `LLM_BASE_URL` | OpenAI-compatible endpoint. Default `https://api.openai.com/v1` |
| `LLM_MODEL` | Model name. Default `gpt-6-luna` |
| `*_PORT`, `*_URL` | Ports and addresses of the four services |

To use Claude, set `LLM_BASE_URL=https://api.anthropic.com/v1` and `LLM_MODEL=claude-haiku-5-5`. Without a valid key the platform still runs and answers from its own data, without LLM summaries.

## Dashboard

- **Overview:** availability, error budget, time to detect and restore.
- **Orchestration:** the agent workflow diagram, with a replay for any incident.
- **Services:** golden signals, logs and 7-day history per service.
- **Incidents:** timeline, evidence, ranked suspect changes, and the problem, proposed fix, action and result.
- **Changes and Deployments:** every change and rollout, linked to incidents.
- **Models:** quality, drift, release history and thresholds for the inference model.
- **Agents and Runbooks:** each agent's role, and runbooks drafted from fixed incidents.

An assistant chat supports slash commands such as `/frontend`, `/backend`, `/mlops`, `/incidents`, `/changes` and `/pdf`. Any incident or service can be exported with **View PDF**.

## Try a failure

Inject a fault and watch the agents respond:

```bash
curl -X POST http://127.0.0.1:8000/api/sim/trigger \
  -H "Content-Type: application/json" -d '{"preset": "bad_model_promote"}'
```

Presets: `bad_api_deploy`, `bad_frontend_bundle`, `bad_model_promote`, `camera_drift`, `reid_branch_slow`, `gpu_contention`, `oom_memory_cut`. Use `clear_all` to reset.

## Project layout

```
aiops-platform/   dashboard, API, agents, database
apps/             the three monitored applications
hooks/            optional git post-commit hook
start_all.py      starts all four services
sample.env        configuration template
```

Runtime data (`data/`) and logs (`logs/`) are created on first run and are not committed.

**Optional:** copy `hooks/post-commit` to `.git/hooks/post-commit` so each commit is sent to the platform for change correlation.
