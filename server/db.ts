import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type AgentStatus = 'idle' | 'running' | 'paused'
export type MessageAuthorType = 'user' | 'agent' | 'system'
export type MessageChannel = 'user' | 'agents'
export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type TaskStatus = 'open' | 'done'
export type ApprovalStatus = 'pending' | 'approved' | 'rejected'

export interface Project {
  id: string
  name: string
  path: string
  description: string
  created_at: string
}

export interface Agent {
  id: string
  project_id: string
  name: string
  role_prompt: string
  subscriptions: string[]
  status: AgentStatus
  max_turns: number | null
  max_cost_usd: number | null
  bob_session_id: string | null
  created_at: string
}

export interface Memory {
  id: string
  project_id: string
  agent_id: string | null
  key: string
  content: string
  updated_at: string
}

export interface Message {
  id: string
  project_id: string
  task_id: string | null
  thread_id: string | null
  author_type: MessageAuthorType
  author_name: string
  body: string
  channel: MessageChannel
  event_type: string | null
  mentions: string[]
  hop_count: number
  created_at: string
}

export interface Run {
  id: string
  project_id: string
  task_id: string | null
  agent_id: string
  trigger_message_id: string | null
  status: RunStatus
  prompt: string
  output: string
  error: string | null
  cost_usd: number
  started_at: string
  finished_at: string | null
}

export interface Task {
  id: string
  project_id: string
  title: string
  description: string
  status: TaskStatus
  branch_name: string | null
  worktree_path: string | null
  pr_url: string | null
  created_at: string
  closed_at: string | null
}

export interface TaskSession {
  task_id: string
  agent_id: string
  bob_session_id: string
  updated_at: string
}

export interface CreateTaskInput {
  project_id: string
  title: string
  description?: string
  status?: TaskStatus
  branch_name?: string | null
  worktree_path?: string | null
  pr_url?: string | null
}

export interface UpdateTaskInput {
  title?: string
  description?: string
  status?: TaskStatus
  branch_name?: string | null
  worktree_path?: string | null
  pr_url?: string | null
  closed_at?: string | null
}

export interface Approval {
  id: string
  project_id: string
  task_id: string | null
  agent_id: string | null
  agent_name: string
  title: string
  brief: string
  next_agent: string | null
  next_prompt: string | null
  next_event: string | null
  status: ApprovalStatus
  decision_note: string | null
  created_at: string
  decided_at: string | null
}

export interface CreateApprovalInput {
  project_id: string
  task_id?: string | null
  agent_id?: string | null
  agent_name: string
  title: string
  brief: string
  next_agent?: string | null
  next_prompt?: string | null
  next_event?: string | null
}

export interface DecideApprovalInput {
  status: 'approved' | 'rejected'
  decision_note?: string | null
}

export interface CreateProjectInput {
  name: string
  path: string
  description?: string
}

export interface CreateAgentInput {
  project_id: string
  name: string
  role_prompt: string
  subscriptions?: string[]
  status?: AgentStatus
  max_turns?: number | null
  max_cost_usd?: number | null
  bob_session_id?: string | null
}

export interface UpdateAgentInput {
  name?: string
  role_prompt?: string
  subscriptions?: string[]
  status?: AgentStatus
  max_turns?: number | null
  max_cost_usd?: number | null
  bob_session_id?: string | null
}

export interface CreateMemoryInput {
  project_id: string
  agent_id?: string | null
  key: string
  content: string
}

export interface UpdateMemoryInput {
  key?: string
  content?: string
  agent_id?: string | null
}

export interface CreateMessageInput {
  project_id: string
  task_id?: string | null
  thread_id?: string | null
  author_type: MessageAuthorType
  author_name: string
  body: string
  channel?: MessageChannel
  event_type?: string | null
  mentions?: string[]
  hop_count?: number
}

export interface CreateRunInput {
  project_id: string
  task_id?: string | null
  agent_id: string
  trigger_message_id?: string | null
  status?: RunStatus
  prompt: string
  output?: string
  error?: string | null
  cost_usd?: number
  started_at?: string
  finished_at?: string | null
}

export interface UpdateRunInput {
  status?: RunStatus
  prompt?: string
  output?: string
  error?: string | null
  cost_usd?: number
  started_at?: string
  finished_at?: string | null
}

export interface DbError extends Error {
  statusCode?: number
}

function makeDbError(message: string, statusCode: number): DbError {
  const err = new Error(message) as DbError
  err.statusCode = statusCode
  return err
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string')
  }
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string')
    }
    return []
  } catch {
    return []
  }
}

function normalizeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function validateAgentName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) {
    throw makeDbError('Agent name is required', 400)
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw makeDbError(
      'Agent name must contain only letters, numbers, hyphens, and underscores',
      400,
    )
  }
  return trimmed
}

function toProject(row: Record<string, unknown>): Project {
  return {
    id: String(row.id),
    name: String(row.name),
    path: String(row.path),
    description: String(row.description ?? ''),
    created_at: String(row.created_at),
  }
}

function toAgent(row: Record<string, unknown>): Agent {
  const rawStatus = String(row.status)
  const status: AgentStatus =
    rawStatus === 'running' || rawStatus === 'paused' ? rawStatus : 'idle'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    name: String(row.name),
    role_prompt: String(row.role_prompt),
    subscriptions: parseJsonStringArray(row.subscriptions),
    status,
    max_turns: row.max_turns === null || row.max_turns === undefined ? null : Number(row.max_turns),
    max_cost_usd:
      row.max_cost_usd === null || row.max_cost_usd === undefined ? null : Number(row.max_cost_usd),
    bob_session_id:
      row.bob_session_id === null || row.bob_session_id === undefined
        ? null
        : String(row.bob_session_id),
    created_at: String(row.created_at),
  }
}

function toMemory(row: Record<string, unknown>): Memory {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    key: String(row.key),
    content: String(row.content),
    updated_at: String(row.updated_at),
  }
}

function toMessage(row: Record<string, unknown>): Message {
  const rawAuthorType = String(row.author_type)
  const author_type: MessageAuthorType =
    rawAuthorType === 'agent' || rawAuthorType === 'system' ? rawAuthorType : 'user'
  const channel: MessageChannel = row.channel === 'agents' ? 'agents' : 'user'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    thread_id: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
    author_type,
    author_name: String(row.author_name),
    body: String(row.body),
    channel,
    event_type:
      row.event_type === null || row.event_type === undefined ? null : String(row.event_type),
    mentions: parseJsonStringArray(row.mentions),
    hop_count: Number(row.hop_count ?? 0),
    created_at: String(row.created_at),
  }
}

function toRun(row: Record<string, unknown>): Run {
  const rawStatus = String(row.status)
  const status: RunStatus =
    rawStatus === 'running' ||
    rawStatus === 'completed' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled'
      ? rawStatus
      : 'queued'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    agent_id: String(row.agent_id),
    trigger_message_id:
      row.trigger_message_id === null || row.trigger_message_id === undefined
        ? null
        : String(row.trigger_message_id),
    status,
    prompt: String(row.prompt),
    output: String(row.output ?? ''),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    cost_usd: Number(row.cost_usd ?? 0),
    started_at: String(row.started_at),
    finished_at:
      row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
  }
}

function toTask(row: Record<string, unknown>): Task {
  const status: TaskStatus = row.status === 'done' ? 'done' : 'open'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    title: String(row.title),
    description: String(row.description ?? ''),
    status,
    branch_name:
      row.branch_name === null || row.branch_name === undefined ? null : String(row.branch_name),
    worktree_path:
      row.worktree_path === null || row.worktree_path === undefined
        ? null
        : String(row.worktree_path),
    pr_url: row.pr_url === null || row.pr_url === undefined ? null : String(row.pr_url),
    created_at: String(row.created_at),
    closed_at: row.closed_at === null || row.closed_at === undefined ? null : String(row.closed_at),
  }
}

function toTaskSession(row: Record<string, unknown>): TaskSession {
  return {
    task_id: String(row.task_id),
    agent_id: String(row.agent_id),
    bob_session_id: String(row.bob_session_id),
    updated_at: String(row.updated_at),
  }
}

function toApproval(row: Record<string, unknown>): Approval {
  const rawStatus = String(row.status)
  const status: ApprovalStatus =
    rawStatus === 'approved' || rawStatus === 'rejected' ? rawStatus : 'pending'
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    agent_name: String(row.agent_name),
    title: String(row.title),
    brief: String(row.brief),
    next_agent:
      row.next_agent === null || row.next_agent === undefined ? null : String(row.next_agent),
    next_prompt:
      row.next_prompt === null || row.next_prompt === undefined ? null : String(row.next_prompt),
    next_event:
      row.next_event === null || row.next_event === undefined ? null : String(row.next_event),
    status,
    decision_note:
      row.decision_note === null || row.decision_note === undefined
        ? null
        : String(row.decision_note),
    created_at: String(row.created_at),
    decided_at:
      row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
  }
}

export function createDb(dbPath?: string) {
  const resolvedPath = dbPath || process.env.OWLERY_DB_PATH || 'owlery.sqlite'
  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(path.resolve(resolvedPath))
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  const sqlite = new DatabaseSync(resolvedPath)
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec('PRAGMA journal_mode = WAL;')

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role_prompt TEXT NOT NULL,
      subscriptions TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle',
      max_turns INTEGER,
      max_cost_usd REAL,
      bob_session_id TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      branch_name TEXT,
      worktree_path TEXT,
      pr_url TEXT,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS task_sessions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      bob_session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT,
      author_type TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'user',
      event_type TEXT,
      mentions TEXT NOT NULL DEFAULT '[]',
      hop_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      trigger_message_id TEXT,
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      error TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      agent_name TEXT NOT NULL,
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      next_agent TEXT,
      next_prompt TEXT,
      next_event TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
  `)

  const allRows = (sql: string, ...params: SQLInputValue[]): Record<string, unknown>[] => {
    return sqlite.prepare(sql).all(...params) as Record<string, unknown>[]
  }

  const hasColumn = (table: string, column: string): boolean => {
    return allRows(`PRAGMA table_info(${table})`).some((col) => col.name === column)
  }

  if (!hasColumn('messages', 'channel')) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'user';")
  }
  if (!hasColumn('messages', 'task_id')) {
    sqlite.exec('ALTER TABLE messages ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;')
  }
  if (!hasColumn('runs', 'task_id')) {
    sqlite.exec('ALTER TABLE runs ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;')
  }
  if (!hasColumn('agents', 'bob_session_id')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN bob_session_id TEXT;')
  }

  const getRow = (sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined => {
    return sqlite.prepare(sql).get(...params) as Record<string, unknown> | undefined
  }

  const runSql = (sql: string, ...params: SQLInputValue[]) => {
    return sqlite.prepare(sql).run(...params)
  }

  // Projects
  function listProjects(): Project[] {
    return allRows('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').map(toProject)
  }

  function getProject(id: string): Project | null {
    const row = getRow('SELECT * FROM projects WHERE id = ?', id)
    return row ? toProject(row) : null
  }

  function createProject(input: CreateProjectInput): Project {
    const name = input.name.trim()
    const projectPath = input.path.trim()
    if (!name) throw makeDbError('Project name is required', 400)
    if (!projectPath) throw makeDbError('Project path is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()

    runSql(
      'INSERT INTO projects (id, name, path, description, created_at) VALUES (?, ?, ?, ?, ?)',
      id,
      name,
      projectPath,
      description,
      created_at,
    )
    return { id, name, path: projectPath, description, created_at }
  }

  function deleteProject(id: string): boolean {
    const info = runSql('DELETE FROM projects WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Agents
  function listAgents(projectId: string): Agent[] {
    return allRows(
      'SELECT * FROM agents WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      projectId,
    ).map(toAgent)
  }

  function getAgent(agentId: string): Agent | null {
    const row = getRow('SELECT * FROM agents WHERE id = ?', agentId)
    return row ? toAgent(row) : null
  }

  function getAgentByName(projectId: string, name: string): Agent | null {
    const row = getRow(
      'SELECT * FROM agents WHERE project_id = ? AND LOWER(name) = LOWER(?)',
      projectId,
      name.trim(),
    )
    return row ? toAgent(row) : null
  }

  function createAgent(input: CreateAgentInput): Agent {
    const name = validateAgentName(input.name)
    const role_prompt = input.role_prompt.trim()
    if (!role_prompt) throw makeDbError('Agent role_prompt is required', 400)

    const existing = getAgentByName(input.project_id, name)
    if (existing) {
      throw makeDbError(`Agent "${name}" already exists in this project`, 409)
    }

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const subscriptions = normalizeStringList(input.subscriptions)
    const status: AgentStatus = input.status ?? 'idle'
    const max_turns = input.max_turns === undefined ? null : input.max_turns
    const max_cost_usd = input.max_cost_usd === undefined ? null : input.max_cost_usd
    const bob_session_id = input.bob_session_id === undefined ? null : input.bob_session_id

    runSql(
      `INSERT INTO agents
        (id, project_id, name, role_prompt, subscriptions, status, max_turns, max_cost_usd, bob_session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      name,
      role_prompt,
      JSON.stringify(subscriptions),
      status,
      max_turns,
      max_cost_usd,
      bob_session_id,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      name,
      role_prompt,
      subscriptions,
      status,
      max_turns,
      max_cost_usd,
      bob_session_id,
      created_at,
    }
  }

  function updateAgent(agentId: string, input: UpdateAgentInput): Agent | null {
    const existing = getAgent(agentId)
    if (!existing) return null

    const nextName = input.name !== undefined ? validateAgentName(input.name) : existing.name
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const collision = getAgentByName(existing.project_id, nextName)
      if (collision && collision.id !== existing.id) {
        throw makeDbError(`Agent "${nextName}" already exists in this project`, 409)
      }
    }

    const nextRolePrompt =
      input.role_prompt !== undefined ? input.role_prompt.trim() : existing.role_prompt
    if (!nextRolePrompt) throw makeDbError('Agent role_prompt cannot be empty', 400)

    const nextSubscriptions =
      input.subscriptions !== undefined
        ? normalizeStringList(input.subscriptions)
        : existing.subscriptions
    const nextStatus = input.status ?? existing.status
    const nextMaxTurns = input.max_turns !== undefined ? input.max_turns : existing.max_turns
    const nextMaxCostUsd =
      input.max_cost_usd !== undefined ? input.max_cost_usd : existing.max_cost_usd
    const nextBobSessionId =
      input.bob_session_id !== undefined ? input.bob_session_id : existing.bob_session_id

    runSql(
      `UPDATE agents
       SET name = ?, role_prompt = ?, subscriptions = ?, status = ?, max_turns = ?, max_cost_usd = ?, bob_session_id = ?
       WHERE id = ?`,
      nextName,
      nextRolePrompt,
      JSON.stringify(nextSubscriptions),
      nextStatus,
      nextMaxTurns,
      nextMaxCostUsd,
      nextBobSessionId,
      agentId,
    )
    return {
      ...existing,
      name: nextName,
      role_prompt: nextRolePrompt,
      subscriptions: nextSubscriptions,
      status: nextStatus,
      max_turns: nextMaxTurns,
      max_cost_usd: nextMaxCostUsd,
      bob_session_id: nextBobSessionId,
    }
  }

  function deleteAgent(agentId: string): boolean {
    const info = runSql('DELETE FROM agents WHERE id = ?', agentId)
    return Number(info.changes) > 0
  }

  // Memories
  function listMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listProjectMemories(projectId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL ORDER BY updated_at DESC, rowid DESC',
      projectId,
    ).map(toMemory)
  }

  function listAgentMemories(projectId: string, agentId: string): Memory[] {
    return allRows(
      'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? ORDER BY updated_at DESC, rowid DESC',
      projectId,
      agentId,
    ).map(toMemory)
  }

  function getMemory(memId: string): Memory | null {
    const row = getRow('SELECT * FROM memories WHERE id = ?', memId)
    return row ? toMemory(row) : null
  }

  function createMemory(input: CreateMemoryInput): Memory {
    const key = input.key.trim()
    if (!key) throw makeDbError('Memory key is required', 400)
    const content = input.content
    const agent_id = input.agent_id ?? null
    const id = crypto.randomUUID()
    const updated_at = new Date().toISOString()

    runSql(
      'INSERT INTO memories (id, project_id, agent_id, key, content, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.project_id,
      agent_id,
      key,
      content,
      updated_at,
    )
    return { id, project_id: input.project_id, agent_id, key, content, updated_at }
  }

  function updateMemory(memId: string, input: UpdateMemoryInput): Memory | null {
    const existing = getMemory(memId)
    if (!existing) return null

    const nextKey = input.key !== undefined ? input.key.trim() : existing.key
    if (!nextKey) throw makeDbError('Memory key cannot be empty', 400)
    const nextContent = input.content !== undefined ? input.content : existing.content
    const nextAgentId = input.agent_id !== undefined ? input.agent_id : existing.agent_id
    const updated_at = new Date().toISOString()

    runSql(
      'UPDATE memories SET agent_id = ?, key = ?, content = ?, updated_at = ? WHERE id = ?',
      nextAgentId,
      nextKey,
      nextContent,
      updated_at,
      memId,
    )
    return {
      ...existing,
      agent_id: nextAgentId,
      key: nextKey,
      content: nextContent,
      updated_at,
    }
  }

  function upsertMemory(
    projectId: string,
    agentId: string | null,
    key: string,
    content: string,
  ): Memory {
    const trimmedKey = key.trim()
    if (!trimmedKey) throw makeDbError('Memory key is required', 400)

    const existingRow =
      agentId === null
        ? getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id IS NULL AND key = ?',
            projectId,
            trimmedKey,
          )
        : getRow(
            'SELECT * FROM memories WHERE project_id = ? AND agent_id = ? AND key = ?',
            projectId,
            agentId,
            trimmedKey,
          )

    if (existingRow) {
      const updated_at = new Date().toISOString()
      runSql(
        'UPDATE memories SET content = ?, updated_at = ? WHERE id = ?',
        content,
        updated_at,
        String(existingRow.id),
      )
      return {
        ...toMemory(existingRow),
        content,
        updated_at,
      }
    }

    return createMemory({
      project_id: projectId,
      agent_id: agentId,
      key: trimmedKey,
      content,
    })
  }

  function deleteMemory(memId: string): boolean {
    const info = runSql('DELETE FROM memories WHERE id = ?', memId)
    return Number(info.changes) > 0
  }

  // Tasks
  function listTasks(projectId: string, status?: TaskStatus): Task[] {
    if (status === 'open' || status === 'done') {
      return allRows(
        'SELECT * FROM tasks WHERE project_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC',
        projectId,
        status,
      ).map(toTask)
    }
    return allRows(
      'SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC',
      projectId,
    ).map(toTask)
  }

  function getTask(id: string): Task | null {
    const row = getRow('SELECT * FROM tasks WHERE id = ?', id)
    return row ? toTask(row) : null
  }

  function createTask(input: CreateTaskInput): Task {
    const title = input.title.trim()
    if (!title) throw makeDbError('Task title is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()
    const status: TaskStatus = input.status === 'done' ? 'done' : 'open'
    const branch_name = input.branch_name ?? null
    const worktree_path = input.worktree_path ?? null
    const pr_url = input.pr_url ?? null
    const closed_at = status === 'done' ? created_at : null

    runSql(
      `INSERT INTO tasks
        (id, project_id, title, description, status, branch_name, worktree_path, pr_url, created_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      title,
      description,
      status,
      branch_name,
      worktree_path,
      pr_url,
      created_at,
      closed_at,
    )
    return {
      id,
      project_id: input.project_id,
      title,
      description,
      status,
      branch_name,
      worktree_path,
      pr_url,
      created_at,
      closed_at,
    }
  }

  function updateTask(id: string, input: UpdateTaskInput): Task | null {
    const existing = getTask(id)
    if (!existing) return null

    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title
    if (!nextTitle) throw makeDbError('Task title cannot be empty', 400)
    const nextDescription =
      input.description !== undefined ? input.description.trim() : existing.description
    const nextStatus: TaskStatus = input.status ?? existing.status
    const nextBranchName =
      input.branch_name !== undefined ? input.branch_name : existing.branch_name
    const nextWorktreePath =
      input.worktree_path !== undefined ? input.worktree_path : existing.worktree_path
    const nextPrUrl = input.pr_url !== undefined ? input.pr_url : existing.pr_url
    const nextClosedAt =
      input.closed_at !== undefined
        ? input.closed_at
        : nextStatus === 'done'
          ? existing.closed_at ?? new Date().toISOString()
          : null

    runSql(
      `UPDATE tasks
       SET title = ?, description = ?, status = ?, branch_name = ?, worktree_path = ?, pr_url = ?, closed_at = ?
       WHERE id = ?`,
      nextTitle,
      nextDescription,
      nextStatus,
      nextBranchName,
      nextWorktreePath,
      nextPrUrl,
      nextClosedAt,
      id,
    )
    return {
      ...existing,
      title: nextTitle,
      description: nextDescription,
      status: nextStatus,
      branch_name: nextBranchName,
      worktree_path: nextWorktreePath,
      pr_url: nextPrUrl,
      closed_at: nextClosedAt,
    }
  }

  function deleteTask(id: string): boolean {
    const info = runSql('DELETE FROM tasks WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  // Task Sessions
  function getTaskSession(taskId: string, agentId: string): TaskSession | null {
    const row = getRow(
      'SELECT * FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return row ? toTaskSession(row) : null
  }

  function listTaskSessions(taskId: string): TaskSession[] {
    return allRows(
      'SELECT * FROM task_sessions WHERE task_id = ? ORDER BY updated_at DESC',
      taskId,
    ).map(toTaskSession)
  }

  function listProjectTaskSessions(projectId: string): TaskSession[] {
    return allRows(
      `SELECT ts.* FROM task_sessions ts
       INNER JOIN tasks t ON t.id = ts.task_id
       WHERE t.project_id = ?
       ORDER BY ts.updated_at DESC`,
      projectId,
    ).map(toTaskSession)
  }

  function upsertTaskSession(taskId: string, agentId: string, bobSessionId: string): TaskSession {
    const updated_at = new Date().toISOString()
    runSql(
      `INSERT INTO task_sessions (task_id, agent_id, bob_session_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(task_id, agent_id) DO UPDATE SET
         bob_session_id = excluded.bob_session_id,
         updated_at = excluded.updated_at`,
      taskId,
      agentId,
      bobSessionId,
      updated_at,
    )
    return { task_id: taskId, agent_id: agentId, bob_session_id: bobSessionId, updated_at }
  }

  function deleteTaskSession(taskId: string, agentId: string): boolean {
    const info = runSql(
      'DELETE FROM task_sessions WHERE task_id = ? AND agent_id = ?',
      taskId,
      agentId,
    )
    return Number(info.changes) > 0
  }

  function deleteTaskSessionsForTask(taskId: string): number {
    const info = runSql('DELETE FROM task_sessions WHERE task_id = ?', taskId)
    return Number(info.changes)
  }

  // Messages
  function listMessages(
    projectId: string,
    limit?: number,
    channel?: MessageChannel,
    taskId?: string | null,
  ): Message[] {
    const conditions: string[] = ['project_id = ?']
    const params: SQLInputValue[] = [projectId]

    if (channel === 'user' || channel === 'agents') {
      conditions.push('channel = ?')
      params.push(channel)
    }
    if (taskId === null) {
      conditions.push('task_id IS NULL')
    } else if (typeof taskId === 'string') {
      conditions.push('task_id = ?')
      params.push(taskId)
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`

    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      const rows = allRows(
        `SELECT * FROM (
          SELECT *, rowid AS _rowid FROM messages ${whereClause} ORDER BY created_at DESC, rowid DESC LIMIT ?
        ) ORDER BY created_at ASC, _rowid ASC`,
        ...params,
        Math.floor(limit),
      )
      return rows.map(toMessage)
    }
    return allRows(
      `SELECT * FROM messages ${whereClause} ORDER BY created_at ASC, rowid ASC`,
      ...params,
    ).map(toMessage)
  }

  function getMessage(messageId: string): Message | null {
    const row = getRow('SELECT * FROM messages WHERE id = ?', messageId)
    return row ? toMessage(row) : null
  }

  function createMessage(input: CreateMessageInput): Message {
    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const thread_id = input.thread_id ?? null
    const channel: MessageChannel = input.channel === 'agents' ? 'agents' : 'user'
    const event_type = input.event_type ? input.event_type.trim() || null : null
    const mentions = normalizeStringList(
      Array.isArray(input.mentions)
        ? input.mentions.map((m) => (typeof m === 'string' ? m.toLowerCase() : m))
        : undefined,
    )
    const hop_count = Number.isFinite(input.hop_count) ? Math.max(0, Math.floor(input.hop_count!)) : 0

    runSql(
      `INSERT INTO messages
        (id, project_id, task_id, thread_id, author_type, author_name, body, channel, event_type, mentions, hop_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      thread_id,
      input.author_type,
      input.author_name,
      input.body,
      channel,
      event_type,
      JSON.stringify(mentions),
      hop_count,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      thread_id,
      author_type: input.author_type,
      author_name: input.author_name,
      body: input.body,
      channel,
      event_type,
      mentions,
      hop_count,
      created_at,
    }
  }

  // Runs
  function listRuns(projectId: string, taskId?: string | null): Run[] {
    if (taskId === null) {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id IS NULL ORDER BY started_at DESC, rowid DESC',
        projectId,
      ).map(toRun)
    }
    if (typeof taskId === 'string') {
      return allRows(
        'SELECT * FROM runs WHERE project_id = ? AND task_id = ? ORDER BY started_at DESC, rowid DESC',
        projectId,
        taskId,
      ).map(toRun)
    }
    return allRows(
      'SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC, rowid DESC',
      projectId,
    ).map(toRun)
  }

  function getRun(runId: string): Run | null {
    const row = getRow('SELECT * FROM runs WHERE id = ?', runId)
    return row ? toRun(row) : null
  }

  function createRun(input: CreateRunInput): Run {
    const id = crypto.randomUUID()
    const task_id = input.task_id ?? null
    const started_at = input.started_at ?? new Date().toISOString()
    const status: RunStatus = input.status ?? 'queued'
    const trigger_message_id = input.trigger_message_id ?? null
    const output = input.output ?? ''
    const error = input.error ?? null
    const cost_usd = Number.isFinite(input.cost_usd) ? Number(input.cost_usd) : 0
    const finished_at = input.finished_at ?? null

    runSql(
      `INSERT INTO runs
        (id, project_id, task_id, agent_id, trigger_message_id, status, prompt, output, error, cost_usd, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.project_id,
      task_id,
      input.agent_id,
      trigger_message_id,
      status,
      input.prompt,
      output,
      error,
      cost_usd,
      started_at,
      finished_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id: input.agent_id,
      trigger_message_id,
      status,
      prompt: input.prompt,
      output,
      error,
      cost_usd,
      started_at,
      finished_at,
    }
  }

  function updateRun(runId: string, input: UpdateRunInput): Run | null {
    const existing = getRun(runId)
    if (!existing) return null

    const nextStatus = input.status ?? existing.status
    const nextPrompt = input.prompt !== undefined ? input.prompt : existing.prompt
    const nextOutput = input.output !== undefined ? input.output : existing.output
    const nextError = input.error !== undefined ? input.error : existing.error
    const nextCostUsd =
      input.cost_usd !== undefined && Number.isFinite(input.cost_usd)
        ? Number(input.cost_usd)
        : existing.cost_usd
    const nextStartedAt = input.started_at ?? existing.started_at
    const nextFinishedAt =
      input.finished_at !== undefined ? input.finished_at : existing.finished_at

    runSql(
      `UPDATE runs
       SET status = ?, prompt = ?, output = ?, error = ?, cost_usd = ?, started_at = ?, finished_at = ?
       WHERE id = ?`,
      nextStatus,
      nextPrompt,
      nextOutput,
      nextError,
      nextCostUsd,
      nextStartedAt,
      nextFinishedAt,
      runId,
    )
    return {
      ...existing,
      status: nextStatus,
      prompt: nextPrompt,
      output: nextOutput,
      error: nextError,
      cost_usd: nextCostUsd,
      started_at: nextStartedAt,
      finished_at: nextFinishedAt,
    }
  }

  // Approvals
  function listApprovals(projectId: string, status?: ApprovalStatus): Approval[] {
    if (status === 'pending' || status === 'approved' || status === 'rejected') {
      return allRows(
        `SELECT * FROM approvals
         WHERE project_id = ? AND status = ?
         ORDER BY created_at DESC, rowid DESC`,
        projectId,
        status,
      ).map(toApproval)
    }
    return allRows(
      `SELECT * FROM approvals
       WHERE project_id = ?
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC`,
      projectId,
    ).map(toApproval)
  }

  function getApproval(id: string): Approval | null {
    const row = getRow('SELECT * FROM approvals WHERE id = ?', id)
    return row ? toApproval(row) : null
  }

  function createApproval(input: CreateApprovalInput): Approval {
    const title = input.title.trim()
    const brief = input.brief.trim()
    const agent_name = input.agent_name.trim()
    if (!title) throw makeDbError('Approval title is required', 400)
    if (!brief) throw makeDbError('Approval brief is required', 400)
    if (!agent_name) throw makeDbError('Approval agent_name is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const task_id = input.task_id ?? null
    const agent_id = input.agent_id ?? null
    const next_agent = input.next_agent?.replace(/^@+/, '').trim() || null
    const next_prompt = input.next_prompt?.trim() || null
    const next_event = input.next_event?.trim() || null
    const status: ApprovalStatus = 'pending'

    runSql(
      `INSERT INTO approvals
        (id, project_id, task_id, agent_id, agent_name, title, brief, next_agent, next_prompt, next_event, status, decision_note, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      id,
      input.project_id,
      task_id,
      agent_id,
      agent_name,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      status,
      created_at,
    )
    return {
      id,
      project_id: input.project_id,
      task_id,
      agent_id,
      agent_name,
      title,
      brief,
      next_agent,
      next_prompt,
      next_event,
      status,
      decision_note: null,
      created_at,
      decided_at: null,
    }
  }

  function decideApproval(id: string, input: DecideApprovalInput): Approval | null {
    const existing = getApproval(id)
    if (!existing) return null
    const decision_note = input.decision_note?.trim() || null
    const decided_at = new Date().toISOString()

    runSql(
      'UPDATE approvals SET status = ?, decision_note = ?, decided_at = ? WHERE id = ?',
      input.status,
      decision_note,
      decided_at,
      id,
    )
    return {
      ...existing,
      status: input.status,
      decision_note,
      decided_at,
    }
  }

  function close(): void {
    sqlite.close()
  }

  return {
    dbPath: resolvedPath,
    close,
    listProjects,
    getProject,
    createProject,
    deleteProject,
    listAgents,
    getAgent,
    getAgentByName,
    createAgent,
    updateAgent,
    deleteAgent,
    listMemories,
    listProjectMemories,
    listAgentMemories,
    getMemory,
    createMemory,
    updateMemory,
    upsertMemory,
    deleteMemory,
    listTasks,
    getTask,
    createTask,
    updateTask,
    deleteTask,
    getTaskSession,
    listTaskSessions,
    listProjectTaskSessions,
    upsertTaskSession,
    deleteTaskSession,
    deleteTaskSessionsForTask,
    listMessages,
    getMessage,
    createMessage,
    listRuns,
    getRun,
    createRun,
    updateRun,
    listApprovals,
    getApproval,
    createApproval,
    decideApproval,
  }
}

export type OwleryDb = ReturnType<typeof createDb>
