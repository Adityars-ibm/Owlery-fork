# Built-in Zero-Tool Task Orchestrator & Task Memory

* **Author:** adityars
* **Status:** Approved
* **Date:** 2026-12-29

--------------------------------------------------------------------------------

## Overview

Owlery runs local AI coding agents (via the local `bob` CLI) inside isolated Task Rooms backed by SQLite. Today, Task Rooms have no default coordinator: users must manually `@mention` an agent on every message, and workflow supervision relies on a mutable user-created `lead` agent that has workspace tools and can drift into doing implementation work or fail to invoke `owlery workflow` commands.

This design replaces the separate `lead` agent with a built-in, zero-tool **Task Orchestrator** backed by one persistent Bob session per task. All user messages in open Task Rooms route to the Task Orchestrator, which makes routing and workflow gate decisions without running file, search, or shell tools. Optional specialist workers (`researcher`, `architect`, `builder`, `reviewer`, and custom project roles) run in parallel on their own serial execution queues ("lanes"), persist completion summaries into a new task-scoped **Task Memory**, and wake the Orchestrator through a durable SQLite-backed FIFO report-back queue.

## The Problem

1. **Manual agent tagging on every turn:** In Task Rooms without an active workflow, untagged user messages wake no agent. Users have to track which specialist owns the next step and explicitly type `@lead`, `@researcher`, `@builder`, or `@reviewer`.
2. **Coordinators drift into execution:** The starter `lead` agent runs with normal Bob workspace tools, so it can spend turns reading files or running shell commands instead of delegating. It is also a regular project agent that can be renamed, paused, or deleted, breaking workflows that reference `lead_agent`.
3. **Scattered task state:** Owlery stores shared Project Memory and private Agent Memory, both scoped across the entire project, but has no task-scoped working memory. Agents and coordinators rely on truncated slices of recent chat messages (3–8 messages) to reconstruct what already happened on a task.
4. **Rigid worker budgets and handoff collisions:** Workers use fixed default turn and cost caps that fail early on large tasks, and worker prompts tell agents to `@mention` peers directly—creating duplicate dispatches when an automated supervisor is also listening.

## Goals

* **Zero-tagging Task Rooms:** Every user message posted in an open Task Room routes directly to that task's built-in Task Orchestrator without requiring `@mentions`.
* **Decision-only Orchestrator enforced at runtime:** Each task owns one persistent Bob session for its Orchestrator with all built-in tool groups disabled (plus a runtime `tool_use` kill-guard in `stream-json` parsing) so it cannot execute workspace work.
* **Task-scoped working memory:** Store task-specific summaries, decisions, artifacts, and worker reports in a dedicated `task_memories` store isolated per task, separate from Project Memory and Agent Memory, and visible in a **Task Memory** tab in the Task Room UI.
* **Parallel worker execution with ordered report-back:** Allow the Orchestrator to delegate to multiple specialist workers in parallel in a single turn, receive their completions via a durable FIFO queue (batch-drained on wake), inspect live running workers, and issue `wait` or `cancel` actions.
* **Unified workflow supervision:** Remove the separate `lead` starter agent and replace workflow `lead` gates and `lead_agent` references with built-in `orchestrator` gates while keeping deterministic `auto` and `approval` gates in server code.
* **Bounded worker budgets within configurable task ceilings:** Allow the Orchestrator to set per-delegation `max_turns` and `max_cost_usd` overrides using atomic in-flight budget reservations and cost-offset `--max-cost` on resumed Bob sessions (because Bob tracks `--max-cost` cumulatively across resumed sessions via `stats.session_costs`), capped by `tasks.max_cost_usd` (default `$20.00`, `NULL` = unlimited) and a default `12` consecutive-wake cap without user input.
* **Separated user and agent views:** Messages use `channel: 'user' | 'agents'` to separate **User Chat** (user messages, Orchestrator replies/completion summaries, approval notices) from **Agent Chat** (delegations and Task Room worker outputs). Orchestrator runs appear alongside worker runs in the **Runs** tab.

## Non-Goals

* **Backward data migration:** No schema migration for existing `owlery.sqlite` databases or legacy `lead` workflows (pre-release tool).
* **Direct `@mention` dispatch in Task Rooms:** Users will not `@mention` agents directly inside Task Rooms; all specialist invocations go through the Task Orchestrator.
* **Project Room orchestration:** Messages without a `task_id` (`task_id === null`) remain unchanged in this release.
* **Auto-selecting saved workflows:** Automatically choosing or attaching a saved workflow template from a freeform user prompt is deferred to [Owlery #1](https://github.com/Adityars-ibm/Owlery/issues/1).
* **Code-based workflows:** Local TypeScript workflow scripts (for example, Effect-based durable workflows) are deferred to [Owlery #1](https://github.com/Adityars-ibm/Owlery/issues/1).

## Open Questions

None — all design and review questions have been resolved.

## Critical User Journeys (CUJs)

### CUJ 1: Freeform Multi-Step Task Without Tagging

* **Given:** A project has optional specialist agents (`researcher`, `builder`, `reviewer`) and a newly opened Task Room with no workflow attached (default `$20.00` ceiling, `12` consecutive-wake cap).
* **When:** The user posts *"Investigate why OAuth login fails on Safari and check if PR #14 touched auth middleware"* with no `@mention`.
* **Then:** The Task Orchestrator wakes in one zero-tool turn, updates Task Memory with the goal, delegates `researcher` and `reviewer` in parallel (atomically reserving their cost caps), and posts a short status update to **User Chat** while delegations appear in **Agent Chat**. When both workers finish, Owlery saves their summaries to Task Memory and wakes the Orchestrator, which synthesizes the findings and replies to **User Chat**, delegates a fix to `builder`, or opens a **Needs You** card.

### CUJ 2: Mid-Run User Steering While a Worker Is Active

* **Given:** `builder` is actively running on a task inside its git worktree.
* **When:** The user posts an untagged message in the Task Room: *"Stop — use Postgres instead of SQLite for the cache table."*
* **Then:** The Task Orchestrator wakes on its own serial lane without waiting for active worker runs to finish, sees `builder` in its live `active_workers` snapshot, cancels `builder`'s active run (awaiting full child-process exit before launching a replacement), updates Task Memory with the new requirement, and re-delegates to `builder`.

### CUJ 3: Saved Workflow Supervised by Built-in Orchestrator Gates

* **Given:** A Task Room has the *Feature End-to-End* workflow attached (`researcher [auto]` -> `architect [approval]` -> `builder [auto]` -> `reviewer [orchestrator]`).
* **When:** The workflow runs through Steps 1–4.
* **Then:** Owlery advances `auto` gates directly in server code (still enforcing `tasks.max_cost_usd`) without waking the Orchestrator, pauses for the user at the `approval` gate, and wakes the built-in Task Orchestrator at the `orchestrator` gate (and optional final review). The Orchestrator reviews Task Memory and returns a typed workflow action (`workflow_advance`, `workflow_send_back`, `workflow_complete`, or `workflow_pause`), posting the final summary to **User Chat** upon completion.

### CUJ 4: Guardrail Trigger (Cost Ceiling or Consecutive Wake Cap)

* **Given:** A task has a `$20.00` cost ceiling (not set to `unlimited`) and a `12` consecutive-wake cap, and the Orchestrator is cycling between `builder` and `reviewer`.
* **When:** Total task spend plus active reservations reaches `$20.00` or the Orchestrator reaches `12` consecutive automated wakes without user input.
* **Then:** Owlery pauses automated dispatch and creates a single deduplicated **Needs You** card showing current spend/wake count and progress summary. Rejecting the card keeps dispatch paused without re-waking the Orchestrator. Approving `guardrail_wakes` resets `consecutive_wakes = 0`; approving `guardrail_budget` requires `unlimited: true` or `new_max_cost_usd > currentTotalCost`.

### CUJ 5: Inspecting Task Memory and Orchestrator Activity

* **Given:** A task has completed several delegations and Orchestrator turns.
* **When:** The user opens the Task Room's **Task Memory** tab and **Runs** tab.
* **Then:** The **Task Memory** tab lists the task's structured entries (worker latest summaries and Orchestrator-curated keys), separate from Project Memory, and the **Runs** tab shows both `orchestrator` and specialist worker runs with prompts, parsed actions/outputs, override metadata, durations, and incremental costs.

## Technical Plan (Architecture)

### High-Level Data Flow

```text
User message (author_type='user', open task) ──┐
Workflow gate / approval decide ───────────────┤
                                               ▼
                              orchestrator_notices (SQLite FIFO)
                                               │
                                               ▼
┌──────────────────────────────────────────────────────────────────────┐
│  Task Orchestrator Lane  (${taskId}:orchestrator, serial)            │
│  1. Drain all unconsumed FIFO notices into ## Pending Notices        │
│  2. Snapshot live active_workers + task_memories + workflow state    │
│  3. Check guardrails (consecutive_wakes, tasks.max_cost_usd)         │
│  4. Run zero-tool Bob session (--max-turns 1, tool_use kill-guard)   │
│  5. Validate actions[] JSON (1 in-session repair + 1 fresh fallback) │
│  6. Mark drained notices consumed after actions persist/dispatch     │
└───────────────────────────────┬──────────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────┐
        ▼                       ▼                       ▼
  update_task_memory      delegate / cancel / wait   reply_user / ask_user /
  (task_memories)         (atomic budget reserve)    complete / workflow_*
                                │
                                ▼
                  Specialist Worker Bob Sessions
                  (own (task_id, agent_id) lane & bob_session_id)
                  - Cost-offset --max-cost on resume ONLY
                  - Output routed to channel='agents'
                                │
                                ▼  (on finish / failure; not cancel)
                  Server writes worker:<agent>:latest to task_memories
                  + inserts worker_finished (runId) into
                    orchestrator_notices ──► (loops back to top)
```

### 1. Data Model (`server/db.ts`)

* **`tasks` table additions:**
  * `orchestrator_session_id TEXT` — persistent Bob session ID (rotated every 20 turns).
  * `max_cost_usd REAL DEFAULT 20.0` — task-level total cost ceiling (`NULL` = unlimited).
  * `max_consecutive_wakes INTEGER NOT NULL DEFAULT 12` — max automated Orchestrator wakes without user input.
  * `consecutive_wakes INTEGER NOT NULL DEFAULT 0` — reset to `0` on user message or `guardrail_wakes` approval.
* **New `task_memories` table:**
  * `id TEXT PRIMARY KEY`, `project_id TEXT NOT NULL`, `task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE`, `key TEXT NOT NULL`, `content TEXT NOT NULL`, `source_type TEXT NOT NULL` (`'orchestrator' | 'worker' | 'user'`), `source_name TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `UNIQUE(task_id, key)`.
* **New `orchestrator_notices` table (durable FIFO queue):**
  * `id TEXT PRIMARY KEY`, `project_id TEXT NOT NULL`, `task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE`, `kind TEXT NOT NULL` (`'user_message' | 'worker_finished' | 'workflow_gate' | 'approval_decided'`), `payload TEXT NOT NULL`, `created_at TEXT NOT NULL`, `consumed_at TEXT`.
* **`task_sessions` table addition:**
  * `cumulative_cost_usd REAL NOT NULL DEFAULT 0` — raw cumulative `stats.session_costs` from Bob for `(task_id, agent_id, bob_session_id)`. Reset to `0` when the session is cleared or replaced.
* **`runs` table changes:**
  * Make `agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE` nullable.
  * Add `actor_type TEXT NOT NULL DEFAULT 'agent'` (`'agent' | 'orchestrator'`), `actor_name TEXT NOT NULL DEFAULT ''`, `max_turns_override INTEGER`, `max_cost_override_usd REAL`.
  * `runs.cost_usd` stores the **incremental** cost for that single invocation (never raw cumulative `session_costs`), so `getTaskTotalCostUsd` never double-counts resumed turns.
* **`approvals` table changes:**
  * Add `kind TEXT NOT NULL DEFAULT 'standard'` (`'standard' | 'guardrail_budget' | 'guardrail_wakes'`). Orchestrator-created approvals use existing nullable `agent_id: null` and `agent_name: 'orchestrator'`.
* **`workflows` and `task_workflows` table changes:**
  * Replace `lead_agent TEXT` with `final_orchestrator_review INTEGER NOT NULL DEFAULT 0`.
  * Replace step gate `'lead'` with `'orchestrator'` and workflow/step status `'waiting_lead'` with `'waiting_orchestrator'`.

### 2. Zero-Tool Orchestrator Runner & Action Protocol (`server/bob.ts`)

* **Runtime zero-tool enforcement:**
  Orchestrator runs invoke `bob run` with all built-in tool groups disabled (`read,edit,execute,browser,mcp,skill,todo,artifact,subtask,subagent,mode,plan,review`), `--disable-mcp`, `--disable-subagents`, `--max-turns 1`, and a per-turn `--max-cost` cap (`Math.min(1.0, available)` when `tasks.max_cost_usd !== null`). The Orchestrator does not use `owlery-cli.mjs` (Owlery's agent CLI helper shim). A runtime guard in the `stream-json` parser kills and fails the run immediately if any `tool_use` event is emitted.
* **Prompt construction & untrusted-data fencing:**
  * Always include compact current snapshots of **Available Agents**, **Live Active Workers** (`agent`, `run_id`, `started_at`, `prompt_summary`), **Task Memory** (capped at 4 KB/key, 16 KB total), active **Workflow** state, and **Pending Notices** (chronological FIFO batch). Avoid fragile timestamp-diffing of agents or memory mutations.
  * Wrap `worker:*` memory values and `## Pending Notices` in `<untrusted_data>` delimiters with an explicit system instruction to treat them as data rather than directives.
  * Rotate `tasks.orchestrator_session_id` every 20 Orchestrator turns, seeding cleanly from SQLite state.
  * Include Orchestrator prompt headers (`# Task Orchestrator`, `# Task Orchestrator Update`) in the echoed-prompt detector.
* **Typed `actions[]` JSON protocol:**
  The Orchestrator returns `{ "actions": OrchestratorAction[] }`:
  * `update_task_memory`: `{ type: 'update_task_memory', key: string, content: string }` (key regex `^[a-zA-Z0-9._-]{1,128}$`, `worker:` prefix reserved for server)
  * `delegate`: `{ type: 'delegate', agent: string, prompt: string, max_turns?: number, max_cost_usd?: number }`
  * `cancel`: `{ type: 'cancel', agent: string, reason?: string }`
  * `wait`: `{ type: 'wait', reason?: string }`
  * `reply_user`: `{ type: 'reply_user', message: string }`
  * `ask_user`: `{ type: 'ask_user', title: string, brief: string }` -> inserts `approvals` row (`agent_id: null`, `agent_name: 'orchestrator'`, `kind: 'standard'`, `next_agent: null`) and posts a system notice to `channel: 'user'`
  * `complete`: `{ type: 'complete', summary: string }` -> posts `summary` to `channel: 'user'` (`author_type: 'agent'`, `author_name: 'orchestrator'`) and stops automated waking (keeps `tasks.status = 'open'` so the user can review/offboard)
  * `workflow_advance`: `{ type: 'workflow_advance', note?: string }` (valid when `workflow.status === 'waiting_orchestrator'`)
  * `workflow_send_back`: `{ type: 'workflow_send_back', target: number | string, feedback: string }` (valid when `waiting_orchestrator`, `running`, or `paused`; cancels active step worker first)
  * `workflow_complete`: `{ type: 'workflow_complete', summary?: string }` (valid when `workflow.status === 'waiting_orchestrator'`)
  * `workflow_pause`: `{ type: 'workflow_pause', reason?: string }` (valid when `waiting_orchestrator` or `running`; cancels active step worker first)
* **Validation & repair:**
  Strip optional markdown fences and validate strictly. Silently strip `wait` when paired with `delegate`; reject `wait` alone when no workers are active; reject empty `actions: []` when no workers are active; reject multiple terminal/blocking actions (`complete`, `ask_user`, `workflow_*`) or combining them with `delegate`; reject duplicate `delegate` for the same agent in one turn; while a workflow is `running` or `waiting_orchestrator`, reject `complete` and freeform `delegate`. On parse/validation failure, run 1 in-session self-repair retry (updating the same `runs` row without double-incrementing `consecutive_wakes`); if that fails on a resumed session, clear `orchestrator_session_id` and run 1 fresh-session fallback turn seeded from SQLite state before posting a system error and pausing.

### 3. Routing, Atomic Budget Reservation, Cost-Offset & Startup Recovery (`server/events.ts`)

* **Task Room routing:**
  In `POST /api/projects/:id/messages`, only `author_type === 'user'` messages on `task.status === 'open'` tasks reset `tasks.consecutive_wakes = 0` and insert a `user_message` notice into `orchestrator_notices`. Direct `@mention` dispatch is disabled inside Task Rooms (`task_id !== null`). Orchestrator `reply_user`/`complete` post with `author_type: 'agent'`, `author_name: 'orchestrator'`, `channel: 'user'`; delegation notices and Task Room worker replies always post to `channel: 'agents'`. `run.delta` SSE emissions are suppressed for Orchestrator runs.
* **Worker delegation, async `cancel` & `worker:<agent>:latest` capture:**
  * If a worker already has an active/queued run on the same task with the exact same normalized prompt, skip duplicate launch; otherwise queue behind it.
  * `cancel` awaits full child-process exit on `(taskId, agentId)` before launching any subsequent `delegate` for that agent. Cancelled runs still record incurred incremental cost and do NOT overwrite `worker:<agent>:latest` or trigger a report-back wake.
  * On completion or failure, Owlery extracts a case-insensitive `## Report` section (up to 4 KB; fallback: status + cost + PR URL + last 1500 chars; empty failure: `Status: failed — <error>`), upserts `worker:<agent>:latest` in `task_memories`, and inserts `worker_finished` (tagged with `runId`) into `orchestrator_notices`. Stale notices from superseded runs are dropped.
* **Atomic budget reservation & cost-offset `--max-cost`:**
  * Maintain `reservedCostByRunId` in `server/events.ts`. Before launching any worker (Orchestrator `delegate` or workflow `auto`/step run), compute `available = task.max_cost_usd === null ? Infinity : task.max_cost_usd - db.getTaskTotalCostUsd(task.id) - getReservedTaskCost(task.id)`.
  * Pre-validate budget for all `delegate` actions in an Orchestrator batch *before* executing side-effecting actions (`reply_user`, `update_task_memory`). If `available <= 0`, create a deduplicated `guardrail_budget` approval card and pause.
  * For `N` parallel `delegate` actions without explicit `max_cost_usd`, split default allowance as `available / N` and reserve each worker's `effectiveRunCapUsd` atomically before spawning; release reservation in `finally`.
  * Pass `effectiveRunCapUsd` and `resumeCumulativeCostUsd` separately on `RunAgentInput`. `bob.ts` passes `--max-cost (resumeCumulativeCostUsd + effectiveRunCapUsd)` ONLY when `resumeSessionId !== null`; fresh runs and fresh-session fallbacks pass `--max-cost effectiveRunCapUsd` (no offset).
  * `RunAgentResult` returns incremental `costUsd` (stored in `runs.cost_usd`) and raw cumulative `sessionCostUsd` (stored in `task_sessions.cumulative_cost_usd`, reset to `0` on fresh session). If a resumed worker aborts with `$0` cost due to a cap drift error, rotate the session automatically.
* **Startup reconciliation:**
  On server start, mark stale `status = 'running'` runs as `'failed'` (`'Server restarted while run was in progress'`), resume draining unconsumed `orchestrator_notices`, and re-enqueue a `workflow_gate` notice for any `waiting_orchestrator` workflow lacking an unconsumed gate notice.
* **Guardrails & workflow interaction:**
  * `tasks.max_cost_usd` applies to all worker runs (including workflow `auto` gates); when `task_workflows.max_cost_usd` is also set, the tighter cap applies.
  * Deduplicate pending `guardrail_budget` / `guardrail_wakes` approvals per task.
  * Rejecting a guardrail card keeps dispatch paused without waking the Orchestrator. Approving `guardrail_budget` requires `unlimited: true` or `new_max_cost_usd > currentTotalCost` (else HTTP `400`).

### 4. Workflow Unification & Approval Routing (`server/events.ts`, `server/index.ts`)

* `gate: 'auto'` and `gate: 'approval'` stay deterministic in `events.ts` with zero Orchestrator wakes.
* `gate: 'orchestrator'` and `final_orchestrator_review: true` transition to `waiting_orchestrator` and insert a `workflow_gate` notice into `orchestrator_notices`.
* User messages posted while a workflow is active wake the Orchestrator on its own lane with full workflow state visible.
* `POST /api/approvals/:approvalId/decide` routes all Task Room approvals (`task_id !== null`, both Orchestrator and worker-created `owlery ask`) to `orchestrator_notices` (`approval_decided`) instead of `@mention` `dispatchMessage`, after applying any guardrail updates (`consecutive_wakes = 0`, `tasks.max_cost_usd`).

### 5. HTTP API, SSE Events & UI Surface (`server/index.ts`, `src/api.ts`, `src/`)

* **New / updated REST endpoints:**
  * `GET /api/tasks/:taskId/memories` — list task-scoped `task_memories`.
  * `POST /api/tasks/:taskId/memories` — upsert `{ key, content, source_type?, source_name? }` (default `'user'`/`'user'`; validates key regex `^[a-zA-Z0-9:._-]{1,128}$`, no `/`).
  * `DELETE /api/tasks/:taskId/memories/:key` — URL-decodes `:key`, deletes entry, emits `task_memory.deleted` (`{ task_id, key }`), returns `404` if missing.
  * `DELETE /api/tasks/:taskId/orchestrator-session` — clears `tasks.orchestrator_session_id` (cancels active Orchestrator turn if running), returns `{ ok: true, task }`, emits `task.updated`.
  * Extend `POST /api/projects/:id/tasks`, `PATCH /api/tasks/:taskId` (`max_cost_usd`, `max_consecutive_wakes`), `POST /api/tasks/:taskId/complete` (also clear `orchestrator_session_id` and consume pending notices), and `POST /api/approvals/:approvalId/decide` (`new_max_cost_usd`, `unlimited`).
* **SSE events:** `task_memory.updated` and `task_memory.deleted` (with early `return` in `src/App.tsx` SSE handler to avoid double-fetching).
* **UI changes:**
  * Remove `lead` from `src/agentTemplates.ts`; update `src/workflowTemplates.ts` (`final_orchestrator_review: true`, `false` for `pr-review-and-fix` which stops after `builder` addresses approved findings); add `src/TaskMemoryPanel.tsx`; update `src/App.tsx`, `src/Board.tsx`, `src/Runs.tsx`, `src/Inbox.tsx`, `src/Workflows.tsx`, `src/WorkflowStepper.tsx`, and `src/icons.tsx`.

## Alternatives Considered

### Alternative A: Store the Task Orchestrator as a Hidden Row in `agents`
* **Pros:** Reuses existing `runs.agent_id` and `task_sessions.agent_id` `NOT NULL` foreign keys without altering table schemas.
* **Cons:** Leaks into `listAgents()`, agent CRUD endpoints, UI agent selectors, and `@mention` lookups unless every call site filters out the hidden system row.
* **Reason for Rejection:** Storing `orchestrator_session_id` directly on `tasks` and making `runs.agent_id` nullable with `actor_type` isolates the built-in Orchestrator with no hidden-row filtering across the codebase.

### Alternative B: Give the Orchestrator Shell Access to Invoke `owlery-cli.mjs`
* **Pros:** Reuses the existing `owlery` CLI shim (`owlery post`, `owlery ask`, `owlery workflow`) and avoids parsing structured JSON from LLM output.
* **Cons:** Granting the `execute` tool group breaks the requirement that the Orchestrator never performs workspace processing; the model can inspect files, run git commands, or spend multiple turns executing shell steps instead of delegating.
* **Reason for Rejection:** Disabling all tool groups with `--max-turns 1`, a runtime `tool_use` kill-guard, and a validated JSON action schema enforces decision-only behavior at runtime.

### Alternative C: Single Action per Orchestrator Turn
* **Pros:** Simpler JSON schema and validation logic.
* **Cons:** Starting two parallel workers, updating Task Memory, and posting a status reply requires four sequential Bob invocations, adding latency and token overhead on every multi-step turn.
* **Reason for Rejection:** An ordered `actions[]` array executes parallel fan-out, memory updates, and user replies in a single model turn while validation rejects contradictory action combinations.

### Alternative D: Keep Direct `@mention` Dispatch as an Escape Hatch in Task Rooms
* **Pros:** Lets a user message a single specialist directly without paying one Orchestrator routing turn.
* **Cons:** Reintroduces dual-control complexity where some Task Room runs bypass the Orchestrator, requiring separate rules for whether direct runs update Task Memory or wake the Orchestrator.
* **Reason for Rejection:** Routing all Task Room user messages through the Task Orchestrator keeps a single coordination entry point.

### Alternative E: Strict One-Notice-per-Wake FIFO Without Batch-Draining
* **Pros:** Simpler queue consumer loop (dequeue one item per turn).
* **Cons:** When multiple parallel workers finish while the Orchestrator is mid-turn, waking it once per notice causes redundant turns that act on partial state.
* **Reason for Rejection:** Draining all currently unconsumed FIFO notices into one chronological `## Pending Notices` batch preserves ordering while eliminating stale intermediate turns.

### Alternative F: Task-Level Cost Ceiling Only (No `--max-cost` on Resumed Worker Sessions)
* **Pros:** Avoids tracking `cumulative_cost_usd` per `task_sessions` row and eliminates potential drift against Bob's internal session counter.
* **Cons:** A single runaway resumed worker run can overshoot the task cost ceiling until that invocation finishes, bounded only by `max_turns`.
* **Reason for Rejection:** Atomic budget reservations paired with cost-offset `--max-cost` on resumed worker sessions enforce a hard spend stop mid-run.

--------------------------------------------------------------------------------

## Non-Functional Requirements

* **Latency & Token Overhead:** Each Orchestrator wake executes a single model turn (`--max-turns 1`) with zero tool-call round-trips. Prompt sizes stay bounded via 4 KB/key and 16 KB total caps on injected Task Memory and automatic session rotation every 20 Orchestrator turns.
* **Crash & Resume Recovery:** Durable state (`orchestrator_session_id`, `orchestrator_notices`, `task_memories`, `task_sessions.cumulative_cost_usd`, `tasks.consecutive_wakes`, and `task_workflows`) lives in SQLite. On restart, startup reconciliation fails orphaned `running` runs and resumes draining unconsumed `orchestrator_notices`. In-flight Bob child processes and in-memory budget reservations do not survive process death and are reconstructed on restart.
* **Cost & Loop Safety:** Every task defaults to a `$20.00` total cost ceiling (`NULL` = unlimited) with atomic parallel reservations and a `12` consecutive automated wake cap. Hitting either pauses dispatch and opens a deduplicated **Needs You** card.

--------------------------------------------------------------------------------

## Future Improvements

* **Auto-selecting saved workflows & code-based `.ts` workflows:** Tracked in [Owlery #1](https://github.com/Adityars-ibm/Owlery/issues/1).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `server/db.ts` (Modify)
* **Proposed Changes:** Extend `tasks` (`orchestrator_session_id`, `max_cost_usd DEFAULT 20.0`, `max_consecutive_wakes DEFAULT 12`, `consecutive_wakes DEFAULT 0`); create `task_memories` and `orchestrator_notices` tables with CRUD/drain/reconcile helpers; add `cumulative_cost_usd` to `task_sessions` (plus `updateTaskSessionCost`); make `runs.agent_id` nullable (update `CreateRunInput`, `toRun` null handling, `actor_type`, `actor_name`, `max_turns_override`, `max_cost_override_usd`, and `getTaskTotalCostUsd`); add `kind` to `approvals`; replace `lead_agent` with `final_orchestrator_review`, `'lead'` with `'orchestrator'`, and `'waiting_lead'` with `'waiting_orchestrator'` across schema, `idx_task_workflows_one_active`, `getTaskWorkflow`, `createTaskWorkflow`, `normalizeLeadAgent`, and all workflow input interfaces.

#### 2. `server/bob.ts` (Modify)
* **Proposed Changes:** Add `ZERO_TOOL_GROUPS`, Orchestrator run mode (`--disable-tool-groups`, `--disable-mcp`, `--disable-subagents`, `--max-turns 1`, per-turn `--max-cost`), and runtime `tool_use` kill-guard in `stream-json` parsing; define `OrchestratorAction` union and `parseOrchestratorActions` with strict validation and workflow-state checks; add `buildOrchestratorPrompt` and `buildOrchestratorContinuationPrompt` (compact snapshots, `<untrusted_data>` fencing, size caps); split `RunAgentInput` into `effectiveRunCapUsd` and `resumeCumulativeCostUsd` (apply offset only on resume, never on fresh fallback); return incremental `costUsd` and cumulative `sessionCostUsd` on `RunAgentResult`; update `WorkflowContext` (replace `leadAgent`/`isLeadReview` with `finalOrchestratorReview`) and echoed-prompt headers.

#### 3. `server/events.ts` (Modify)
* **Proposed Changes:** Replace volatile queue with durable `orchestrator_notices` FIFO drain + serial Orchestrator lane + startup reconciliation; add `reservedCostByRunId` atomic budget reservation for parallel `delegate` and workflow `auto`/step runs; implement `update_task_memory`, `delegate` (normalized duplicate check), async `cancel` (await exit), `wait`, `reply_user`, `ask_user`, `complete`, and `workflow_*` action handlers; implement 1 in-session JSON repair retry + 1 fresh-session fallback; rotate `orchestrator_session_id` every 20 turns; auto-capture `worker:<agent>:latest` (`## Report` extraction, skipped on cancel); route Task Room worker replies to `channel: 'agents'`; suppress `run.delta` for Orchestrator runs and emit `run.activity` with `agentId: null`; handle nullable `agent_id` in `cancelRun` and `retryRun`; replace `dispatchLeadReview`/`waiting_lead` with `dispatchOrchestratorWorkflowGate`/`waiting_orchestrator`; deduplicate guardrail approvals.

#### 4. `server/index.ts` (Modify)
* **Proposed Changes:** Add `GET/POST /api/tasks/:taskId/memories`, `DELETE /api/tasks/:taskId/memories/:key` (URL-decoded, safe regex), and `DELETE /api/tasks/:taskId/orchestrator-session`; extend `POST /api/projects/:id/tasks`, `PATCH /api/tasks/:taskId`, and `POST /api/tasks/:taskId/complete` (clear `orchestrator_session_id` and consume pending notices); restrict `POST /api/projects/:id/messages` Task Room enqueueing to `author_type === 'user'` on `open` tasks; update `POST /api/approvals/:approvalId/decide` for guardrail validation/rejection and Task Room Orchestrator routing (both Orchestrator and worker-created `owlery ask`); update workflow CRUD and attach (`POST /api/tasks/:taskId/workflow`) routes for `final_orchestrator_review` and `'waiting_orchestrator'`.

#### 5. `server/owlery-cli.mjs` (Modify)
* **Proposed Changes:** Add boolean `--task-memory` flag to `owlery remember` (posting `{ key, content, source_type: 'worker', source_name: agentName }` to `POST /api/tasks/:taskId/memories`). Remove `owlery workflow` mutation subcommands (`advance`, `send-back`, `complete`, `pause`); explicitly retain read-only `owlery workflow status`.

#### 6. `src/api.ts` (Modify)
* **Proposed Changes:** Add `TaskMemory`; update `Task`, `CreateTaskInput`, `UpdateTaskInput`, `TaskSession`, `Run`, `Approval`, `DecideApprovalInput`, `Workflow`, `CreateWorkflowInput`, `UpdateWorkflowInput`, `TaskWorkflow`, `AttachTaskWorkflowInput`, `WorkflowStepGate`, `TaskWorkflowStatus`, and `TaskWorkflowStepStatus`; add `listTaskMemories`, `upsertTaskMemory`, `deleteTaskMemory`, `resetOrchestratorSession`.

#### 7. `src/agentTemplates.ts` (Modify)
* **Proposed Changes:** Remove `lead`; update `researcher`, `architect`, `builder`, and `reviewer` prompts to stop `@mention`ing peers and end runs with a concise `## Report` section.

#### 8. `src/workflowTemplates.ts` (Modify)
* **Proposed Changes:** Replace `lead_agent` with `final_orchestrator_review` (`false` for `pr-review-and-fix`), `'lead'` gate with `'orchestrator'`, and update `findMissingWorkflowAgents(steps, agents)` to 2 args.

#### 9. `src/TaskMemoryPanel.tsx` (Create)
* **Proposed Changes:** Panel displaying `task_memories` entries (key, source badge, timestamp, content) with inline create/edit and delete controls.

#### 10. `src/App.tsx` (Modify)
* **Proposed Changes:** Add **Task Memory** tab; add `task_memory.updated` / `task_memory.deleted` SSE handlers with early `return` to prevent double-fetching; add task cost ceiling + `unlimited` toggle and Orchestrator session reset to Task Room header; handle nullable `run.agent_id` in `isRunForProject` and OS notifications; update `workflowDotColor`, `ACTIVE_WORKFLOW_STATUSES`, `handleCreateProject`, New Task Modal custom workflow builder & remove `@agent` quick-tag chips, Add Project starter label, 2-arg `findMissingWorkflowAgents`, and `handleDecideApprovalInline` guardrail params.

#### 11. `src/Board.tsx` (Modify)
* **Proposed Changes:** Handle nullable `run.agent_id` at all 4 `agentById`/`slice` sites; update `TASK_STARTERS` (remove `"Coordinate with Lead"` and remove `@mention` prefixes); hide `@mention` autocomplete and `Will wake:` preview in Task Rooms; display `orchestrator` sender label/badge in **User Chat** and suppress Orchestrator `run.delta` JSON bubbles; add inline `guardrail_budget` / `guardrail_wakes` controls in the Needs You approval strip.

#### 12. `src/Runs.tsx` (Modify)
* **Proposed Changes:** Display `actor_name` and an `orchestrator` badge when `actor_type === 'orchestrator'`, show `max_turns_override` / `max_cost_override_usd` metadata, and render Orchestrator JSON outputs as a structured action list.

#### 13. `src/Inbox.tsx` (Modify)
* **Proposed Changes:** Add controls for `guardrail_budget` approvals (raise ceiling or toggle `unlimited`) and `guardrail_wakes` approvals (Approve & Continue).

#### 14. `src/Workflows.tsx` & `src/WorkflowStepper.tsx` (Modify)
* **Proposed Changes:** Replace `Lead Agent` selector with `Final Orchestrator Review` checkbox, replace `Lead` gate option with `Orchestrator`, and render `waiting_orchestrator` states.

#### 15. `src/icons.tsx`, `src/style.css`, & `src/ux-enhancements.css` (Modify)
* **Proposed Changes:** Map `orchestrator` icon (replacing `lead`) and add styles for the **Task Memory** tab, Orchestrator badges, and task budget ceiling toggle.

#### 16. `tests/db.test.mjs`, `tests/bob.test.mjs`, `tests/events.test.mjs`, `tests/workflows.test.mjs`, `tests/e2e.test.mjs` (Modify)
* **Proposed Changes:** Cover `task_memories`, `orchestrator_notices`, nullable `runs.agent_id`, incremental vs. cumulative cost accounting, parallel budget reservation, zero-tool flags + `tool_use` kill-guard, `parseOrchestratorActions`, FIFO batch-drain, async `cancel`+`delegate`, JSON repair + fresh fallback, guardrail deduplication/rejection, and Orchestrator workflow gates. Update existing Task Room `@mention` / approval tests in `tests/e2e.test.mjs` and CLI `owlery workflow` tests in `tests/workflows.test.mjs`.

#### 17. `README.md` (Modify)
* **Proposed Changes:** Document the built-in zero-tool Task Orchestrator, Task Memory, 4-agent starter team (no `lead`), task budget ceiling / `unlimited` toggle, and workflow `orchestrator` gates.

### Verification Plan

* **Server Typecheck:** `npm run typecheck:server` (exits 0).
* **Frontend Typecheck & Build:** `npm run build` (exits 0).
* **Unit & E2E Tests:** `npm test` (all tests pass).
* **Manual Smoke Test:** Start with `npm start`, open a Task Room, post an untagged multi-part request, verify zero-tool Orchestrator delegates in parallel, populates **Task Memory** and **Runs**, pauses with a **Needs You** approval card when the budget ceiling is reached, and resumes after toggling `unlimited`.

--------------------------------------------------------------------------------

*Drafted with EGM*
