import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { SseEvent } from '../../shared/types/events.ts'
import type {
  ProcessLogEntry,
  ProcessLogStream,
  ProcessLogStreamFrame,
  ProcessLogsResponse,
  RunConfigKind,
  StartTaskProcessInput,
  StartTaskProcessResult,
  TaskProcess,
  TaskProcessStatus,
} from '../../shared/types/processes.ts'
import type { SpawnFn } from '../bob/types.ts'
import type { OwleryDb } from '../db.ts'
import {
  normalizeOptionalNullableString,
  normalizeRunConfigCommand,
  normalizeRunConfigCwdRel,
  normalizeRunConfigEnv,
  normalizeRunConfigKind,
  normalizeRunConfigName,
  normalizeRunConfigPortNames,
  normalizeRunConfigReadyPattern,
} from '../db/connection.ts'
import { resolveProjectRunConfigs } from '../runConfigs.ts'
import { createTaskWorktreeAsync, isGitRepo } from '../worktree.ts'
import { createPortAllocator } from './portAllocator.ts'

export type { SpawnFn }

export interface ProcessManagerOptions {
  db: OwleryDb
  emit: (event: SseEvent) => void
  worktreeRoot?: string
  logRoot?: string
  maxProcessesPerTask?: number
  maxLogBytes?: number
  portRange?: string
  spawnFn?: SpawnFn
}

export interface ProcessManager {
  reconcileOnStartup(): void
  listTaskProcesses(taskId: string): TaskProcess[]
  getTaskProcess(taskId: string, processId: string): TaskProcess | null
  startProcess(taskId: string, input: StartTaskProcessInput): Promise<StartTaskProcessResult>
  stopProcess(taskId: string, processId: string): Promise<TaskProcess>
  restartProcess(
    taskId: string,
    processId: string,
    opts?: { wait_for?: string; wait_port?: boolean; timeout_sec?: number },
  ): Promise<StartTaskProcessResult>
  deleteProcess(taskId: string, processId: string, opts?: { force?: boolean }): Promise<boolean>
  queryLogs(
    taskId: string,
    processId: string,
    opts?: {
      tail?: number
      head?: number
      afterSeq?: number
      grep?: string
      stream?: string
      since?: string
    },
  ): Promise<ProcessLogsResponse>
  readLogFileRaw(taskId: string, processId: string): Promise<{ filename: string; text: string }>
  subscribeLogs(
    taskId: string,
    processId: string,
    afterSeq: number,
    listener: (frame: ProcessLogStreamFrame) => void,
  ): { snapshot: ProcessLogStreamFrame; unsubscribe: () => void }
  stopTaskProcesses(taskId: string, opts?: { deleteLogs?: boolean }): Promise<void>
  stopProjectProcesses(projectId: string, opts?: { deleteLogs?: boolean }): Promise<void>
  shutdown(): Promise<void>
}

interface HttpError extends Error {
  statusCode?: number
}

interface ActiveProcess {
  process: TaskProcess
  child: ChildProcess
  readyRegex: RegExp | null
  logFd: number | null
  bytesWritten: number
  truncated: boolean
  lineSeq: number
  ringStartSeq: number
  ring: ProcessLogEntry[]
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  stdoutPartial: string
  stderrPartial: string
  pendingSseEntries: ProcessLogEntry[]
  flushTimer: NodeJS.Timeout | null
  killTimer: NodeJS.Timeout | null
  subscribers: Set<(frame: ProcessLogStreamFrame) => void>
  urlsSet: Set<string>
  stopRequested: boolean
  finalized: boolean
  exitPromise: Promise<TaskProcess>
  resolveExit: (proc: TaskProcess) => void
  waiters: Set<(event: { type: 'line'; entry: ProcessLogEntry } | { type: 'status' } | { type: 'exit' }) => void>
}

const DEFAULT_MAX_PROCESSES_PER_TASK = 8
const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024
const RING_BUFFER_MAX_LINES = 2000
const SSE_BATCH_MS = 75
const SIGKILL_GRACE_MS = 3000
const STOP_WAIT_SAFETY_MS = 5000
const WAIT_PORT_POLL_MS = 150
const WAIT_DEFAULT_TIMEOUT_SEC = 30
const WAIT_MIN_TIMEOUT_SEC = 1
const WAIT_MAX_TIMEOUT_SEC = 300
const WAIT_TAIL_LINES = 40
const DEFAULT_QUERY_TAIL = 500
const DEFAULT_SNAPSHOT_TAIL = 500
const MAX_DETECTED_URLS = 16

const ANSI_STRIP_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
const LOCAL_URL_RE =
  /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):(\d+)(?:\/[^\s"'<>)\]]*)?/gi
const NAMED_PORT_TEMPLATE_RE = /\{\{PORT:([A-Za-z_][A-Za-z0-9_]*)\}\}/gi
const ANY_PORT_TEMPLATE_RE = /\{\{PORT(?::[A-Za-z_][A-Za-z0-9_]*)?\}\}/i
const BARE_PORT_TEMPLATE_RE = /\{\{PORT\}\}/i
const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+\[(stdout|stderr|system)\]\s?(.*)$/
const VALID_LOG_STREAMS = new Set<string>(['stdout', 'stderr', 'system', 'all'])
const RELATIVE_SINCE_RE = /^(\d+)\s*(ms|s|m|h|d)$/i

function makeError(message: string, statusCode: number): HttpError {
  const err = new Error(message) as HttpError
  err.statusCode = statusCode
  return err
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const num = Number.parseInt(raw, 10)
  return Number.isInteger(num) && num > 0 ? num : fallback
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_STRIP_RE, '')
}

function slugifyName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || 'proc'
}

function sanitizeTaskDirName(taskId: string): string {
  const cleaned = taskId.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return crypto.createHash('sha256').update(taskId).digest('hex').slice(0, 16)
  }
  return cleaned
}

function isContainedWithin(rootDir: string, targetPath: string): boolean {
  const absRoot = path.resolve(rootDir)
  const absTarget = path.resolve(targetPath)
  const rel = path.relative(absRoot, absTarget)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isRealpathContained(rootDir: string, targetPath: string): boolean {
  try {
    return isContainedWithin(fs.realpathSync(rootDir), fs.realpathSync(targetPath))
  } catch {
    return false
  }
}

function isLogFileContained(logRoot: string, logPath: string): boolean {
  if (!isContainedWithin(logRoot, logPath)) return false
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(logPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      const parent = path.dirname(logPath)
      if (fs.existsSync(parent) && !isRealpathContained(logRoot, parent)) return false
      return true
    }
    return false
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) return false
  return isRealpathContained(logRoot, logPath)
}

function normalizeLocalUrl(rawUrl: string): string {
  return rawUrl
    .replace(/^(https?:\/\/)0\.0\.0\.0(?=:)/i, '$1127.0.0.1')
    .replace(/^(https?:\/\/)\[::1?\](?=:)/i, '$1127.0.0.1')
    .replace(/[.,;:]+$/, '')
}

function extractLocalUrls(text: string): string[] {
  const clean = stripAnsi(text)
  const found: string[] = []
  LOCAL_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LOCAL_URL_RE.exec(clean)) !== null) {
    const normalized = normalizeLocalUrl(match[0])
    if (normalized) found.push(normalized)
  }
  return found
}

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const withoutExport = trimmed.replace(/^export\s+/, '')
    const match = withoutExport.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match) continue
    const key = match[1]
    if (!key || key.includes('\0') || key.includes('=')) continue
    let value = match[2] ?? ''

    if (value.startsWith('"')) {
      let parsed = ''
      let closed = false
      for (let i = 1; i < value.length; i += 1) {
        const ch = value[i]
        if (ch === '\\' && i + 1 < value.length) {
          const next = value[i + 1]
          if (next === 'n') parsed += '\n'
          else if (next === 'r') parsed += '\r'
          else if (next === 't') parsed += '\t'
          else parsed += next
          i += 1
          continue
        }
        if (ch === '"') {
          closed = true
          break
        }
        parsed += ch
      }
      value = closed ? parsed : value.slice(1)
    } else if (value.startsWith("'")) {
      const endIdx = value.indexOf("'", 1)
      value = endIdx >= 0 ? value.slice(1, endIdx) : value.slice(1)
    } else {
      const commentIdx = value.search(/\s+#/)
      if (commentIdx >= 0) {
        value = value.slice(0, commentIdx)
      }
      value = value.trim()
    }

    if (!value.includes('\0')) {
      result[key] = value
    }
  }
  return result
}

function parseLogFileEntries(filePath: string): ProcessLogEntry[] {
  let content: string
  try {
    if (!fs.existsSync(filePath)) return []
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  if (!content) return []

  const rawLines = content.split(/\r?\n/)
  const entries: ProcessLogEntry[] = []
  let lastTs = ''
  let seq = 0

  for (const rawLine of rawLines) {
    if (rawLine === '') continue
    seq += 1
    const match = rawLine.match(LOG_LINE_RE)
    if (match) {
      lastTs = match[1]
      entries.push({
        seq,
        ts: match[1],
        stream: match[2] as ProcessLogStream,
        text: match[3],
      })
    } else {
      entries.push({
        seq,
        ts: lastTs,
        stream: 'system',
        text: rawLine,
      })
    }
  }

  return entries
}

function parseSinceCutoffMs(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null
  const trimmed = raw.trim()
  const relMatch = trimmed.match(RELATIVE_SINCE_RE)
  if (relMatch) {
    const amount = Number.parseInt(relMatch[1], 10)
    const unit = relMatch[2].toLowerCase()
    const multiplier =
      unit === 'ms'
        ? 1
        : unit === 's'
          ? 1000
          : unit === 'm'
            ? 60_000
            : unit === 'h'
              ? 3_600_000
              : 86_400_000
    return Date.now() - amount * multiplier
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) {
    throw makeError(`Invalid since filter "${raw}"`, 400)
  }
  return parsed
}

function buildGrepMatcher(raw: string | undefined): ((text: string) => boolean) | null {
  if (!raw) return null
  try {
    const re = new RegExp(raw, 'i')
    return (text: string) => re.test(stripAnsi(text))
  } catch {
    const needle = raw.toLowerCase()
    return (text: string) => stripAnsi(text).toLowerCase().includes(needle)
  }
}

function probeTcpPort(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function collectTemplatePortRefs(texts: string[]): { named: string[]; hasBarePort: boolean } {
  const named: string[] = []
  const seen = new Set<string>()
  let hasBarePort = false
  for (const text of texts) {
    if (!text) continue
    if (BARE_PORT_TEMPLATE_RE.test(text)) hasBarePort = true
    NAMED_PORT_TEMPLATE_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = NAMED_PORT_TEMPLATE_RE.exec(text)) !== null) {
      const portName = match[1]
      const upper = portName.toUpperCase()
      if (!seen.has(upper)) {
        seen.add(upper)
        named.push(portName)
      }
    }
  }
  return { named, hasBarePort }
}

function hasPortKeyCI(names: string[], target: string): boolean {
  const upper = target.toUpperCase()
  return names.some((n) => n.toUpperCase() === upper)
}

function isRunningStatus(status: TaskProcessStatus): boolean {
  return status === 'starting' || status === 'running'
}

export function createProcessManager(options: ProcessManagerOptions): ProcessManager {
  const { db, emit, worktreeRoot } = options
  const logRoot = path.resolve(
    options.logRoot || process.env.OWLERY_LOG_ROOT || path.join(os.homedir(), '.owlery', 'logs'),
  )
  const maxProcessesPerTask =
    options.maxProcessesPerTask ??
    parsePositiveIntEnv(process.env.OWLERY_MAX_TASK_PROCESSES, DEFAULT_MAX_PROCESSES_PER_TASK)
  const maxLogBytes =
    options.maxLogBytes ??
    parsePositiveIntEnv(process.env.OWLERY_MAX_PROCESS_LOG_BYTES, DEFAULT_MAX_LOG_BYTES)
  const spawnFn: SpawnFn = options.spawnFn ?? spawn
  const portAllocator = createPortAllocator({ range: options.portRange })

  const active = new Map<string, ActiveProcess>()
  const launchSpecs = new Map<string, { spec: StartTaskProcessInput; fallback: StartTaskProcessInput }>()
  const pendingStartsByTask = new Map<string, Set<string>>()
  const waiterCleanups = new Set<() => void>()
  let shuttingDown = false

  function safeEmit(event: SseEvent): void {
    try {
      emit(event)
    } catch {
      // Never break process lifecycle on SSE listener errors.
    }
  }

  function emitUpdated(proc: TaskProcess): void {
    safeEmit({
      type: 'task_process.updated',
      projectId: proc.project_id,
      taskId: proc.task_id,
      process: proc,
      payload: proc,
    })
  }

  function emitDeleted(proc: TaskProcess): void {
    safeEmit({
      type: 'task_process.deleted',
      projectId: proc.project_id,
      taskId: proc.task_id,
      processId: proc.id,
      payload: { id: proc.id, task_id: proc.task_id },
    })
  }

  function notifyWaiters(
    ap: ActiveProcess,
    event: { type: 'line'; entry: ProcessLogEntry } | { type: 'status' } | { type: 'exit' },
  ): void {
    for (const waiter of Array.from(ap.waiters)) {
      try {
        waiter(event)
      } catch {
        // ignore waiter exceptions
      }
    }
  }

  function broadcastSubscribers(ap: ActiveProcess, frame: ProcessLogStreamFrame): void {
    for (const listener of Array.from(ap.subscribers)) {
      try {
        listener(frame)
      } catch {
        // ignore subscriber exceptions
      }
    }
  }

  function flushPendingSse(ap: ActiveProcess): void {
    if (ap.flushTimer) {
      clearTimeout(ap.flushTimer)
      ap.flushTimer = null
    }
    if (ap.pendingSseEntries.length === 0) return
    const batch = ap.pendingSseEntries.splice(0, ap.pendingSseEntries.length)
    broadcastSubscribers(ap, {
      type: 'log',
      entries: batch,
      last_seq: ap.lineSeq,
      truncated: ap.truncated,
    })
  }

  function scheduleSseFlush(ap: ActiveProcess): void {
    if (ap.flushTimer || ap.subscribers.size === 0) return
    ap.flushTimer = setTimeout(() => {
      flushPendingSse(ap)
    }, SSE_BATCH_MS)
  }

  function closeLogFd(ap: ActiveProcess): void {
    if (ap.logFd === null) return
    const fd = ap.logFd
    ap.logFd = null
    try {
      fs.closeSync(fd)
    } catch {
      // ignore close errors
    }
  }

  function writeLineToDisk(ap: ActiveProcess, formattedLine: string): boolean {
    if (ap.truncated || ap.logFd === null) return false
    const lineBytes = Buffer.byteLength(formattedLine, 'utf8')
    if (ap.bytesWritten + lineBytes > maxLogBytes) {
      ap.truncated = true
      const markerTs = new Date().toISOString()
      const markerText = `[log truncated: exceeded ${maxLogBytes} bytes]`
      const markerLine = `${markerTs} [system] ${markerText}\n`
      try {
        fs.writeSync(ap.logFd, markerLine, undefined, 'utf8')
        ap.bytesWritten += Buffer.byteLength(markerLine, 'utf8')
      } catch {
        // ignore disk write errors
      }
      closeLogFd(ap)
      const updated = db.updateTaskProcess(ap.process.id, { log_truncated: true })
      if (updated) {
        ap.process = updated
      } else {
        ap.process = { ...ap.process, log_truncated: true }
      }
      emitUpdated(ap.process)
      broadcastSubscribers(ap, { type: 'status', process: ap.process })
      // Record marker in ring buffer without re-entering writeLineToDisk.
      pushEntryToMemory(ap, markerTs, 'system', markerText)
      return false
    }
    try {
      fs.writeSync(ap.logFd, formattedLine, undefined, 'utf8')
      ap.bytesWritten += lineBytes
      return true
    } catch {
      return false
    }
  }

  function pushEntryToMemory(
    ap: ActiveProcess,
    ts: string,
    stream: ProcessLogStream,
    text: string,
  ): ProcessLogEntry {
    ap.lineSeq += 1
    const entry: ProcessLogEntry = {
      seq: ap.lineSeq,
      ts,
      stream,
      text,
    }
    ap.ring.push(entry)
    if (ap.ring.length > RING_BUFFER_MAX_LINES) {
      const overflow = ap.ring.length - RING_BUFFER_MAX_LINES
      ap.ring.splice(0, overflow)
      ap.ringStartSeq = ap.ring[0]?.seq ?? ap.lineSeq + 1
    }
    if (ap.subscribers.size > 0) {
      ap.pendingSseEntries.push(entry)
      scheduleSseFlush(ap)
    }
    return entry
  }

  function handleSignalsOnLine(ap: ActiveProcess, entry: ProcessLogEntry): void {
    let changed = false
    const patch: { urls?: string[]; status?: TaskProcessStatus } = {}

    const urls = extractLocalUrls(entry.text)
    if (urls.length > 0 && ap.urlsSet.size < MAX_DETECTED_URLS) {
      let added = false
      for (const url of urls) {
        if (ap.urlsSet.size >= MAX_DETECTED_URLS) break
        if (!ap.urlsSet.has(url)) {
          ap.urlsSet.add(url)
          added = true
        }
      }
      if (added) {
        patch.urls = Array.from(ap.urlsSet)
        changed = true
      }
    }

    if (
      ap.process.status === 'starting' &&
      ap.readyRegex &&
      !ap.stopRequested &&
      !ap.finalized &&
      ap.readyRegex.test(stripAnsi(entry.text))
    ) {
      patch.status = 'running'
      changed = true
    }

    if (changed) {
      const updated = db.updateTaskProcess(ap.process.id, patch)
      ap.process = updated ?? { ...ap.process, ...patch }
      emitUpdated(ap.process)
      broadcastSubscribers(ap, { type: 'status', process: ap.process })
      notifyWaiters(ap, { type: 'status' })
    }
  }

  function appendLogLine(ap: ActiveProcess, stream: ProcessLogStream, text: string): ProcessLogEntry {
    const ts = new Date().toISOString()
    const formatted = `${ts} [${stream}] ${text}\n`
    if (!ap.truncated) {
      writeLineToDisk(ap, formatted)
    }
    const entry = pushEntryToMemory(ap, ts, stream, text)
    handleSignalsOnLine(ap, entry)
    notifyWaiters(ap, { type: 'line', entry })
    return entry
  }

  function consumeStreamChunk(ap: ActiveProcess, stream: 'stdout' | 'stderr', chunk: Buffer | string): void {
    const decoder = stream === 'stdout' ? ap.stdoutDecoder : ap.stderrDecoder
    const decoded = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    const combined = (stream === 'stdout' ? ap.stdoutPartial : ap.stderrPartial) + decoded
    const normalized = combined.replace(/\r\n/g, '\n')
    const lines = normalized.split('\n')
    const remainder = lines.pop() ?? ''
    if (stream === 'stdout') {
      ap.stdoutPartial = remainder
    } else {
      ap.stderrPartial = remainder
    }
    for (const line of lines) {
      appendLogLine(ap, stream, line)
    }
  }

  function flushStreamRemainders(ap: ActiveProcess): void {
    const outTail = ap.stdoutPartial + ap.stdoutDecoder.end()
    ap.stdoutPartial = ''
    if (outTail) {
      for (const line of outTail.replace(/\r\n/g, '\n').split('\n')) {
        if (line !== '') appendLogLine(ap, 'stdout', line)
      }
    }
    const errTail = ap.stderrPartial + ap.stderrDecoder.end()
    ap.stderrPartial = ''
    if (errTail) {
      for (const line of errTail.replace(/\r\n/g, '\n').split('\n')) {
        if (line !== '') appendLogLine(ap, 'stderr', line)
      }
    }
  }

  function finalizeProcess(
    ap: ActiveProcess,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (ap.finalized) return
    ap.finalized = true

    if (ap.killTimer) {
      clearTimeout(ap.killTimer)
      ap.killTimer = null
    }

    flushStreamRemainders(ap)
    flushPendingSse(ap)
    closeLogFd(ap)
    portAllocator.release(ap.process.ports)

    const status: TaskProcessStatus = ap.stopRequested
      ? 'stopped'
      : exitCode === 0
        ? 'exited'
        : 'failed'
    const endedAt = new Date().toISOString()

    const updated = db.updateTaskProcess(ap.process.id, {
      status,
      pid: null,
      exit_code: exitCode,
      signal: signal ?? null,
      urls: Array.from(ap.urlsSet),
      log_truncated: ap.truncated,
      ended_at: endedAt,
    })

    ap.process = updated ?? {
      ...ap.process,
      status,
      pid: null,
      exit_code: exitCode,
      signal: signal ?? null,
      urls: Array.from(ap.urlsSet),
      log_truncated: ap.truncated,
      ended_at: endedAt,
    }

    active.delete(ap.process.id)
    emitUpdated(ap.process)
    broadcastSubscribers(ap, { type: 'status', process: ap.process })
    ap.subscribers.clear()
    notifyWaiters(ap, { type: 'exit' })
    ap.resolveExit(ap.process)
  }

  function sendSignalToProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid
    if (!pid) return
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return
        // Fall through to direct child kill if not a group leader.
      }
    }
    try {
      child.kill(signal)
    } catch {
      // ignore ESRCH / already exited
    }
  }

  function requireOwnedProcess(taskId: string, processId: string): TaskProcess {
    const proc = db.getTaskProcess(processId)
    if (!proc || proc.task_id !== taskId) {
      throw makeError('Process not found', 404)
    }
    return proc
  }

  function reconcileOnStartup(): void {
    const reconciled = db.reconcileStaleTaskProcessesOnStartup()
    for (const proc of reconciled) {
      emitUpdated(proc)
    }
  }

  function listTaskProcesses(taskId: string): TaskProcess[] {
    return db.listTaskProcesses(taskId).map((proc) => active.get(proc.id)?.process ?? proc)
  }

  function getTaskProcess(taskId: string, processId: string): TaskProcess | null {
    const proc = db.getTaskProcess(processId)
    if (!proc || proc.task_id !== taskId) return null
    return active.get(proc.id)?.process ?? proc
  }

  async function ensureTaskWorkspace(taskId: string) {
    let task = db.getTask(taskId)
    if (!task) throw makeError('Task not found', 404)
    const project = db.getProject(task.project_id)
    if (!project) throw makeError('Project not found', 404)
    if (task.status === 'done') {
      throw makeError('Cannot start processes on a completed task', 409)
    }

    let workspacePath: string
    if (task.worktree_path !== null) {
      if (!fs.existsSync(task.worktree_path)) {
        throw makeError(
          'Task worktree directory is missing; cannot start process in main checkout',
          409,
        )
      }
      workspacePath = task.worktree_path
    } else if (isGitRepo(project.path)) {
      const { worktreePath, branchName } = await createTaskWorktreeAsync(
        project.path,
        task.id,
        task.title,
        worktreeRoot,
        task.branch_name,
        { setupCommand: project.worktree_setup_command },
      )
      if (!worktreePath || !fs.existsSync(worktreePath)) {
        throw makeError(
          'Task worktree could not be created; cannot start process in main checkout',
          409,
        )
      }
      task =
        db.updateTask(task.id, {
          worktree_path: worktreePath,
          branch_name: branchName,
        }) ?? task
      safeEmit({
        type: 'task.updated',
        projectId: project.id,
        taskId: task.id,
        payload: {
          ...task,
          sessions: db.listTaskSessions(task.id),
          workflow: db.getTaskWorkflow(task.id),
        },
      })
      workspacePath = worktreePath
    } else {
      workspacePath = project.path
    }

    return { task, project, workspacePath }
  }

  function resolveEnvFile(
    envFile: string | null,
    workspacePath: string,
    projectPath: string,
  ): { vars: Record<string, string>; warning: string | null } {
    if (!envFile) return { vars: {}, warning: null }
    if (envFile.includes('\0')) {
      throw makeError('env_file must not contain null bytes', 400)
    }
    if (path.isAbsolute(envFile) || /^[a-zA-Z]:/.test(envFile)) {
      throw makeError('env_file must be a relative path inside the workspace or project', 400)
    }

    const worktreeCandidate = path.resolve(workspacePath, envFile)
    const projectCandidate = path.resolve(projectPath, envFile)
    const worktreeContained = isContainedWithin(workspacePath, worktreeCandidate)
    const projectContained = isContainedWithin(projectPath, projectCandidate)

    if (!worktreeContained && !projectContained) {
      throw makeError('env_file must stay inside the workspace or project directory', 400)
    }
    if (!worktreeContained) {
      throw makeError('env_file must stay inside the workspace directory', 400)
    }

    const candidates: Array<{ root: string; filePath: string }> = [
      { root: workspacePath, filePath: worktreeCandidate },
    ]
    if (path.resolve(projectPath) !== path.resolve(workspacePath) && projectContained) {
      candidates.push({ root: projectPath, filePath: projectCandidate })
    }

    for (const candidate of candidates) {
      if (!fs.existsSync(candidate.filePath)) continue
      const stat = fs.statSync(candidate.filePath)
      if (!stat.isFile()) {
        throw makeError(`env_file "${envFile}" is not a regular file`, 400)
      }
      // Allow a worktree .env symlink pointing to the project's own root, but block escapes outside both.
      const safeReal =
        isRealpathContained(candidate.root, candidate.filePath) ||
        isRealpathContained(projectPath, candidate.filePath)
      if (!safeReal) {
        throw makeError('env_file symlink target escapes the workspace/project directory', 400)
      }
      const content = fs.readFileSync(candidate.filePath, 'utf8')
      return { vars: parseDotEnv(content), warning: null }
    }

    return { vars: {}, warning: `env_file "${envFile}" not found; continuing without it` }
  }

  function countActiveForTask(taskId: string): number {
    let count = 0
    for (const ap of active.values()) {
      if (ap.process.task_id === taskId && isRunningStatus(ap.process.status)) {
        count += 1
      }
    }
    const pending = pendingStartsByTask.get(taskId)
    if (pending) count += pending.size
    return count
  }

  function findRunningByName(taskId: string, normName: string): ActiveProcess | null {
    for (const ap of active.values()) {
      if (
        ap.process.task_id === taskId &&
        isRunningStatus(ap.process.status) &&
        ap.process.name.trim().toLowerCase() === normName
      ) {
        return ap
      }
    }
    return null
  }

  function waitForCondition(
    ap: ActiveProcess,
    opts: {
      waitForRegex: RegExp | null
      waitPort: number | null
      waitExit: boolean
      timeoutSec: number
    },
  ): Promise<StartTaskProcessResult> {
    const { waitForRegex, waitPort, waitExit, timeoutSec } = opts
    const timeoutMs = timeoutSec * 1000

    const getTailLines = () => ap.ring.slice(-WAIT_TAIL_LINES)

    return new Promise((resolve) => {
      let settled = false
      let waitForMatched = !waitForRegex
      let waitPortMatched = waitPort === null
      let portTimer: NodeJS.Timeout | null = null
      let probeInFlight = false

      const finish = (ready: boolean, timedOut: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        if (portTimer) {
          clearInterval(portTimer)
          portTimer = null
        }
        ap.waiters.delete(onEvent)
        waiterCleanups.delete(cleanupOnShutdown)
        resolve({
          ...ap.process,
          ready,
          timed_out: timedOut,
          tail_lines: getTailLines(),
        })
      }

      const checkReady = () => {
        if (waitExit) return
        if (waitForMatched && waitPortMatched) {
          finish(true, false)
        }
      }

      const onEvent = (
        event: { type: 'line'; entry: ProcessLogEntry } | { type: 'status' } | { type: 'exit' },
      ) => {
        if (event.type === 'line' && waitForRegex && !waitForMatched) {
          if (waitForRegex.test(stripAnsi(event.entry.text))) {
            waitForMatched = true
            checkReady()
          }
        } else if (event.type === 'exit') {
          if (waitExit) {
            finish(ap.process.status === 'exited', false)
          } else if (waitForMatched && waitPortMatched) {
            finish(true, false)
          } else {
            finish(false, false)
          }
        }
      }

      const cleanupOnShutdown = () => {
        finish(false, false)
      }

      const timeoutTimer = setTimeout(() => {
        finish(false, true)
      }, timeoutMs)

      ap.waiters.add(onEvent)
      waiterCleanups.add(cleanupOnShutdown)

      // Check existing ring lines in case wait_for already matched before waiter registered.
      if (waitForRegex && !waitForMatched) {
        for (const entry of ap.ring) {
          if (waitForRegex.test(stripAnsi(entry.text))) {
            waitForMatched = true
            break
          }
        }
      }

      if (ap.finalized) {
        if (waitExit) {
          finish(ap.process.status === 'exited', false)
        } else {
          finish(waitForMatched && waitPortMatched, false)
        }
        return
      }

      checkReady()
      if (settled) return

      if (!waitExit && waitPort !== null) {
        const doProbe = async () => {
          if (settled || probeInFlight || ap.finalized) return
          probeInFlight = true
          const ok = await probeTcpPort(waitPort)
          probeInFlight = false
          if (ok && !settled) {
            waitPortMatched = true
            checkReady()
          }
        }
        void doProbe()
        portTimer = setInterval(() => {
          void doProbe()
        }, WAIT_PORT_POLL_MS)
      }
    })
  }

  async function startProcess(
    taskId: string,
    input: StartTaskProcessInput,
  ): Promise<StartTaskProcessResult> {
    if (shuttingDown) {
      throw makeError('Process manager is shutting down', 409)
    }

    if (input.config_id !== undefined && input.config_id !== null && typeof input.config_id !== 'string') {
      throw makeError('config_id must be a string', 400)
    }
    if (input.config_name !== undefined && input.config_name !== null && typeof input.config_name !== 'string') {
      throw makeError('config_name must be a string', 400)
    }
    if (input.wait_port !== undefined && typeof input.wait_port !== 'boolean') {
      throw makeError('wait_port must be a boolean', 400)
    }
    if (input.wait_exit !== undefined && typeof input.wait_exit !== 'boolean') {
      throw makeError('wait_exit must be a boolean', 400)
    }
    if (input.replace !== undefined && typeof input.replace !== 'boolean') {
      throw makeError('replace must be a boolean', 400)
    }

    let waitForRegex: RegExp | null = null
    if (input.wait_for !== undefined && input.wait_for !== null && input.wait_for !== '') {
      if (typeof input.wait_for !== 'string') {
        throw makeError('wait_for must be a string regex', 400)
      }
      try {
        waitForRegex = new RegExp(input.wait_for)
      } catch (err) {
        throw makeError(
          `Invalid wait_for regex: ${err instanceof Error ? err.message : String(err)}`,
          400,
        )
      }
    }

    const { task, project, workspacePath } = await ensureTaskWorkspace(taskId)

    let configId: string | null = null
    let baseName: string | undefined
    let baseCommand: string | undefined
    let baseKind: RunConfigKind = 'service'
    let baseCwdRel = ''
    let baseEnv: Record<string, string> = {}
    let baseEnvFile: string | null = null
    let basePortNames: string[] = []
    let baseUrlTemplate: string | null = null
    let baseReadyPattern: string | null = null

    if (input.config_id) {
      const saved = db.getProjectRunConfig(input.config_id)
      if (!saved || saved.project_id !== project.id) {
        throw makeError('Run config not found', 404)
      }
      configId = saved.id
      baseName = saved.name
      baseCommand = saved.command
      baseKind = saved.kind
      baseCwdRel = saved.cwd_rel
      baseEnv = saved.env
      baseEnvFile = saved.env_file
      basePortNames = saved.port_names
      baseUrlTemplate = saved.url_template
      baseReadyPattern = saved.ready_pattern
    } else if (input.config_name) {
      const resolvedConfigs = resolveProjectRunConfigs(db, project, workspacePath)
      const needle = input.config_name.trim().toLowerCase()
      const matched = resolvedConfigs.resolved.find(
        (cfg) => cfg.name.trim().toLowerCase() === needle,
      )
      if (!matched) {
        throw makeError(`Run config "${input.config_name}" not found`, 404)
      }
      configId = matched.id
      baseName = matched.name
      baseCommand = matched.command
      baseKind = matched.kind
      baseCwdRel = matched.cwd_rel
      baseEnv = matched.env
      baseEnvFile = matched.env_file
      basePortNames = matched.port_names
      baseUrlTemplate = matched.url_template
      baseReadyPattern = matched.ready_pattern
    }

    const name = normalizeRunConfigName(input.name !== undefined ? input.name : baseName)
    const command = normalizeRunConfigCommand(
      input.command !== undefined ? input.command : baseCommand,
    )
    const kind = normalizeRunConfigKind(input.kind !== undefined ? input.kind : baseKind, 'service')
    const cwdRel = normalizeRunConfigCwdRel(
      input.cwd_rel !== undefined ? input.cwd_rel : baseCwdRel,
    )
    const overrideEnv = input.env !== undefined ? normalizeRunConfigEnv(input.env) : {}
    const configEnv = { ...baseEnv, ...overrideEnv }
    const envFile = normalizeOptionalNullableString(
      input.env_file !== undefined ? input.env_file : baseEnvFile,
      'env_file',
    )
    const requestedPortNames = normalizeRunConfigPortNames(
      input.port_names !== undefined ? input.port_names : basePortNames,
    )
    const urlTemplate = normalizeOptionalNullableString(
      input.url_template !== undefined ? input.url_template : baseUrlTemplate,
      'url_template',
    )
    const readyPatternStr = normalizeRunConfigReadyPattern(
      input.ready_pattern !== undefined ? input.ready_pattern : baseReadyPattern,
    )
    const readyRegex = readyPatternStr ? new RegExp(readyPatternStr) : null
    const startedBy = normalizeOptionalNullableString(input.started_by, 'started_by') ?? 'user'

    // Strict cwd containment inside workspace root.
    const resolvedCwd = cwdRel
      ? path.resolve(workspacePath, cwdRel)
      : path.resolve(workspacePath)
    if (!isContainedWithin(workspacePath, resolvedCwd)) {
      throw makeError('cwd_rel escapes workspace directory', 400)
    }
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw makeError(`Working directory does not exist: ${resolvedCwd}`, 400)
    }
    if (!isRealpathContained(workspacePath, resolvedCwd)) {
      throw makeError('Working directory symlink escapes workspace directory', 400)
    }

    const { vars: envFileVars, warning: envFileWarning } = resolveEnvFile(
      envFile,
      workspacePath,
      project.path,
    )

    // Duplicate running name check & replace.
    const normName = name.trim().toLowerCase()
    const existingActive = findRunningByName(task.id, normName)
    if (existingActive) {
      if (input.replace) {
        await stopProcess(task.id, existingActive.process.id)
      } else {
        throw makeError(`Process "${name}" is already running for this task`, 409)
      }
    }

    // Reserve pending slot synchronously before port allocation so concurrent starts enforce duplicates and cap.
    let pendingSet = pendingStartsByTask.get(task.id)
    if (!pendingSet) {
      pendingSet = new Set<string>()
      pendingStartsByTask.set(task.id, pendingSet)
    }
    if (pendingSet.has(normName)) {
      throw makeError(`Process "${name}" is already starting for this task`, 409)
    }
    if (countActiveForTask(task.id) >= maxProcessesPerTask) {
      throw makeError(
        `Maximum of ${maxProcessesPerTask} concurrent processes reached for this task`,
        429,
      )
    }
    pendingSet.add(normName)

    let allocatedPorts: Record<string, number> = {}
    let logFd: number | null = null
    let apCreated = false
    let spawnedChild: ChildProcess | null = null

    try {
      // Collect required port names.
      const templateRefs = collectTemplatePortRefs([
        command,
        ...Object.values(configEnv),
        urlTemplate ?? '',
      ])
      const portsToAllocate: string[] = [...requestedPortNames]
      for (const refName of templateRefs.named) {
        if (!hasPortKeyCI(portsToAllocate, refName)) {
          portsToAllocate.push(refName)
        }
      }

      const rawUserPort = configEnv.PORT ?? envFileVars.PORT
      const hasHardcodedUserPort =
        typeof rawUserPort === 'string' &&
        rawUserPort.trim() !== '' &&
        !ANY_PORT_TEMPLATE_RE.test(rawUserPort)

      if (
        (kind === 'service' || templateRefs.hasBarePort) &&
        !hasHardcodedUserPort &&
        !hasPortKeyCI(portsToAllocate, 'PORT')
      ) {
        portsToAllocate.unshift('PORT')
      }

      allocatedPorts =
        portsToAllocate.length > 0 ? await portAllocator.allocate(portsToAllocate) : {}

      const primaryAllocatedPort =
        allocatedPorts.PORT ?? allocatedPorts.port ?? Object.values(allocatedPorts)[0]
      const fallbackUserPort =
        hasHardcodedUserPort && rawUserPort ? Number.parseInt(rawUserPort.trim(), 10) : NaN
      const primaryPort =
        primaryAllocatedPort !== undefined
          ? primaryAllocatedPort
          : Number.isInteger(fallbackUserPort) && fallbackUserPort > 0 && fallbackUserPort <= 65535
            ? fallbackUserPort
            : null

      if (input.wait_port && primaryPort === null) {
        throw makeError('wait_port requires an allocated or configured PORT', 400)
      }

      const templatePorts: Record<string, number> =
        templateRefs.hasBarePort &&
        !hasPortKeyCI(Object.keys(allocatedPorts), 'PORT') &&
        primaryPort !== null
          ? { PORT: primaryPort, ...allocatedPorts }
          : allocatedPorts
      const templateCtx = {
        ports: templatePorts,
        worktreePath: workspacePath,
        projectPath: project.path,
      }
      const expandedCommand = normalizeRunConfigCommand(
        portAllocator.expandTemplate(command, templateCtx),
      )
      const expandedUrlTemplate = urlTemplate
        ? portAllocator.expandTemplate(urlTemplate, templateCtx)
        : null

      // Prepare log file strictly inside logRoot.
      const processId = crypto.randomUUID()
      const slug = slugifyName(name)
      const safeTaskDir = sanitizeTaskDirName(task.id)
      const taskLogDir = path.resolve(logRoot, safeTaskDir)
      const logPath = path.resolve(taskLogDir, `${slug}-${processId.slice(0, 8)}.log`)
      if (!isContainedWithin(logRoot, taskLogDir) || !isContainedWithin(logRoot, logPath)) {
        throw makeError('Log path escapes log root', 400)
      }

      fs.mkdirSync(logRoot, { recursive: true, mode: 0o700 })
      fs.mkdirSync(taskLogDir, { recursive: true, mode: 0o700 })
      if (!isRealpathContained(logRoot, taskLogDir)) {
        throw makeError('Log directory escapes log root', 400)
      }
      try {
        if (fs.lstatSync(logPath).isSymbolicLink()) {
          throw makeError('Log file must not be a symlink', 400)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      try {
        fs.chmodSync(taskLogDir, 0o700)
      } catch {
        // best-effort
      }
      const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0)
      logFd = fs.openSync(logPath, openFlags, 0o600)

      // Update <slug>.latest.log symlink best-effort.
      const latestLink = path.join(taskLogDir, `${slug}.latest.log`)
      try {
        if (fs.lstatSync(latestLink)) {
          fs.unlinkSync(latestLink)
        }
      } catch {
        // symlink did not exist
      }
      try {
        fs.symlinkSync(path.basename(logPath), latestLink)
      } catch {
        // best-effort
      }

      // Build process environment.
      const childEnv: NodeJS.ProcessEnv = { ...process.env }
      for (const [k, v] of Object.entries(envFileVars)) {
        childEnv[k] = v
      }
      for (const [pName, pNum] of Object.entries(allocatedPorts)) {
        childEnv[pName] = String(pNum)
        childEnv[`OWLERY_PORT_${pName.toUpperCase()}`] = String(pNum)
      }
      if (primaryAllocatedPort !== undefined) {
        childEnv.OWLERY_PORT = String(primaryAllocatedPort)
      }
      for (const [k, v] of Object.entries(configEnv)) {
        childEnv[k] = portAllocator.expandTemplate(v, templateCtx)
      }
      childEnv.OWLERY_WORKTREE_PATH = workspacePath
      childEnv.OWLERY_PROJECT_PATH = project.path
      childEnv.OWLERY_TASK_ID = task.id
      childEnv.OWLERY_PROCESS_ID = processId
      childEnv.OWLERY_PROCESS_NAME = name
      childEnv.OWLERY_LOG_PATH = logPath
      if (envFileVars.PYTHONUNBUFFERED === undefined && configEnv.PYTHONUNBUFFERED === undefined) {
        childEnv.PYTHONUNBUFFERED = '1'
      }

      const initialUrls: string[] = []
      if (expandedUrlTemplate) {
        initialUrls.push(normalizeLocalUrl(expandedUrlTemplate))
      }

      const isWin = process.platform === 'win32'
      const shellBin = isWin ? 'cmd.exe' : '/bin/sh'
      const shellArgs = isWin ? ['/d', '/s', '/c', expandedCommand] : ['-lc', expandedCommand]
      const child = spawnFn(shellBin, shellArgs, {
        cwd: resolvedCwd,
        env: childEnv,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      spawnedChild = child

      const initialStatus: TaskProcessStatus = readyRegex ? 'starting' : 'running'
      const proc = db.createTaskProcess({
        id: processId,
        project_id: project.id,
        task_id: task.id,
        config_id: configId,
        name,
        kind,
        command: expandedCommand,
        cwd: resolvedCwd,
        started_by: startedBy,
        status: initialStatus,
        pid: child.pid ?? null,
        ports: allocatedPorts,
        urls: initialUrls,
        log_path: logPath,
        log_truncated: false,
      })

      let resolveExit!: (p: TaskProcess) => void
      const exitPromise = new Promise<TaskProcess>((res) => {
        resolveExit = res
      })

      const ap: ActiveProcess = {
        process: proc,
        child,
        readyRegex,
        logFd,
        bytesWritten: 0,
        truncated: false,
        lineSeq: 0,
        ringStartSeq: 1,
        ring: [],
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        stdoutPartial: '',
        stderrPartial: '',
        pendingSseEntries: [],
        flushTimer: null,
        killTimer: null,
        subscribers: new Set(),
        urlsSet: new Set(initialUrls),
        stopRequested: false,
        finalized: false,
        exitPromise,
        resolveExit,
        waiters: new Set(),
      }
      logFd = null
      apCreated = true
      active.set(proc.id, ap)
      const hasOverrides =
        input.name !== undefined ||
        input.command !== undefined ||
        input.kind !== undefined ||
        input.cwd_rel !== undefined ||
        input.env !== undefined ||
        input.env_file !== undefined ||
        input.port_names !== undefined ||
        input.url_template !== undefined ||
        input.ready_pattern !== undefined
      if (!configId || hasOverrides) {
        const fallback: StartTaskProcessInput = {
          name,
          command,
          kind,
          cwd_rel: cwdRel,
          ...(Object.keys(configEnv).length > 0 ? { env: { ...configEnv } } : {}),
          env_file: envFile,
          port_names: [...requestedPortNames],
          url_template: urlTemplate,
          ready_pattern: readyPatternStr,
          started_by: startedBy,
        }
        const overrides: Partial<StartTaskProcessInput> = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.cwd_rel !== undefined ? { cwd_rel: cwdRel } : {}),
          ...(input.env !== undefined ? { env: { ...overrideEnv } } : {}),
          ...(input.env_file !== undefined ? { env_file: envFile } : {}),
          ...(input.port_names !== undefined ? { port_names: [...requestedPortNames] } : {}),
          ...(input.url_template !== undefined ? { url_template: urlTemplate } : {}),
          ...(input.ready_pattern !== undefined ? { ready_pattern: readyPatternStr } : {}),
        }
        const spec: StartTaskProcessInput = configId
          ? { config_id: configId, ...overrides, started_by: startedBy }
          : input.config_name
            ? { config_name: input.config_name, ...overrides, started_by: startedBy }
            : fallback
        launchSpecs.set(proc.id, { spec, fallback })
      }
      pendingSet.delete(normName)
      if (pendingSet.size === 0) pendingStartsByTask.delete(task.id)

      emitUpdated(proc)
      if (envFileWarning) {
        appendLogLine(ap, 'system', envFileWarning)
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        consumeStreamChunk(ap, 'stdout', chunk)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        consumeStreamChunk(ap, 'stderr', chunk)
      })
      child.once('error', (err: Error) => {
        appendLogLine(ap, 'system', `Process spawn error: ${err.message}`)
        finalizeProcess(ap, null, null)
      })
      child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
        finalizeProcess(ap, code, signal)
      })

      const shouldWait = Boolean(waitForRegex || input.wait_port || input.wait_exit)
      if (!shouldWait) {
        return ap.process
      }

      const rawTimeout =
        input.timeout_sec !== undefined && Number.isFinite(input.timeout_sec)
          ? Math.floor(input.timeout_sec)
          : WAIT_DEFAULT_TIMEOUT_SEC
      const timeoutSec = Math.min(WAIT_MAX_TIMEOUT_SEC, Math.max(WAIT_MIN_TIMEOUT_SEC, rawTimeout))

      return await waitForCondition(ap, {
        waitForRegex,
        waitPort: input.wait_port ? primaryPort : null,
        waitExit: Boolean(input.wait_exit),
        timeoutSec,
      })
    } catch (err) {
      if (!apCreated) {
        if (spawnedChild) {
          sendSignalToProcessGroup(spawnedChild, 'SIGKILL')
        }
        portAllocator.release(allocatedPorts)
        if (logFd !== null) {
          try {
            fs.closeSync(logFd)
          } catch {
            // ignore
          }
        }
      }
      throw err
    } finally {
      pendingSet.delete(normName)
      if (pendingSet.size === 0) pendingStartsByTask.delete(task.id)
    }
  }

  async function stopProcess(taskId: string, processId: string): Promise<TaskProcess> {
    const existing = requireOwnedProcess(taskId, processId)
    const ap = active.get(processId)
    if (!ap || ap.finalized) {
      return existing
    }

    if (!ap.stopRequested) {
      ap.stopRequested = true
      appendLogLine(ap, 'system', 'Stopping process (SIGTERM)')
      sendSignalToProcessGroup(ap.child, 'SIGTERM')
      ap.killTimer = setTimeout(() => {
        if (!ap.finalized) {
          appendLogLine(ap, 'system', 'Process did not exit after SIGTERM; sending SIGKILL')
          sendSignalToProcessGroup(ap.child, 'SIGKILL')
        }
      }, SIGKILL_GRACE_MS)
      ap.killTimer.unref?.()
    }

    const exited = await Promise.race([
      ap.exitPromise,
      new Promise<TaskProcess>((resolve) => {
        const safetyTimer = setTimeout(() => {
          finalizeProcess(ap, null, 'SIGKILL')
          resolve(ap.process)
        }, STOP_WAIT_SAFETY_MS)
        safetyTimer.unref?.()
        ap.exitPromise.then(() => clearTimeout(safetyTimer))
      }),
    ])
    return exited
  }

  async function restartProcess(
    taskId: string,
    processId: string,
    opts?: { wait_for?: string; wait_port?: boolean; timeout_sec?: number },
  ): Promise<StartTaskProcessResult> {
    const existing = requireOwnedProcess(taskId, processId)
    const task = db.getTask(taskId)
    if (!task) throw makeError('Task not found', 404)
    const project = db.getProject(task.project_id)
    if (!project) throw makeError('Project not found', 404)

    if (task.worktree_path !== null && !fs.existsSync(task.worktree_path)) {
      throw makeError(
        'Task worktree directory is missing; cannot start process in main checkout',
        409,
      )
    }

    const existingAp = active.get(existing.id)
    if (existingAp && !existingAp.finalized) {
      await stopProcess(taskId, existing.id)
    }

    const workspacePath = task.worktree_path ?? project.path
    const rel = path.relative(path.resolve(workspacePath), path.resolve(existing.cwd))
    const cwdRel =
      rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)
        ? rel.split(path.sep).join('/')
        : ''

    const waitOpts = {
      replace: true,
      wait_for: opts?.wait_for,
      wait_port: opts?.wait_port,
      timeout_sec: opts?.timeout_sec,
    }
    const saved = launchSpecs.get(existing.id)
    if (saved) {
      if (saved.spec.config_id || saved.spec.config_name) {
        try {
          return await startProcess(taskId, { ...saved.spec, ...waitOpts })
        } catch (err) {
          if ((err as HttpError)?.statusCode !== 404) throw err
          return startProcess(taskId, { ...saved.fallback, ...waitOpts })
        }
      }
      return startProcess(taskId, { ...saved.spec, ...waitOpts })
    }

    if (existing.config_id && db.getProjectRunConfig(existing.config_id)) {
      return startProcess(taskId, {
        config_id: existing.config_id,
        started_by: existing.started_by,
        ...waitOpts,
      })
    }

    return startProcess(taskId, {
      name: existing.name,
      command: existing.command,
      kind: existing.kind,
      cwd_rel: cwdRel,
      port_names: Object.keys(existing.ports),
      started_by: existing.started_by,
      ...waitOpts,
    })
  }

  function safeDeleteLogFile(logPath: string): void {
    if (!isContainedWithin(logRoot, logPath)) return
    try {
      const parent = path.dirname(logPath)
      if (fs.existsSync(parent) && !isRealpathContained(logRoot, parent)) return
      const lstat = fs.lstatSync(logPath)
      if (lstat.isSymbolicLink()) return
      if (!isRealpathContained(logRoot, logPath)) return
      fs.unlinkSync(logPath)
    } catch {
      // ignore missing file
    }
  }

  function safeDeleteTaskLogDir(taskId: string): void {
    const taskLogDir = path.resolve(logRoot, sanitizeTaskDirName(taskId))
    if (taskLogDir === path.resolve(logRoot) || !isContainedWithin(logRoot, taskLogDir)) return
    try {
      const lstat = fs.lstatSync(taskLogDir)
      if (lstat.isSymbolicLink()) return
      if (!isRealpathContained(logRoot, taskLogDir)) return
      if (fs.realpathSync(taskLogDir) === fs.realpathSync(logRoot)) return
      fs.rmSync(taskLogDir, { recursive: true, force: true })
    } catch {
      // ignore missing dir
    }
  }

  async function deleteProcess(
    taskId: string,
    processId: string,
    opts?: { force?: boolean },
  ): Promise<boolean> {
    const existing = requireOwnedProcess(taskId, processId)
    const ap = active.get(processId)
    const running = Boolean(ap && !ap.finalized) || isRunningStatus(existing.status)

    if (running) {
      if (!opts?.force) {
        throw makeError('Cannot delete a running process; stop it first or pass force=true', 409)
      }
      if (ap && !ap.finalized) {
        await stopProcess(taskId, processId)
      }
    }

    launchSpecs.delete(processId)
    safeDeleteLogFile(existing.log_path)
    const deleted = db.deleteTaskProcess(processId)
    if (deleted) {
      emitDeleted(existing)
    }
    return deleted
  }

  async function queryLogs(
    taskId: string,
    processId: string,
    opts?: {
      tail?: number
      head?: number
      afterSeq?: number
      grep?: string
      stream?: string
      since?: string
    },
  ): Promise<ProcessLogsResponse> {
    const procRecord = requireOwnedProcess(taskId, processId)
    const ap = active.get(processId)
    const currentProc = ap?.process ?? procRecord

    const streamFilter = opts?.stream ? opts.stream.trim().toLowerCase() : 'all'
    if (!VALID_LOG_STREAMS.has(streamFilter)) {
      throw makeError('stream must be one of: all, stdout, stderr, system', 400)
    }
    const sinceCutoffMs = parseSinceCutoffMs(opts?.since)
    const grepMatch = buildGrepMatcher(opts?.grep)
    const afterSeq =
      opts?.afterSeq !== undefined && Number.isInteger(opts.afterSeq) && opts.afterSeq >= 0
        ? opts.afterSeq
        : undefined
    const headZero = opts?.head === 0
    const tailZero = opts?.tail === 0
    const head =
      opts?.head !== undefined && Number.isInteger(opts.head) && opts.head > 0
        ? opts.head
        : undefined
    const tail =
      opts?.tail !== undefined && Number.isInteger(opts.tail) && opts.tail > 0
        ? opts.tail
        : undefined

    let sourceEntries: ProcessLogEntry[]
    let totalLines: number
    let lastSeq: number

    const ringCoversQuery =
      ap !== undefined &&
      (ap.ringStartSeq === 1 ||
        (afterSeq !== undefined && afterSeq >= ap.ringStartSeq - 1) ||
        (tail !== undefined &&
          head === undefined &&
          !grepMatch &&
          sinceCutoffMs === null &&
          streamFilter === 'all' &&
          ap.ring.length >= tail))

    if (ap && ringCoversQuery) {
      sourceEntries = ap.ring
      totalLines = ap.lineSeq
      lastSeq = ap.lineSeq
    } else if (isLogFileContained(logRoot, currentProc.log_path)) {
      const parsed = parseLogFileEntries(currentProc.log_path)
      sourceEntries = parsed
      totalLines = parsed.length
      lastSeq = parsed.length > 0 ? parsed[parsed.length - 1].seq : 0
    } else {
      sourceEntries = []
      totalLines = 0
      lastSeq = 0
    }

    let filtered = sourceEntries
    if (afterSeq !== undefined) {
      filtered = filtered.filter((entry) => entry.seq > afterSeq)
    }
    if (streamFilter !== 'all') {
      filtered = filtered.filter((entry) => entry.stream === streamFilter)
    }
    if (sinceCutoffMs !== null) {
      filtered = filtered.filter((entry) => {
        if (!entry.ts) return false
        const ms = Date.parse(entry.ts)
        return !Number.isNaN(ms) && ms >= sinceCutoffMs
      })
    }
    if (grepMatch) {
      filtered = filtered.filter((entry) => grepMatch(entry.text))
    }

    let entries: ProcessLogEntry[]
    if (headZero || tailZero) {
      entries = []
    } else if (head !== undefined) {
      entries = filtered.slice(0, head)
    } else if (tail !== undefined) {
      entries = filtered.slice(-tail)
    } else if (afterSeq !== undefined || grepMatch || sinceCutoffMs !== null) {
      entries = filtered
    } else {
      entries = filtered.slice(-DEFAULT_QUERY_TAIL)
    }

    return {
      process: currentProc,
      entries,
      total_lines: totalLines,
      last_seq: lastSeq,
      truncated: currentProc.log_truncated,
    }
  }

  async function readLogFileRaw(
    taskId: string,
    processId: string,
  ): Promise<{ filename: string; text: string }> {
    const proc = requireOwnedProcess(taskId, processId)
    if (!isLogFileContained(logRoot, proc.log_path)) {
      throw makeError('Log path escapes log root', 400)
    }
    let text = ''
    try {
      if (fs.existsSync(proc.log_path)) {
        text = fs.readFileSync(proc.log_path, 'utf8')
      }
    } catch {
      text = ''
    }
    return {
      filename: path.basename(proc.log_path),
      text,
    }
  }

  function subscribeLogs(
    taskId: string,
    processId: string,
    afterSeq: number,
    listener: (frame: ProcessLogStreamFrame) => void,
  ): { snapshot: ProcessLogStreamFrame; unsubscribe: () => void } {
    const procRecord = requireOwnedProcess(taskId, processId)
    const normalizedAfterSeq =
      Number.isInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0
    const ap = active.get(processId)

    if (!ap || ap.finalized) {
      const parsed = isLogFileContained(logRoot, procRecord.log_path)
        ? parseLogFileEntries(procRecord.log_path)
        : []
      const after = parsed.filter((entry) => entry.seq > normalizedAfterSeq)
      const entries =
        normalizedAfterSeq > 0 ? after : after.slice(-DEFAULT_SNAPSHOT_TAIL)
      const lastSeq = parsed.length > 0 ? parsed[parsed.length - 1].seq : 0
      return {
        snapshot: {
          type: 'snapshot',
          entries,
          last_seq: lastSeq,
          status: procRecord.status,
          truncated: procRecord.log_truncated,
        },
        unsubscribe: () => {},
      }
    }

    const after = ap.ring.filter((entry) => entry.seq > normalizedAfterSeq)
    const entries =
      normalizedAfterSeq > 0 ? after : after.slice(-DEFAULT_SNAPSHOT_TAIL)
    const snapshotLastSeq = ap.lineSeq
    const snapshot: ProcessLogStreamFrame = {
      type: 'snapshot',
      entries,
      last_seq: snapshotLastSeq,
      status: ap.process.status,
      truncated: ap.truncated,
    }

    // Filter out any already-buffered entries included in the snapshot so subscribers see no duplicates.
    const wrappedListener = (frame: ProcessLogStreamFrame) => {
      if (frame.type === 'log') {
        const fresh = frame.entries.filter((entry) => entry.seq > snapshotLastSeq)
        if (fresh.length === 0) return
        listener({ ...frame, entries: fresh })
        return
      }
      listener(frame)
    }
    ap.subscribers.add(wrappedListener)

    return {
      snapshot,
      unsubscribe: () => {
        ap.subscribers.delete(wrappedListener)
      },
    }
  }

  async function stopTaskProcesses(taskId: string, opts?: { deleteLogs?: boolean }): Promise<void> {
    const activeIds = Array.from(active.values())
      .filter((ap) => ap.process.task_id === taskId && !ap.finalized)
      .map((ap) => ap.process.id)
    await Promise.allSettled(activeIds.map((id) => stopProcess(taskId, id)))
    if (opts?.deleteLogs) {
      for (const proc of db.listTaskProcesses(taskId)) {
        launchSpecs.delete(proc.id)
        safeDeleteLogFile(proc.log_path)
      }
      safeDeleteTaskLogDir(taskId)
    }
  }

  async function stopProjectProcesses(
    projectId: string,
    opts?: { deleteLogs?: boolean },
  ): Promise<void> {
    const activePairs = Array.from(active.values())
      .filter((ap) => ap.process.project_id === projectId && !ap.finalized)
      .map((ap) => ({ taskId: ap.process.task_id, procId: ap.process.id }))
    await Promise.allSettled(activePairs.map((item) => stopProcess(item.taskId, item.procId)))
    if (opts?.deleteLogs) {
      const taskIds = new Set<string>()
      for (const proc of db.listProjectProcesses(projectId)) {
        taskIds.add(proc.task_id)
        launchSpecs.delete(proc.id)
        safeDeleteLogFile(proc.log_path)
      }
      for (const taskId of taskIds) {
        safeDeleteTaskLogDir(taskId)
      }
    }
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    for (const cleanup of Array.from(waiterCleanups)) {
      cleanup()
    }
    waiterCleanups.clear()

    const pairs = Array.from(active.values()).map((ap) => ({
      taskId: ap.process.task_id,
      procId: ap.process.id,
    }))
    await Promise.allSettled(pairs.map((item) => stopProcess(item.taskId, item.procId)))
    launchSpecs.clear()

    for (const ap of active.values()) {
      if (ap.flushTimer) {
        clearTimeout(ap.flushTimer)
        ap.flushTimer = null
      }
      if (ap.killTimer) {
        clearTimeout(ap.killTimer)
        ap.killTimer = null
      }
      closeLogFd(ap)
    }
  }

  return {
    reconcileOnStartup,
    listTaskProcesses,
    getTaskProcess,
    startProcess,
    stopProcess,
    restartProcess,
    deleteProcess,
    queryLogs,
    readLogFileRaw,
    subscribeLogs,
    stopTaskProcesses,
    stopProjectProcesses,
    shutdown,
  }
}
