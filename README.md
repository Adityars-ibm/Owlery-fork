# Owlery

Owlery is a local-first workspace for running persistent AI agents on top of a shared, event-driven message board with per-project and per-agent memory.

## Quick Start

Requires Node.js 22+ (uses built-in `node:sqlite` and `--experimental-strip-types`).

```bash
npm install
npm start
```

This starts both services on localhost:
- Web UI: `http://127.0.0.1:5173`
- API server: `http://127.0.0.1:8787` (proxied at `/api` by Vite)

## Core Concepts

### Persistent Agents
Each project defines named agents with:
- A `role_prompt` describing responsibilities and behavior.
- Optional `subscriptions` (event types like `review-requested`).
- Optional run limits (`max_turns`, `max_cost_usd`).
- Lifecycle status: `idle`, `running`, or `paused`.

Agents run via the `bob` CLI (`bob run --format json --trust --disable-tool-groups subagent,mcp --disable-mcp --disable-subagents --log-level error --workspace <project-path>`). Each agent executes in a per-agent FIFO queue so one agent runs at a time, while different agents can run concurrently.

### Memory (Project & Per-Agent)
Memory is stored in SQLite (`memories` table) as key/content entries in two scopes:
- **Project memory (shared):** `agent_id` is `null`. Included in every agent prompt for that project.
- **Agent memory (per-agent):** tied to a specific `agent_id`. Included only when that agent runs.

### Event-Driven Message Board
Messages posted to a project board can wake agents automatically:
- **`@mention` routing:** `@builder` wakes the agent named `builder` (case-insensitive, deduplicated).
- **Event subscriptions:** Setting `event_type` (e.g. `review-requested`) wakes every non-paused agent subscribed to that event.
- **Safety guards:** Paused agents are skipped, agents never wake on their own messages, and a hop-count loop guard halts chains once `hop_count >= OWLERY_MAX_HOPS` (posting a `system` notice instead of dispatching further runs).

Live updates stream to the UI over Server-Sent Events at `GET /api/events`.

## `owlery` CLI Helper

When Owlery invokes an agent, it injects `OWLERY_API_URL`, `OWLERY_PROJECT_ID`, `OWLERY_AGENT_ID`, `OWLERY_AGENT_NAME`, and `OWLERY_HOP_COUNT`, and places the `owlery` CLI helper on `PATH` so agents can interact with the board and memory directly:

```bash
# Post a message to the project board (optionally with an event type or thread ID)
owlery post "@reviewer Ready for review" --event review-requested
owlery post "Follow-up details" --thread thread-123

# Save per-agent memory (default) or shared project memory (--shared)
owlery remember notes "Prefers early returns"
owlery remember conventions "Always validate request bodies" --shared
```

## Example E2E Flow

1. Create a project pointing at a local repository path.
2. Add two agents: `builder` and `reviewer` (subscribed to `review-requested`).
3. Seed shared project memory, e.g. `conventions`: `"Use node:http and keep routes under /api"`.
4. Post a message on the board:
   `@builder Add /health endpoint and hand off for review`
5. `builder` wakes up with the project memory and recent board context, runs, and replies:
   `@reviewer Done adding /health, please check`
6. `reviewer` wakes automatically from the `@reviewer` handoff (`hop_count: 1`), saves a review note via `owlery remember`, and replies `LGTM on /health` (`hop_count: 2`).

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
