# Owlery

A simple, local-first workspace for running persistent AI coding agents across isolated **Task Rooms** — powered by the local `bob` CLI, SQLite, and React, with zero auth walls or bloat.

![Owlery Task Room](docs/chat-room.png)

## Prerequisites

- **Node.js `22.15+`** (uses built-in `node:sqlite` and `--experimental-strip-types`)
- **Bob CLI (`bob`)** installed and signed in (`bob --version`)
- **Git** (optional, for isolated `builder` worktrees)
- **GitHub CLI (`gh`)** (optional, for `builder` to push and open draft PRs)

## Quick Start

```bash
git clone https://github.com/Adityars-ibm/Owlery.git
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
3. Leave **Include starter team** checked to automatically create **Researcher**, **Architect**, **Builder**, **Reviewer**, and **Lead**.
4. Click **+ New Task** in the sidebar to open a dedicated Task Room.
5. Pick one of the 4 starter chips (**Review a PR**, **Research & Spec**, **Fix a bug**, **Coordinate with Lead**) or type `@` for autocomplete, and press **Enter** to send (`Shift+Enter` for a new line).

## How Owlery Works

### Task-First Chat Rooms
Every piece of work lives in its own **Task Room** in the left sidebar — strictly isolated by `(project_id, task_id)` so unrelated tasks and projects never mix:
- **Chat** — user-readable summaries, answers, and decisions (your messages aligned right, agent replies aligned left, system notices centered, formatted Markdown).
- **Agent Chat** — internal agent-to-agent handoffs, technical notes, and events.
- **Needs You** — pending approvals for this task (with amber badge counts).
- **Runs** — execution history, prompts, outputs, errors, durations, and costs.

The Task Room header shows live status, **total task cost**, branch/worktree/Draft PR links, attached Bob sessions (with one-click reset), and **Complete & Offboard** (retires sessions, removes the local worktree while keeping the branch/PR, and optionally saves a summary into Project Memory).

### Persistent Per-Task Bob Sessions & Live Activity
- Each `(task, agent)` pair keeps its own **`bob_session_id`** in `task_sessions`, so agents resume the right conversation (`bob run --resume <task-id>`) and can run **different tasks in parallel** without context pollution.
- Resumed runs only send **delta messages** since that agent's last run (with strict char budgets and trigger deduplication); fresh runs stay compact and fall back automatically if a resumed session fails.
- Runs stream via `bob run --format stream-json`, displaying live tool activity (`Reading ...`, `Editing ...`, `Running: ...`, `Writing response…`) right inside the `@agent working...` pill with an inline **Cancel (`×`)** button.
- Strict result validation catches `--max-cost` early stops, echoed prompts, and raw tool-output dumps so they never leak into chat.

### Lazy Per-Task Git Worktrees & Draft PRs
- Read-only agents (`researcher`, `architect`, `reviewer`, `lead`) run directly inside your project folder.
- When **`builder`** runs on a task without a worktree, Owlery **lazily creates** an isolated branch (`owlery/<slug>-<id>`) and worktree under `~/.owlery/worktrees/<repo>/<slug>-<id>`.
- `builder` has Bob subagents enabled for parallelizable subtasks and is instructed to commit, push, and open a **draft PR** (`gh pr create --draft`). Any GitHub PR URL in its reply is auto-captured onto the Task Room header.

### Needs You Approval Inbox
Agents can pause before waking the next teammate by submitting a brief to **Needs You** via `owlery ask`:

![Owlery Needs You Inbox](docs/needs-you.png)

- **Approve & Continue** wakes `--next <agent>` in the **same task** with the approved brief, prompt, event tag, and your optional feedback.
- **Reject / Request Changes** with a note wakes the requesting agent to revise; without a note, records the rejection silently.

### Project & Per-Agent Memory
Memories are stored in SQLite and **strictly segregated by `project_id`**:
- **Project Memory (Shared)** — injected into every agent on that project (architecture decisions, repo touchpoints, conventions).
- **Agent Memory (Private)** — scoped to a single agent on that project (role-specific patterns and gotchas).

### Desktop Alerts & Smart Wakeups
- Click **Alerts** in the sidebar footer to enable native browser/OS notifications when the tab is in the background (for **Needs You** approvals and completed/failed runs).
- The chat composer shows a live **`Will wake:`** preview (with a warning if multiple `@mentions` will run in parallel) before you hit Enter.
- `parseMentions` ignores `@` inside fenced code blocks, inline backticks, and email addresses.

## Starter Team Profiles

| Agent | Subscriptions | Default Max Turns | Role |
| --- | --- | --- | --- |
| `researcher` | `research`, `investigate` | `40` | Explores repos/docs, posts findings to Agent Chat, submits approval briefs via `owlery ask` |
| `architect` | `design`, `architecture`, `spec` | `35` | Writes OpenSpecs/designs from approved briefs, saves shared decisions, hands off to `@builder` when approved |
| `builder` | `task`, `bug`, `implement` | `50` | Works in an isolated git worktree with subagents enabled, runs tests, commits/pushes, opens draft PRs |
| `reviewer` | `review-requested`, `pr-ready` | `35` | Posts structured 5-section Markdown PR reviews (Verdict, What Changed, Severity Findings, Tests & Edge Cases, Next Steps) |
| `lead` | `plan`, `coordinate` | `30` | Breaks down open-ended goals, delegates one step at a time, summarizes back to the user |

## `owlery` CLI Helper

When Owlery invokes an agent, it injects `OWLERY_API_URL`, `OWLERY_PROJECT_ID`, `OWLERY_AGENT_ID`, `OWLERY_AGENT_NAME`, `OWLERY_TASK_ID`, and `OWLERY_HOP_COUNT`, and adds `owlery` to `PATH`:

```bash
# Post to the User Board or Agent Board (auto-scoped to the active task)
owlery post "Concise summary for the user" --board user
owlery post "@reviewer Draft PR ready: https://github.com/org/repo/pull/42" --board agents --event review-requested

# Save private agent memory (default) or shared project memory (--shared)
owlery remember fragile-area "Parser assumes UTF-8 input"
owlery remember conventions "Run npm test before committing" --shared

# Request user approval in Needs You before waking the next agent
owlery ask "Approve caching spec" "Brief summary and trade-offs..." \
  --next architect \
  --next-prompt "Start writing the OpenSpec based on the approved research brief." \
  --event spec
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
| `OWLERY_WORKTREE_ROOT` | `~/.owlery/worktrees` | Root directory for per-task `builder` git worktrees |
