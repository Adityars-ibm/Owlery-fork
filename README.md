# Owlery

A simple, local-first control plane for running persistent native `bob` coding sessions across isolated **Task Rooms** — powered by the local `bob` CLI, SQLite, and React, with zero auth walls or bloat.

![Owlery Project Board](docs/project-board.png)

## Prerequisites

- **Node.js `22.15+`** (uses built-in `node:sqlite` and `--experimental-strip-types`)
- **Bob CLI (`bob`)** installed and signed in (`bob --version`)
- **Git** (optional, for isolated per-task worktrees)
- **GitHub CLI (`gh`)** (optional, for pushing branches and opening draft PRs)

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
3. Leave **Include starter team** checked to automatically create the 2 starter agents: **Engineer** (primary full-tool session with native Bob subagents) and **Reviewer** (fresh-eyes read-only PR/diff reviewer).
4. Selecting a project opens the **Project Board** — click **+ New Task** or pick an item straight from **GitHub Queue** to open a dedicated Task Room.
5. Just describe what you want — **no `@mention` needed** — and press **Enter** to send directly to the task's `engineer` session (use `@reviewer` whenever you want an independent review).

## How Owlery Works

### Thin Control Plane over Native `bob` Sessions
Owlery is a thin control plane where each Task Room talks directly to a persistent native `bob` session per `(task_id, agent_id)`:
- **Untagged messages** in an open Task Room route directly to the primary `engineer` session (falling back to `builder`, then the first non-paused project agent).
- **Explicit `@mentions`** (e.g. `@reviewer`) route directly to those agents on the task (ignoring code blocks, inline backticks, and email addresses). The composer includes `@` autocomplete, clickable `@agent` pills, and a live **Routed to:** indicator that updates as you type.
- **Native Bob subagents** are enabled for `engineer` (and `builder` for backward compatibility) so the agent handles planning and parallelizable subtasks natively inside Bob. Read-only roles like `reviewer` keep subagents disabled.
- All replies and live `run.delta` / `run.activity` stream directly to the Task Room **Chat**.
- **Interrupt & Send** (or `interrupt: true` on `POST /api/projects/:id/messages`) cancels an active run before sending a follow-up message.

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
- **Chat** — direct conversation with the task's `engineer` session (or any `@mentioned` agent), with live streaming responses, formatted Markdown, and inline tool activity.
- **Workflows** — dedicated workflow runner (`TaskWorkflowsTab.tsx`) with an interactive visual step flowchart, live step status/attempts, deterministic gate controls, and multi-workflow run history per task.
- **Artifacts** — task-scoped deliverables (`TaskArtifactsTab.tsx`) created by agents via `owlery artifact create` or passively captured from Bob's `create_html_artifact` `stream-json` events, with an inline preview pane, **Open in Browser** new-tab view, download (`?download=1`), and delete.
- **Needs You** — pending `owlery ask` approvals and `guardrail_budget` cards for this task (with amber badge counts).
- **Runs** — execution history for task agents, including prompts, outputs, errors, durations, and incremental costs.

The Task Room header shows live status, **total task cost** against the configurable **cost ceiling** (`$20.00` default, with an **Unlimited** toggle), branch/worktree/Draft PR links, attached Bob sessions, and **Complete & Offboard** (retires sessions, removes the local worktree while keeping the branch/PR, and optionally saves a summary into Project Memory).

### Deterministic Workflows (`auto` / `approval`)
- Attach reusable pipelines or custom workflows to a Task Room, and monitor or inspect them in the **Workflows** tab's visual step flowchart and multi-workflow run history.
- Built-in workflow templates use the `engineer` + `reviewer` starter team:
  - **Feature End-to-End** — `engineer` (research + plan) `[approval]` → `engineer` (implement + tests + draft PR) `[auto]` → `reviewer` (independent review) `[approval]`
  - **Bug Fix Pipeline** — `engineer` (root cause + minimal fix + tests) `[auto]` → `reviewer` (verify fix) `[auto]`
  - **PR Review** — `reviewer` (read-only PR review) `[auto]`
  - **Address PR Comments** — `engineer` (triage comments + fix plan) `[approval]` → `engineer` (apply approved fixes + push) `[auto]`
- Step gates are strictly deterministic: **`auto`** (advances immediately while enforcing task budgets) or **`approval`** (pauses in **Needs You** for your decision).
- Consecutive steps assigned to the same agent (e.g. `engineer` plan `[approval]` → `engineer` implement `[auto]`) automatically resume the same `(task_id, agent_id)` Bob session with full context intact.
- **Zero-context ephemeral steps (`ephemeral: true`):** Any step can run as a one-off, zero-context `bob` session (no saved `agents` row required, no `task_sessions` read/written, no prior chat history or memories injected, optional custom `role_prompt`) while still using the task's git worktree, enforcing `tasks.max_cost_usd`, and streaming results straight to **Chat**. Normal agent steps also support `fresh_session: true` to skip resuming/overwriting `task_sessions`.
- **Agent-proposed workflows (`workflow_proposal`):** Agents can inspect saved workflows (`owlery workflow list`) and propose a template or tailored workflow (`owlery workflow propose`) for your approval in **Needs You**. Proposals are created `idle` and only start after you click **Approve & Start Workflow** (rejecting discards the `idle` proposal and optionally sends feedback back to the proposing agent).
- When a workflow completes, Owlery posts a clean completion notice directly in **Chat**.

### Task Artifacts
- Agents can publish rich visual deliverables (HTML reports, diagrams, SVGs, Markdown docs, PNG/JPEG/WebP images, PDFs) directly to a Task Room's **Artifacts** tab via `owlery artifact create "<title>" --file <path>` (up to 5 MB), and Owlery also passively captures native Bob `create_html_artifact` `tool_use`/`tool_result` events from `stream-json`.
- **Internal Preview & External Browser View:** Click any artifact to preview it inline inside the tab (strict `<iframe sandbox="">` for HTML/SVG, `<Markdown />` for Markdown, `<img>` for raster images, `<iframe>` for PDF, `<pre>` for plain text/JSON), open it in a new browser tab via **Open in Browser**, download it via `?download=1` (`Content-Disposition: attachment`), or delete it.
- `/api/tasks/:taskId/artifacts/:id/view` serves raw content with `X-Content-Type-Options: nosniff` and enforces a strict sandbox CSP (`sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;`) on `text/html` and `image/svg+xml`.

### Persistent Per-Task Bob Sessions & Live Activity
- Each `(task, agent)` pair keeps its own **`bob_session_id`** in `task_sessions`, so agents resume the right conversation (`bob run --resume <task-id>`) and can run **different tasks in parallel** without context pollution.
- Resumed sessions track raw cumulative Bob spend (`task_sessions.cumulative_cost_usd`) to apply cost-offset `--max-cost` caps safely while storing **incremental** per-run cost in `runs.cost_usd`.
- Resumed runs send **delta messages** since that agent's last run (with strict char budgets and trigger deduplication); fresh runs stay compact and fall back automatically if a resumed session fails.
- Runs stream via `bob run --format stream-json`, displaying live tool activity (`Reading ...`, `Editing ...`, `Running: ...`, `Writing response…`) right inside the working pill with an inline **Cancel (`×`)** button.
- Strict result validation catches `--max-cost` early stops, echoed prompts, and raw tool-output dumps so they never leak into chat.

### Lazy Per-Task Git Worktrees, Setup Hooks & PR Hydration
- Agents lazily receive an isolated per-task worktree under `~/.owlery/worktrees/<repo>/<slug>-<id>` when they run on a task without one.
- **Worktree Setup Hook:** Configure an optional per-project `worktree_setup_command` in **Project Settings** (`src/ProjectSettings.tsx`) to automatically bootstrap newly created worktrees (e.g. installing dependencies or linking `.env` files).
- **Server-Side PR Hydration & Sync:** For tasks linked to a PR, Owlery hydrates PR metadata, CI check status, reviews, and inline comments server-side (`## PR Snapshot` on fresh runs, delta updates on resumed runs), verifies local worktree sync/dirty state against `headRefOid`, and keeps detached read-only PR worktrees (`origin/<branch>` or `refs/pull/<num>/head`) fast-forwarded cleanly before runs.
- If a target branch is already checked out elsewhere, Owlery falls back to an `owlery/<slug>-<id>` branch.
- `engineer` has Bob subagents enabled for parallelizable subtasks and is instructed to commit, push, and open a **draft PR** (`gh pr create --draft`). Any GitHub PR URL or `PR #N` reference in its reply is auto-captured onto the Task Room header.
- Offboarding a task warns you before removing the local worktree if it has uncommitted changes or unpushed commits.

### Needs You Approval Inbox
Agents can pause for your input by submitting a brief to **Needs You** (via `owlery ask`), and the budget guardrail automatically creates deduplicated approval cards:

![Owlery Needs You Inbox](docs/needs-you.png)

- **Standard approvals** — approving or sending back feedback resumes `approval.next_agent ?? approval.agent_name` directly on the task with your decision and note.
- **Workflow step approvals** — support **Approve & Continue**, **Skip Step**, **Send Back to Revise** (requires a feedback note), and **Dismiss** (pauses the workflow without re-running the agent). Manual workflow transitions auto-resolve stale pending workflow approvals.
- **Workflow proposals (`workflow_proposal`)** — proposed by agents via `owlery workflow propose` (`POST /api/tasks/:taskId/workflow/propose`); choose **Approve & Start Workflow** to launch the `idle` workflow or **Reject** to discard it (optionally waking the proposing agent with your note). Manual start/cancel/delete auto-resolves pending proposal cards.
- **Batch approval** — **Approve All (N)** approves multiple pending approvals at once while automatically excluding `guardrail_budget` and `workflow_proposal` cards.
- **Budget guardrail (`guardrail_budget`)** — atomic `reservedCostByRunId` + `tasks.max_cost_usd` enforcement pauses runs at the ceiling; raise the ceiling above current spend or toggle **Unlimited** to resume. Rejecting keeps dispatch paused.

### User Profile & Relay Registration
- Click **Profile** in the sidebar footer to open the **User Profile** modal (`@handle` is shown when connected, or **Set up** when unregistered).
- **Create Profile** registers a handle and display name with a central relay server (`POST /v1/register`), while **Use Existing Token** verifies an existing bearer token (`GET /v1/me`).
- Connected profiles support inline **Display Name** edits, **Test Connection**, and **Disconnect Relay** (with inline confirmation).
- Relay credentials are stored atomically in `~/.owlery/profile.json` (`0600` file, `0700` dir) — never in `owlery.sqlite` and never echoed back to the frontend. Your local `bob` CLI authentication stays strictly local (no Bob API key required).

### Project & Agent Memory
Memories are stored in SQLite across two scopes:
- **Project Memory (Shared)** — compact key previews are indexed into agent prompts (architecture decisions, repo touchpoints, conventions), with full entries fetched on demand via `owlery memory list|get|search`.
- **Agent Memory (Private)** — scoped to a single agent on that project (role-specific patterns and gotchas).

### Notification Center, Desktop Alerts, Theme & Profile
- **In-App Notification Center (`src/NotificationCenter.tsx`):** Persistent notifications stored in SQLite (`/api/notifications/*`) track PR events, approvals, and completed/failed runs with unread badge counts, mark-read/dismiss/clear controls, and one-click jump-to-tab navigation.
- Use the sidebar footer to check **Profile** status, reconnect **SSE Stream**, inspect **Bob CLI** availability, enable native browser **Alerts** (for **Needs You** approvals and completed/failed runs when the tab is in the background), and cycle **Theme** (**System / Dark / Light**).

## Starter Team Profiles

The starter team creates **2 agents**:

| Agent | Subscriptions | Default Max Turns | Role |
| --- | --- | --- | --- |
| `engineer` | `task`, `bug`, `implement`, `research`, `design`, `spec` | `60` | Primary full-tool session with native Bob subagents enabled and MCP allowed — explores, plans, implements, tests, pushes, opens draft PRs, and uses `owlery ask` for approvals |
| `reviewer` | `review-requested`, `pr-ready` | `35` | Fresh-eyes read-only PR/diff reviewer (subagents and MCP disabled) that posts structured Markdown reviews (Verdict, What Changed, Findings, Tests & Edge Cases) |

## `owlery` CLI Helper

When Owlery invokes an agent, it injects `OWLERY_API_URL`, `OWLERY_PROJECT_ID`, `OWLERY_AGENT_ID`, `OWLERY_AGENT_NAME`, `OWLERY_TASK_ID`, `OWLERY_RUN_ID`, and `OWLERY_HOP_COUNT`, and adds `owlery` to `PATH` via a private `0700` shim directory (`~/.owlery/bin`):

```bash
# Post to the chat board (auto-scoped to the active task)
owlery post "Concise summary for the user" --board user
owlery post "Draft PR ready: https://github.com/org/repo/pull/42" --board user --event review-requested

# Save private agent memory (default) or shared project memory (--shared)
owlery remember fragile-area "Parser assumes UTF-8 input"
owlery remember conventions "Run npm test before committing" --shared

# Query project/agent memory on demand
owlery memory list [--shared|--mine|--all]
owlery memory get "conventions" --shared
owlery memory search "sqlite" --all

# Publish a task-scoped artifact to the Task Room's Artifacts tab
owlery artifact create "Architecture Overview" --file ./overview.html --description "High-level component diagram"
owlery artifact create "Inline Summary" --html "<h1>Summary</h1><p>Done.</p>"

# Request user approval in Needs You (supports inline brief or --brief-file <path>)
owlery ask "Approve implementation plan" "Brief summary and trade-offs..." \
  --next engineer \
  --next-prompt "Proceed with the approved implementation plan."
owlery ask "Approve migration plan" --brief-file ./plan.md

# Inspect saved workflows, check attached state, or propose a workflow for user approval
owlery workflow list
owlery workflow status [--task <id>]
owlery workflow propose --template "Feature End-to-End" --prompt "Add caching layer"
owlery workflow propose --name "Security Audit" \
  --steps '[{"agent":"security-audit","ephemeral":true,"role_prompt":"Audit auth","instruction":"Check JWT handling","gate":"auto"},{"agent":"engineer","instruction":"Fix findings","gate":"approval"}]' \
  --prompt "Audit and patch auth endpoints" --save-template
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
