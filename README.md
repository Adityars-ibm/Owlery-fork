# Owlery

A simple, local-first workspace for running persistent AI coding agents across isolated **Task Rooms** — powered by the local `bob` CLI, SQLite, and React, with zero auth walls or bloat.

![Owlery Project Board](docs/project-board.png)

## Prerequisites

- **Node.js `22.15+`** (uses built-in `node:sqlite` and `--experimental-strip-types`)
- **Bob CLI (`bob`)** installed and signed in (`bob --version`)
- **Git** (optional, for isolated `builder` worktrees)
- **GitHub CLI (`gh`)** (optional, for `builder` to push and open draft PRs)

## Quick Start

```bash
git clone https://github.com/Owlery-harness/Owlery.git
cd Owlery
npm install
npm start
```

This starts both services on localhost (no `.env` file required):
- **Web UI:** `http://127.0.0.1:5173`
- **API server:** `http://127.0.0.1:8787` (proxied at `/api` by Vite with SSE streaming)

### First 60 Seconds
1. Open `http://127.0.0.1:5173` and click **+ Add** under **Projects**.
2. Pick a local repo using the native macOS **Finder** button or the inline **Browse** folder finder (with `.git` repo badges and search).
3. Leave **Include starter team** checked to automatically create the 4 specialist agents: **Researcher**, **Architect**, **Builder**, and **Reviewer** (every Task Room already has a built-in zero-tool **Task Orchestrator**).
4. Selecting a project opens the **Project Board** — click **+ New Task** or pick an item straight from **GitHub Queue** to open a dedicated Task Room.
5. Pick one of the starter chips (**Review a PR**, **Research & Spec**, **Fix a bug**) or just describe what you want — **no `@mention` needed** — and press **Enter** to send (`Shift+Enter` for a new line).

## How Owlery Works

### Project Board & GitHub Queue
Each project opens to a 4-column Kanban **Project Board** so you can triage incoming work alongside active Task Rooms:
- **GitHub Queue** — auto-syncs your assigned open issues (`assignee: @me`) and review-requested PRs with **All / Issues / PRs** filter pills, automatic **linked-PR detection** when starting an issue, and a **"Done in Owlery"** reopen banner. Configure the **GitHub Queue Limit** (`10–200`, default `50`) in **Project Settings**.
- **Needs You** — surfaces open tasks with pending approvals, unaddressed PR comments, failing CI, or `CHANGES_REQUESTED`, sorted by urgency.
- **In Progress** — shows open tasks (actively running first) with live agent activity pills, workflow progress, PR/CI pills, and spend vs. cost ceiling.
- **Done** — completed tasks sorted by recency with PR/CI pills and total spend.

**PR & Inline Comment Tracking:** Owlery merges conversation comments, reviews, and inline diff review comments while filtering out your own GitHub username. Unaddressed comments appear on the board with **Address** / **Dismiss** actions (opening a Task Room auto-marks them seen), and CI-failure alerts are deferred while checks are still pending or a task worker is actively running.

### Task-First Chat Rooms
Every piece of work lives in its own **Task Room** in the left sidebar — strictly isolated by `(project_id, task_id)` so unrelated tasks and projects never mix:

![Owlery Task Room](docs/chat-room.png)
- **Chat** — user-readable conversation with the built-in **Task Orchestrator** (your messages aligned right, Orchestrator replies and completion summaries aligned left, system/approval notices centered, formatted Markdown).
- **Agent Chat** — internal delegations and specialist worker outputs (kept out of **User Chat** so it stays concise).
- **Workflows** — dedicated workflow runner (`TaskWorkflowsTab.tsx`) with an interactive visual step flowchart, live step status/attempts, gate controls, and multi-workflow run history per task.
- **Artifacts** — task-scoped deliverables (`TaskArtifactsTab.tsx`) created by agents via `owlery artifact create` or passively captured from Bob's `create_html_artifact` `stream-json` events, with an inline preview pane, **Open in Browser** new-tab view, download (`?download=1`), and delete.
- **Task Memory** — structured task-scoped working memory (curated Orchestrator keys and `worker:<agent>:latest` reports), with inline create/edit/delete controls.
- **Needs You** — pending approvals and guardrail cards for this task (with amber badge counts).
- **Runs** — execution history for both **Orchestrator** and specialist workers, including prompts, parsed action lists/outputs, per-delegation turn/cost overrides, errors, durations, and incremental costs.

The Task Room header shows live status, **total task cost** against the configurable **cost ceiling** (`$20.00` default, with an **Unlimited** toggle), branch/worktree/Draft PR links, attached Bob sessions (including an **Orchestrator session reset** button), and **Complete & Offboard** (retires sessions, clears pending notices, removes the local worktree while keeping the branch/PR, and optionally saves a summary into Project Memory).

### Built-in Zero-Tool Task Orchestrator
- Every message you post in an open Task Room routes directly to that task's built-in **Task Orchestrator** — no `@mentions` required. (Project Rooms without a `task_id` keep direct `@mention` dispatch.)
- The Orchestrator runs on a persistent Bob session per task (`tasks.orchestrator_session_id`, rotated every 20 turns) with **all built-in tool groups disabled**, `--disable-mcp`, `--disable-subagents`, `--max-turns 1`, and a runtime `tool_use` kill-guard so it can only coordinate and never execute workspace work.
- It drains pending FIFO notices (`user_message`, `worker_finished`, `workflow_gate`, `workflow_completed`, `approval_decided`) in chronological batches and returns strict typed JSON `actions[]`: `update_task_memory`, `delegate` (parallel fan-out with atomic budget reservation), `delegate_ephemeral` (spawns a temporary, zero-context one-off worker in the task workspace with no saved agent/session/memory record), `cancel` (awaits worker exit before re-delegating), `wait`, `reply_user`, `ask_user`, `complete`, and workflow actions (`workflow_start`, `workflow_resume`, `workflow_advance`, `workflow_send_back`, `workflow_complete`, `workflow_pause`).
- Guardrails pause automated dispatch and open a deduplicated **Needs You** card when a task hits its **budget ceiling** (`guardrail_budget`: raise ceiling or switch to **Unlimited**) or the default **12 consecutive automated wakes** without user input (`guardrail_wakes`: approve to reset to `0`). Rejecting a guardrail keeps dispatch paused.

### Saved Workflows & Orchestrator Gates
- Attach reusable pipelines (e.g., *Feature End-to-End*, *Bug Fix Pipeline*, ***PR Review*** [1-step read-only review for others' PRs], ***Address PR Comments*** [3-step triage → approval → builder fix → reviewer verify for your own PRs]) or custom workflows to a Task Room, and monitor or inspect them in the **Workflows** tab's visual step flowchart and multi-workflow run history.
- The Orchestrator can also attach and launch saved workflows directly via `workflow_start` (or resume paused runs via `workflow_resume`) when a user request fits a configured pipeline.
- Step gates support **`auto`** (server advances deterministically while enforcing budgets), **`approval`** (pauses for you in **Needs You**), and **`orchestrator`** (wakes the built-in Task Orchestrator at the gate and optional **Final Orchestrator Review**).
- User messages sent while a workflow is active — including while **`waiting_approval`** — wake the Orchestrator immediately on its own serial lane so you can steer, advance, send back, or pause mid-run.
- While a workflow is **`waiting_approval`** or **`paused`**, the Orchestrator can also issue side-channel `delegate` / `delegate_ephemeral` actions for off-pipeline questions or investigations without altering workflow state (`complete` remains blocked during `waiting_approval`, and workflow transitions stay restricted to user triggers).
- When a workflow completes with **Final Orchestrator Review** turned off, Owlery automatically wakes the Orchestrator once (`workflow_completed`) to post a concise summary in **User Chat**.

### Task Artifacts
- Agents can publish rich visual deliverables (HTML reports, diagrams, SVGs, Markdown docs, PNG/JPEG/WebP images, PDFs) directly to a Task Room's **Artifacts** tab via `owlery artifact create "<title>" --file <path>` (up to 5 MB), and Owlery also passively captures native Bob `create_html_artifact` `tool_use`/`tool_result` events from `stream-json`.
- **Internal Preview & External Browser View:** Click any artifact to preview it inline inside the tab (strict `<iframe sandbox="">` for HTML/SVG, `<Markdown />` for Markdown, `<img>` for raster images, `<iframe>` for PDF, `<pre>` for plain text/JSON), open it in a new browser tab via **Open in Browser**, download it via `?download=1` (`Content-Disposition: attachment`), or delete it.
- `/api/tasks/:taskId/artifacts/:id/view` serves raw content with `X-Content-Type-Options: nosniff` and enforces a strict sandbox CSP (`sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;`) on `text/html` and `image/svg+xml`.

### Persistent Per-Task Bob Sessions & Live Activity
- Each `(task, agent)` pair keeps its own **`bob_session_id`** in `task_sessions`, so agents resume the right conversation (`bob run --resume <task-id>`) and can run **different tasks in parallel** without context pollution.
- Resumed worker sessions track raw cumulative Bob spend (`task_sessions.cumulative_cost_usd`) to apply cost-offset `--max-cost` caps safely while storing **incremental** per-run cost in `runs.cost_usd`.
- Resumed runs only send **delta messages** since that agent's last run (with strict char budgets and trigger deduplication); fresh runs stay compact and fall back automatically if a resumed session fails.
- Runs stream via `bob run --format stream-json`, displaying live tool activity (`Reading ...`, `Editing ...`, `Running: ...`, `Writing response…`) right inside the working pill with an inline **Cancel (`×`)** button. Orchestrator JSON streams are suppressed from live chat bubbles.
- Strict result validation catches `--max-cost` early stops, echoed prompts, and raw tool-output dumps so they never leak into chat.

### Lazy Per-Task Git Worktrees, Setup Hooks & PR Hydration
- All specialist workers lazily receive an isolated per-task worktree under `~/.owlery/worktrees/<repo>/<slug>-<id>` when they run on a task without one.
- **Worktree Setup Hook:** Configure an optional per-project `worktree_setup_command` in **Project Settings** (`src/ProjectSettings.tsx`) to automatically bootstrap newly created worktrees (e.g. installing dependencies or linking `.env` files).
- **Server-Side PR Hydration & Sync:** For tasks linked to a PR, Owlery hydrates PR metadata, CI check status, reviews, and inline comments server-side (`## PR Snapshot` on fresh runs, delta updates on resumed runs), verifies local worktree sync/dirty state against `headRefOid`, and keeps detached read-only PR worktrees (`origin/<branch>` or `refs/pull/<num>/head`) fast-forwarded cleanly before worker runs.
- If a target branch is already checked out elsewhere, Owlery falls back to an `owlery/<slug>-<id>` branch.
- `builder` has Bob subagents enabled for parallelizable subtasks and is instructed to commit, push, and open a **draft PR** (`gh pr create --draft`). Any GitHub PR URL or `PR #N` reference in its reply is auto-captured onto the Task Room header.
- Offboarding a task warns you before removing the local worktree if it has uncommitted changes or unpushed commits.

### Needs You Approval Inbox
The Task Orchestrator and specialist workers can pause for your input by submitting a brief to **Needs You** (via `ask_user` or `owlery ask`), and guardrails automatically create deduplicated approval cards:

![Owlery Needs You Inbox](docs/needs-you.png)

- **Standard approvals** — in Task Rooms, approving or sending back feedback routes to the Task Orchestrator (`approval_decided`). In Project Rooms, **Approve & Continue** wakes `--next <agent>`.
- **Workflow step approvals** — support **Approve & Continue**, **Skip Step**, **Send Back to Revise** (requires a feedback note), and **Dismiss** (pauses the workflow without re-running the worker). Manual workflow transitions auto-resolve stale pending workflow approvals.
- **Batch approval** — **Approve All (N)** approves multiple pending approvals at once while automatically excluding `guardrail_budget` cards.
- **Budget guardrail (`guardrail_budget`)** — raise the task cost ceiling above current spend or toggle **Unlimited** to resume.
- **Wake guardrail (`guardrail_wakes`)** — **Approve & Continue** resets `consecutive_wakes` to `0` and resumes draining pending notices.
- **Reject / Dismiss** — on guardrails, **Reject** keeps dispatch paused without waking the Orchestrator; on standard approvals, **Dismiss** closes quietly without waking the Orchestrator.

### User Profile & Relay Registration
- Click **Profile** in the sidebar footer to open the **User Profile** modal (`@handle` is shown when connected, or **Set up** when unregistered).
- **Create Profile** registers a handle and display name with a central relay server (`POST /v1/register`), while **Use Existing Token** verifies an existing bearer token (`GET /v1/me`).
- Connected profiles support inline **Display Name** edits, **Test Connection**, and **Disconnect Relay** (with inline confirmation).
- Relay credentials are stored atomically in `~/.owlery/profile.json` (`0600` file, `0700` dir) — never in `owlery.sqlite` and never echoed back to the frontend. Your local `bob` CLI authentication stays strictly local (no Bob API key required).

### Project, Agent & Task Memory
Memories are stored in SQLite across three distinct scopes:
- **Task Memory (Per-Task Working Memory)** — isolated to a single Task Room (`task_memories`). Captures curated Orchestrator state plus automatic `worker:<agent>:latest` reports (`## Report` section extraction) and is viewable/editable in the **Task Memory** tab.
- **Project Memory (Shared)** — compact key previews are indexed into worker prompts (architecture decisions, repo touchpoints, conventions), with full entries fetched on demand via `owlery memory list|get|search`.
- **Agent Memory (Private)** — scoped to a single agent on that project (role-specific patterns and gotchas).

### Notification Center, Desktop Alerts, Theme & Profile
- **In-App Notification Center (`src/NotificationCenter.tsx`):** Persistent notifications stored in SQLite (`/api/notifications/*`) track PR events, approvals, and completed/failed runs with unread badge counts, mark-read/dismiss/clear controls, and one-click jump-to-tab navigation.
- Use the sidebar footer to check **Profile** status, reconnect **SSE Stream**, inspect **Bob CLI** availability, enable native browser **Alerts** (for **Needs You** approvals and completed/failed runs when the tab is in the background), and cycle **Theme** (**System / Dark / Light**).
- In **Task Rooms**, all user messages in **User Chat** route directly to the built-in Task Orchestrator (no `@mention` tagging needed), while **Agent Chat** displays internal specialist delegations and reports. In **Project Rooms** (no task attached), `@mentions` ignore code blocks, inline backticks, and email addresses.

## Starter Team Profiles

The starter team creates **4 specialist workers** (task coordination and workflow supervision are handled by the built-in zero-tool **Task Orchestrator**, so there is no separate `lead` agent):

| Agent | Subscriptions | Default Max Turns | Role |
| --- | --- | --- | --- |
| `researcher` | `research`, `investigate` | `40` | Explores repos/docs (MCP enabled), saves findings/notes, ends with `## Report` for the Orchestrator |
| `architect` | `design`, `architecture`, `spec` | `35` | Writes modular specs/designs, saves shared decisions, ends with `## Report` for the Orchestrator |
| `builder` | `task`, `bug`, `implement` | `50` | Works in an isolated git worktree with subagents enabled, runs tests, commits/pushes, opens draft PRs, ends with `## Report` |
| `reviewer` | `review-requested`, `pr-ready` | `35` | Posts structured Markdown PR reviews (Verdict, What Changed, Findings, Tests & Edge Cases, `## Report`) |

## `owlery` CLI Helper

When Owlery invokes a specialist worker, it injects `OWLERY_API_URL`, `OWLERY_PROJECT_ID`, `OWLERY_AGENT_ID`, `OWLERY_AGENT_NAME`, `OWLERY_TASK_ID`, `OWLERY_RUN_ID`, and `OWLERY_HOP_COUNT`, and adds `owlery` to `PATH` via a private `0700` shim directory (`~/.owlery/bin`; the zero-tool Task Orchestrator does not invoke `owlery`):

```bash
# Post to the User Board or Agent Board (auto-scoped to the active task)
owlery post "Concise summary for the user" --board user
owlery post "Draft PR ready: https://github.com/org/repo/pull/42" --board agents --event review-requested

# Save private agent memory (default), shared project memory (--shared), or task-scoped working memory (--task-memory)
owlery remember fragile-area "Parser assumes UTF-8 input"
owlery remember conventions "Run npm test before committing" --shared
owlery remember oauth-findings "Safari cookie SameSite mismatch" --task-memory

# Query project/agent memory on demand
owlery memory list [--shared|--mine|--all]
owlery memory get "conventions" --shared
owlery memory search "sqlite" --all

# Publish a task-scoped artifact to the Task Room's Artifacts tab
owlery artifact create "Architecture Overview" --file ./overview.html --description "High-level component diagram"
owlery artifact create "Inline Summary" --html "<h1>Summary</h1><p>Done.</p>"

# Request user approval in Needs You (supports inline brief or --brief-file <path>)
owlery ask "Approve caching spec" "Brief summary and trade-offs..." \
  --next architect \
  --next-prompt "Start writing the OpenSpec based on the approved research brief." \
  --event spec
owlery ask "Approve migration plan" --brief-file ./plan.md

# Inspect attached workflow state (read-only; transitions are controlled by the Task Orchestrator)
owlery workflow status
```

## Scripts

| Command | Description |
| --- | --- |
| `npm start` | Start API server (`127.0.0.1:8787`) and Vite UI (`127.0.0.1:5173`) |
| `npm run dev` | Start only the Vite frontend dev server |
| `npm run server` | Start only the API server |
| `npm run build` | Type-check frontend (`tsc --noEmit`) and build with Vite |
| `npm run typecheck:server` | Type-check `server/` with `tsconfig.server.json` |
| `npm test` | Run unit and E2E tests (`node --experimental-strip-types --test tests/*.test.mjs`) |

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `OWLERY_DB_PATH` | `owlery.sqlite` | Path to the SQLite database file |
| `PORT` / `OWLERY_PORT` | `8787` | Port for the API server |
| `OWLERY_MAX_HOPS` | `5` | Maximum automated message handoff hops before the loop guard stops dispatch |
| `OWLERY_BOB_BIN` | `bob` | Path or binary name for the `bob` CLI |
| `OWLERY_WORKTREE_ROOT` | `~/.owlery/worktrees` | Root directory for per-task git worktrees |
| `OWLERY_PROFILE_PATH` | `~/.owlery/profile.json` | Path to the private (`0600`) user profile and relay credential file |
| `OWLERY_RELAY_URL` | *(unset)* | Optional env-locked relay server URL override |
| `OWLERY_RELAY_TOKEN` | *(unset)* | Optional env-locked relay bearer token override |
| `OWLERY_CLI_TIMEOUT_MS` | `30000` | HTTP request timeout (ms) for `owlery` CLI helper calls |
