import { execFile, spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  formatToolActivity,
  isRawToolOutputOnly,
  isRecord,
  parseBobResult,
  shouldSkipResumeFreshFallback,
} from './parser.ts'
import type {
  BobRunnerOptions,
  CapturedBobArtifact,
  RunAgentInput,
  RunAgentResult,
  SpawnFn,
} from './types.ts'

const execFileAsync = promisify(execFile)

const MAX_BUFFER_BYTES = 5 * 1024 * 1024
const MAX_LINE_BUFFER_BYTES = 4 * 1024 * 1024
const SIGKILL_DELAY_MS = 3000
const EXIT_DRAIN_GRACE_MS = 1000
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TOMBSTONES = 1000

const SERVER_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const OWLERY_CLI_PATH = path.join(SERVER_DIR, 'owlery-cli.mjs')

const BOB_AVAILABILITY_TTL_MS = 30_000
const bobAvailabilityCache = new Map<string, { value: boolean; expiresAt: number }>()

export function checkBobAvailable(bobBin?: string): boolean {
  const bin = bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const res = spawnSync(bin, ['--version'], {
    stdio: 'ignore',
    timeout: 3000,
  })
  return !res.error && res.status === 0
}

export async function checkBobAvailableAsync(bobBin?: string): Promise<boolean> {
  const bin = bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const now = Date.now()
  const cached = bobAvailabilityCache.get(bin)
  if (cached && cached.expiresAt > now) {
    return cached.value
  }
  let available = false
  try {
    await execFileAsync(bin, ['--version'], { timeout: 3000 })
    available = true
  } catch {
    available = false
  }
  bobAvailabilityCache.set(bin, { value: available, expiresAt: now + BOB_AVAILABILITY_TTL_MS })
  return available
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function ensureShimDir(): string {
  let shimDir = path.join(os.homedir(), '.owlery', 'bin')
  try {
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 })
  } catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : process.pid
    shimDir = path.join(os.tmpdir(), `owlery-shim-${uid}`)
    fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 })
  }
  try {
    fs.chmodSync(shimDir, 0o700)
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes.
  }
  const shimPath = path.join(shimDir, 'owlery')
  const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(OWLERY_CLI_PATH)} "$@"\n`
  try {
    if (fs.readFileSync(shimPath, 'utf8') === script) {
      return shimDir
    }
  } catch {
    // Missing or unreadable shim; write atomically below.
  }
  const tmpPath = path.join(
    shimDir,
    `.owlery.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`,
  )
  try {
    fs.writeFileSync(tmpPath, script, { encoding: 'utf8', mode: 0o700 })
    try {
      fs.chmodSync(tmpPath, 0o700)
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes.
    }
    fs.renameSync(tmpPath, shimPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failures.
    }
    throw err
  }
  return shimDir
}

function resolveTimeoutMs(override: number | undefined, envVar: string, fallback: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override
  }
  const raw = process.env[envVar]
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Fall back to direct child.kill if process group kill fails.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process may have already exited.
  }
}

function appendCapped(current: string, chunk: Buffer | string, keepTail: boolean): string {
  const next = current + chunk.toString()
  if (next.length <= MAX_BUFFER_BYTES) return next
  return keepTail ? next.slice(next.length - MAX_BUFFER_BYTES) : next.slice(0, MAX_BUFFER_BYTES)
}

interface ActiveProcess {
  child: ChildProcess
  cancelled: boolean
  timeoutError: string | null
  killTimer: NodeJS.Timeout | null
  exitPromise: Promise<void>
}

export function createBobRunner(options: BobRunnerOptions = {}) {
  const spawnImpl: SpawnFn = options.spawnFn ?? spawn
  const bobBin = options.bobBin || process.env.OWLERY_BOB_BIN || 'bob'
  const runTimeoutMs = resolveTimeoutMs(
    options.runTimeoutMs,
    'OWLERY_RUN_TIMEOUT_MS',
    DEFAULT_RUN_TIMEOUT_MS,
  )
  const idleTimeoutMs = resolveTimeoutMs(
    options.idleTimeoutMs,
    'OWLERY_RUN_IDLE_TIMEOUT_MS',
    DEFAULT_IDLE_TIMEOUT_MS,
  )
  const deltaThrottleMs =
    options.deltaThrottleMs !== undefined && Number.isFinite(options.deltaThrottleMs) && options.deltaThrottleMs >= 0
      ? options.deltaThrottleMs
      : 50
  const active = new Map<string, ActiveProcess>()
  const cancelledRunIds = new Set<string>()

  function markRunCancelled(runId: string): void {
    if (cancelledRunIds.has(runId)) {
      cancelledRunIds.delete(runId)
    }
    cancelledRunIds.add(runId)
    while (cancelledRunIds.size > MAX_TOMBSTONES) {
      const oldest = cancelledRunIds.values().next().value
      if (oldest === undefined) break
      cancelledRunIds.delete(oldest)
    }
  }

  function buildArgs(opts: {
    workspacePath: string
    resumeSessionId: string | null
    disableGroups: string[]
    disableMcp: boolean
    disableSubagents: boolean
    maxTurns: number | null
    maxCost: number | null
    prompt: string
  }): string[] {
    const args: string[] = [
      'run',
      '--format',
      'stream-json',
      '--trust',
      ...(opts.disableGroups.length > 0 ? ['--disable-tool-groups', opts.disableGroups.join(',')] : []),
      ...(opts.disableMcp ? ['--disable-mcp'] : []),
      ...(opts.disableSubagents ? ['--disable-subagents'] : []),
      '--log-level',
      'error',
      '--workspace',
      opts.workspacePath,
    ]
    if (opts.resumeSessionId) {
      args.push('--resume', opts.resumeSessionId)
    }
    if (opts.maxTurns !== null && opts.maxTurns > 0) {
      args.push('--max-turns', String(opts.maxTurns))
    }
    if (opts.maxCost !== null && opts.maxCost > 0) {
      args.push('--max-cost', String(opts.maxCost))
    }
    args.push('--', opts.prompt)
    return args
  }

  function runProcess(opts: {
    runId: string
    workspacePath: string
    args: string[]
    env: NodeJS.ProcessEnv
    prompt: string
    resumeSessionId: string | null
    resumeCumulativeCostUsd: number
    onActivity?: (activity: string) => void
    onDelta?: (text: string, delta: string, reset?: boolean) => void
    onArtifact?: (artifact: CapturedBobArtifact) => void
  }): Promise<RunAgentResult> {
    if (cancelledRunIds.has(opts.runId)) {
      return Promise.resolve({
        status: 'cancelled',
        output: '',
        error: null,
        costUsd: 0,
        sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
        sessionId: opts.resumeSessionId,
      })
    }

    return new Promise<RunAgentResult>((resolve) => {
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let stdout = ''
      let stderr = ''
      let lineBuffer = ''
      let lastActivity = ''
      let writingNotified = false
      let streamText = ''
      let pendingDelta = ''
      let streamResetPending = false
      let deltaTimer: NodeJS.Timeout | null = null
      let settled = false
      let finalized = false
      let runTimer: NodeJS.Timeout | null = null
      let idleTimer: NodeJS.Timeout | null = null
      let drainTimer: NodeJS.Timeout | null = null
      let resolveExit: () => void = () => {}
      const exitPromise = new Promise<void>((r) => {
        resolveExit = r
      })

      const emitActivity = (activity: string) => {
        if (!opts.onActivity || !activity || activity === lastActivity) return
        lastActivity = activity
        try {
          opts.onActivity(activity)
        } catch {
          // Ignore activity listener errors so runs keep executing cleanly.
        }
      }

      const flushDelta = () => {
        if (deltaTimer) {
          clearTimeout(deltaTimer)
          deltaTimer = null
        }
        if (!opts.onDelta || !pendingDelta) return
        const chunk = pendingDelta
        const shouldReset = streamResetPending
        pendingDelta = ''
        streamResetPending = false
        try {
          opts.onDelta(streamText, chunk, shouldReset)
        } catch {
          // Ignore delta listener errors so runs keep executing cleanly.
        }
      }

      const queueDelta = (delta: string) => {
        if (!opts.onDelta || !delta) return
        pendingDelta += delta
        if (deltaThrottleMs === 0) {
          flushDelta()
          return
        }
        if (!deltaTimer) {
          deltaTimer = setTimeout(flushDelta, deltaThrottleMs)
        }
      }

      let entry: ActiveProcess | null = null

      const finish = (result: RunAgentResult) => {
        if (settled) return
        settled = true
        if (deltaTimer) {
          clearTimeout(deltaTimer)
          deltaTimer = null
        }
        if (runTimer) {
          clearTimeout(runTimer)
          runTimer = null
        }
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        if (drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = null
        }
        if (entry && active.get(opts.runId) === entry) {
          if (entry.killTimer) {
            clearTimeout(entry.killTimer)
            entry.killTimer = null
          }
          active.delete(opts.runId)
        }
        resolveExit()
        resolve(result)
      }

      let child: ChildProcess
      try {
        child = spawnImpl(bobBin, opts.args, {
          cwd: opts.workspacePath,
          env: opts.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
      } catch (err) {
        finish({
          status: 'failed',
          output: '',
          error: err instanceof Error ? err.message : String(err),
          costUsd: 0,
          sessionCostUsd: 0,
          sessionId: null,
        })
        return
      }

      entry = {
        child,
        cancelled: false,
        timeoutError: null,
        killTimer: null,
        exitPromise,
      }
      active.set(opts.runId, entry)

      const activeEntry = entry

      const scheduleForceKill = () => {
        if (!activeEntry.killTimer) {
          activeEntry.killTimer = setTimeout(() => {
            killProcessGroup(activeEntry.child, 'SIGKILL')
          }, SIGKILL_DELAY_MS)
          activeEntry.killTimer.unref()
        }
      }

      const triggerTimeout = (message: string) => {
        if (settled || finalized || activeEntry.cancelled || activeEntry.timeoutError) return
        activeEntry.timeoutError = message
        emitActivity(message)
        killProcessGroup(activeEntry.child, 'SIGTERM')
        scheduleForceKill()
      }

      const resetIdleTimer = () => {
        if (settled || finalized) return
        if (idleTimer) {
          clearTimeout(idleTimer)
        }
        idleTimer = setTimeout(() => {
          triggerTimeout(`Bob run timed out after ${idleTimeoutMs}ms of inactivity`)
        }, idleTimeoutMs)
      }

      runTimer = setTimeout(() => {
        triggerTimeout(`Bob run exceeded wall-clock timeout of ${runTimeoutMs}ms`)
      }, runTimeoutMs)
      resetIdleTimer()

      const pendingArtifacts = new Map<string, CapturedBobArtifact>()

      const processStreamLine = (rawLine: string) => {
        if (!opts.onActivity && !opts.onDelta && !opts.onArtifact) return
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) return
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!isRecord(parsed)) return
          if (parsed.type === 'tool_use') {
            flushDelta()
            streamText = ''
            streamResetPending = true
            if (typeof parsed.tool_name === 'string') {
              writingNotified = false
              emitActivity(formatToolActivity(parsed.tool_name, parsed.parameters))
              if (opts.onArtifact && parsed.tool_name === 'create_html_artifact') {
                const toolId =
                  typeof parsed.tool_id === 'string' && parsed.tool_id.trim()
                    ? parsed.tool_id.trim()
                    : null
                const params = isRecord(parsed.parameters) ? parsed.parameters : null
                const content =
                  typeof params?.html === 'string'
                    ? params.html
                    : typeof params?.content === 'string'
                      ? params.content
                      : null
                if (toolId && content !== null) {
                  const artifactId =
                    typeof params?.id === 'string' && params.id.trim()
                      ? params.id.trim()
                      : typeof params?.artifact_id === 'string' && params.artifact_id.trim()
                        ? params.artifact_id.trim()
                        : null
                  const title =
                    typeof params?.title === 'string' && params.title.trim()
                      ? params.title.trim()
                      : artifactId || 'HTML Artifact'
                  const description =
                    typeof params?.description === 'string' ? params.description : ''
                  const mediaType =
                    typeof params?.media_type === 'string' && params.media_type.trim()
                      ? params.media_type.trim()
                      : 'text/html'
                  pendingArtifacts.set(toolId, {
                    artifactId,
                    title,
                    description,
                    mediaType,
                    content,
                  })
                }
              }
            }
          } else if (parsed.type === 'tool_result') {
            flushDelta()
            streamText = ''
            streamResetPending = true
            if (opts.onArtifact) {
              const toolId =
                typeof parsed.tool_id === 'string' && parsed.tool_id.trim()
                  ? parsed.tool_id.trim()
                  : null
              if (toolId && pendingArtifacts.has(toolId)) {
                const pending = pendingArtifacts.get(toolId)!
                pendingArtifacts.delete(toolId)
                if (parsed.status === 'success') {
                  try {
                    opts.onArtifact(pending)
                  } catch {
                    // Ignore artifact listener errors so runs keep executing cleanly.
                  }
                }
              }
            }
          } else if (parsed.type === 'message' && parsed.role === 'assistant') {
            if (!writingNotified) {
              writingNotified = true
              emitActivity('Writing response…')
            }
            if (typeof parsed.content === 'string') {
              streamText += parsed.content
              queueDelta(parsed.content)
            }
          }
        } catch {
          // Ignore malformed/partial lines.
        }
      }

      const consumeStdoutText = (text: string) => {
        if (!text) return
        stdout = appendCapped(stdout, text, true)
        if (opts.onActivity || opts.onDelta || opts.onArtifact) {
          lineBuffer += text
          const lines = lineBuffer.split(/\r?\n/)
          lineBuffer = lines.pop() ?? ''
          if (lineBuffer.length > MAX_LINE_BUFFER_BYTES) {
            lineBuffer = ''
          }
          for (const line of lines) {
            processStreamLine(line)
          }
        }
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        resetIdleTimer()
        const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
        consumeStdoutText(text)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        resetIdleTimer()
        const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)
        if (text) {
          stderr = appendCapped(stderr, text, false)
        }
      })

      child.once('error', (err) => {
        if (activeEntry.cancelled) {
          finish({
            status: 'cancelled',
            output: '',
            error: null,
            costUsd: 0,
            sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
            sessionId: null,
          })
          return
        }
        finish({
          status: 'failed',
          output: '',
          error: activeEntry.timeoutError || (err instanceof Error ? err.message : String(err)),
          costUsd: 0,
          sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
          sessionId: null,
        })
      })

      const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finalized || settled) return
        finalized = true
        if (drainTimer) {
          clearTimeout(drainTimer)
          drainTimer = null
        }
        const trailingStdout = stdoutDecoder.end()
        if (trailingStdout) {
          consumeStdoutText(trailingStdout)
        }
        const trailingStderr = stderrDecoder.end()
        if (trailingStderr) {
          stderr = appendCapped(stderr, trailingStderr, false)
        }
        if (lineBuffer.trim()) {
          processStreamLine(lineBuffer)
          lineBuffer = ''
        }
        flushDelta()
        const parsed = parseBobResult(stdout)
        const rawSessionCost = parsed?.costUsd ?? (opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0)
        const sameSession =
          Boolean(opts.resumeSessionId) &&
          (!parsed?.taskId || parsed.taskId === opts.resumeSessionId)
        const incrementalCost =
          parsed
            ? sameSession
              ? Math.max(0, parsed.costUsd - opts.resumeCumulativeCostUsd)
              : parsed.costUsd
            : 0

        if (activeEntry.cancelled) {
          finish({
            status: 'cancelled',
            output: '',
            error: null,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: opts.resumeSessionId,
          })
          return
        }

        if (activeEntry.timeoutError) {
          finish({
            status: 'failed',
            output: '',
            error: activeEntry.timeoutError,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: null,
          })
          return
        }

        if (parsed) {
          const normalizedStatus = parsed.status.toLowerCase()
          const isSuccessStatus =
            normalizedStatus === 'success' || normalizedStatus === 'completed'
          if (!isSuccessStatus) {
            finish({
              status: 'failed',
              output: '',
              error: `Bob run did not complete (status: ${parsed.status})`,
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId: null,
            })
            return
          }
          if (code !== 0) {
            finish({
              status: 'failed',
              output: '',
              error:
                stderr.trim() ||
                (typeof parsed.raw.error === 'string' ? parsed.raw.error : null) ||
                `Bob exited with status ${parsed.status} (code=${code}, signal=${signal})`,
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId: null,
            })
            return
          }
          if (parsed.maxCostUsd > 0 && parsed.costUsd >= parsed.maxCostUsd) {
            finish({
              status: 'failed',
              output: parsed.lastMessage || '',
              error: `Bob run stopped early: reached max cost limit (${parsed.costUsd.toFixed(2)} / ${parsed.maxCostUsd.toFixed(2)} Bobcoins)`,
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId:
                incrementalCost > 0 ? (parsed.taskId ?? opts.resumeSessionId ?? null) : null,
            })
            return
          }
          const trimmedMessage = parsed.lastMessage.trim()
          const isEchoedPrompt =
            trimmedMessage.length > 0 &&
            (trimmedMessage === opts.prompt.trim() ||
              trimmedMessage.startsWith('# Resumed Session Update') ||
              trimmedMessage.startsWith('# Agent Identity'))
          if (isEchoedPrompt) {
            finish({
              status: 'failed',
              output: '',
              error:
                'Bob returned the input prompt without generating a reply (likely hit cumulative --max-cost on resumed session)',
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId: null,
            })
            return
          }
          if (trimmedMessage.length > 0 && isRawToolOutputOnly(trimmedMessage)) {
            finish({
              status: 'failed',
              output: '',
              error:
                'Bob run stopped mid-tool execution without a final response (likely hit turn/cost limit)',
              costUsd: incrementalCost,
              sessionCostUsd: rawSessionCost,
              sessionId:
                incrementalCost > 0 ? (parsed.taskId ?? opts.resumeSessionId ?? null) : null,
            })
            return
          }
          finish({
            status: 'completed',
            output: parsed.lastMessage,
            error: null,
            costUsd: incrementalCost,
            sessionCostUsd: rawSessionCost,
            sessionId: parsed.taskId ?? opts.resumeSessionId ?? null,
          })
          return
        }

        finish({
          status: 'failed',
          output: '',
          error:
            stderr.trim() ||
            (code === 0
              ? 'Bob exited without emitting a JSON result'
              : `Bob exited with code=${code} signal=${signal}`),
          costUsd: 0,
          sessionCostUsd: opts.resumeSessionId ? opts.resumeCumulativeCostUsd : 0,
          sessionId: null,
        })
      }

      child.once('exit', (code, signal) => {
        if (finalized || settled) return
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            child.stdout?.destroy()
            child.stderr?.destroy()
            finalize(code, signal)
          }, EXIT_DRAIN_GRACE_MS)
        }
      })

      child.once('close', (code, signal) => {
        finalize(code, signal)
      })
    })
  }

  function runOnce(
    input: RunAgentInput,
    prompt: string,
    resumeSessionId: string | null,
    env: NodeJS.ProcessEnv,
  ): Promise<RunAgentResult> {
    const workspacePath = input.task?.worktree_path || input.project.path
    const normalizedName = input.agent.name.toLowerCase()
    const allowSubagents = normalizedName === 'engineer' || normalizedName === 'builder'
    const allowMcp = Boolean(input.agent.allow_mcp)
    const disableGroups: string[] = []
    if (!allowSubagents) disableGroups.push('subagent')
    if (!allowMcp) disableGroups.push('mcp')
    const maxTurns = input.maxTurnsOverride ?? input.agent.max_turns
    const baseCap = input.effectiveRunCapUsd ?? input.agent.max_cost_usd
    const resumeOffset = resumeSessionId ? (input.resumeCumulativeCostUsd ?? 0) : 0
    const maxCost =
      baseCap !== null && baseCap !== undefined && baseCap > 0
        ? resumeOffset + baseCap
        : null

    const args = buildArgs({
      workspacePath,
      resumeSessionId,
      disableGroups,
      disableMcp: !allowMcp,
      disableSubagents: !allowSubagents,
      maxTurns: maxTurns ?? null,
      maxCost,
      prompt,
    })

    return runProcess({
      runId: input.runId,
      workspacePath,
      args,
      env,
      prompt,
      resumeSessionId,
      resumeCumulativeCostUsd: resumeOffset,
      onActivity: input.onActivity,
      onDelta: input.onDelta,
      onArtifact: input.onArtifact,
    })
  }

  async function run(input: RunAgentInput): Promise<RunAgentResult> {
    const shimDir = ensureShimDir()
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const existingPath = process.env[pathKey] || ''
    const nextPath = existingPath ? `${shimDir}${path.delimiter}${existingPath}` : shimDir

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [pathKey]: nextPath,
      OWLERY_API_URL: input.apiUrl,
      OWLERY_PROJECT_ID: input.project.id,
      OWLERY_TASK_ID: input.task?.id || '',
      OWLERY_RUN_ID: input.runId,
      OWLERY_AGENT_ID: input.agent.id,
      OWLERY_AGENT_NAME: input.agent.name,
      OWLERY_HOP_COUNT: String(input.hopCount),
      ...(input.workflowContext
        ? {
            OWLERY_WORKFLOW_ID: input.workflowContext.workflowId,
            OWLERY_WORKFLOW_STEP: String(input.workflowContext.stepIndex),
          }
        : {}),
    }

    const resumeSessionId = input.resumeSessionId?.trim() || null
    const firstResult = await runOnce(input, input.prompt, resumeSessionId, env)
    if (resumeSessionId && firstResult.status === 'failed' && !cancelledRunIds.has(input.runId)) {
      if (shouldSkipResumeFreshFallback(firstResult)) {
        return firstResult
      }
      try {
        input.onActivity?.('Resumed session failed — retrying fresh…')
      } catch {
        // Ignore activity listener errors so fallback retry still runs.
      }
      const retryPrompt = input.fallbackPrompt || input.prompt
      const retryResult = await runOnce(input, retryPrompt, null, env)
      return {
        ...retryResult,
        costUsd: firstResult.costUsd + retryResult.costUsd,
        sessionCostUsd: retryResult.sessionCostUsd,
        usedFreshFallback: true,
      }
    }
    return firstResult
  }

  function cancelRun(runId: string): boolean {
    const entry = active.get(runId)
    if (!entry) return false
    markRunCancelled(runId)
    entry.cancelled = true
    killProcessGroup(entry.child, 'SIGTERM')
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        killProcessGroup(entry.child, 'SIGKILL')
      }, SIGKILL_DELAY_MS)
      entry.killTimer.unref()
    }
    return true
  }

  async function cancelRunAndWait(runId: string): Promise<boolean> {
    const entry = active.get(runId)
    if (!entry) return false
    const exitPromise = entry.exitPromise
    cancelRun(runId)
    await exitPromise
    return true
  }

  async function cancelAllRunsAndWait(): Promise<void> {
    const entries = Array.from(active.entries())
    if (entries.length === 0) return
    const exitPromises = entries.map(([, entry]) => entry.exitPromise)
    for (const [runId] of entries) {
      cancelRun(runId)
    }
    await Promise.all(exitPromises)
  }

  return {
    run,
    cancelRun,
    cancelRunAndWait,
    cancelAllRunsAndWait,
    getActiveRunIds: () => Array.from(active.keys()),
  }
}

export type BobRunner = ReturnType<typeof createBobRunner>
