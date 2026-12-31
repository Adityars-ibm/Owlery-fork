import path from 'node:path'
import type { ParsedBobResult, RunAgentResult } from './types.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return value
}

export function formatToolActivity(toolName: string, parameters?: unknown): string {
  const rawName = toolName.trim()
  const name = rawName.toLowerCase()
  const params = isRecord(parameters) ? parameters : null

  if ((name === 'execute_command' || name === 'run_command') && params) {
    if (typeof params.command === 'string' && params.command.trim()) {
      const firstLine = params.command.trim().split(/\r?\n/)[0].trim()
      const truncated = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine
      return `Running: ${truncated}`
    }
  }

  if ((name === 'read_file' || name === 'view_file') && params) {
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Reading ${path.basename(params.path.trim())}`
    }
  }

  if (
    (name === 'edit_file' ||
      name === 'replace_in_file' ||
      name === 'write_file' ||
      name === 'write_to_file') &&
    params
  ) {
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Editing ${path.basename(params.path.trim())}`
    }
  }

  if ((name === 'search_files' || name === 'grep' || name === 'list_files') && params) {
    if (typeof params.pattern === 'string' && params.pattern.trim()) {
      return `Searching ${params.pattern.trim()}`
    }
    if (typeof params.path === 'string' && params.path.trim()) {
      return `Searching ${path.basename(params.path.trim())}`
    }
  }

  return `Using ${rawName || 'tool'}`
}

export function parseBobResult(stdout: string): ParsedBobResult | null {
  const lines = stdout.split(/\r?\n/)
  let assistantTurnText = ''
  let lastNonEmptyAssistantText = ''
  let lastResult: Record<string, unknown> | null = null

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue

      if (parsed.type === 'tool_use' || parsed.type === 'tool_result') {
        if (assistantTurnText.trim()) {
          lastNonEmptyAssistantText = assistantTurnText.trim()
        }
        assistantTurnText = ''
      } else if (
        parsed.type === 'message' &&
        parsed.role === 'assistant' &&
        typeof parsed.content === 'string'
      ) {
        assistantTurnText += parsed.content
        if (assistantTurnText.trim()) {
          lastNonEmptyAssistantText = assistantTurnText.trim()
        }
      } else if (parsed.type === 'result') {
        lastResult = parsed
      }
    } catch {
      // Ignore malformed/non-result lines while scanning.
    }
  }

  if (!lastResult) return null

  const stats = isRecord(lastResult.stats) ? lastResult.stats : null
  const costUsd = (stats ? readNonNegativeNumber(stats.session_costs) : null) ?? 0
  const maxCostUsd = (stats ? readNonNegativeNumber(stats.max_cost) : null) ?? 0
  const streamedMessage = assistantTurnText.trim() || lastNonEmptyAssistantText.trim()
  const lastMessage =
    typeof lastResult.last_message === 'string' && lastResult.last_message.trim()
      ? lastResult.last_message
      : typeof lastResult.output === 'string' && lastResult.output.trim()
        ? lastResult.output
        : streamedMessage
  const status =
    typeof lastResult.status === 'string' && lastResult.status.trim()
      ? lastResult.status.trim()
      : 'success'
  const rawTaskId =
    (stats && typeof stats.task_id === 'string' && stats.task_id.trim()) ||
    (typeof lastResult.task_id === 'string' && lastResult.task_id.trim()) ||
    (typeof lastResult.session_id === 'string' && lastResult.session_id.trim()) ||
    null

  return {
    status,
    lastMessage,
    costUsd,
    maxCostUsd,
    taskId: rawTaskId,
    raw: lastResult,
  }
}

export function isRawToolOutputOnly(trimmed: string): boolean {
  if (/^Successfully replaced \d+ occurrence\(s\)/i.test(trimmed)) return true
  if (/^Found \d+ matches\b/i.test(trimmed)) return true
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (nonEmptyLines.length === 0) return false
  return nonEmptyLines.every(
    (line) =>
      /^\S+\s+\|\s+\d+\s*[+-]*$/.test(line) ||
      /^\d+ files? changed\b/i.test(line),
  )
}

export function shouldSkipResumeFreshFallback(res: RunAgentResult): boolean {
  if (res.costUsd > 0) return true
  return /timed out|wall-clock timeout|max cost limit|mid-tool execution|turn\/cost limit/i.test(
    res.error ?? '',
  )
}
