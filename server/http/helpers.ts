import { execFile } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { normalizeWorktreeSetupCommand, VALID_NOTIFICATION_KINDS } from '../db.ts'
import type { NotificationKind } from '../db.ts'

export const MAX_BODY_BYTES = 1024 * 1024
export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024
export const MAX_ARTIFACT_BODY_BYTES = 8 * 1024 * 1024
export const ARTIFACT_SANDBOX_CSP =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;"
export const ACTIVE_WORKFLOW_STATUSES = new Set([
  'idle',
  'running',
  'paused',
  'waiting_approval',
])

export const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i
export const ALLOWED_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

export interface HttpError extends Error {
  statusCode?: number
}

export function normalizePickedPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '/') return '/'
  const stripped = trimmed.replace(/\/+$/, '')
  return stripped || '/'
}

export function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '~') {
    return os.homedir()
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function defaultPickFolder(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "Select project folder")'],
      (err, stdout, stderr) => {
        if (err) {
          const detail = `${err.message ?? ''}\n${stderr ?? ''}`
          if (detail.includes('-128') || /user canceled/i.test(detail)) {
            resolve(null)
            return
          }
          reject(err)
          return
        }
        const trimmed = String(stdout ?? '').trim()
        resolve(trimmed || null)
      },
    )
  })
}

export function getErrorStatus(err: unknown): number {
  if (typeof err === 'object' && err !== null && 'statusCode' in err) {
    const code = Number((err as HttpError).statusCode)
    if (Number.isInteger(code) && code >= 400 && code < 600) {
      return code
    }
  }
  return 500
}

export function readSingleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

export function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('Vary', 'Origin')
  const origin = readSingleHeader(req.headers.origin)
  if (origin && ALLOWED_ORIGIN_RE.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
}

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

export function sendError(res: ServerResponse, statusCode: number, message: string): void {
  sendJson(res, statusCode, { error: message })
}

export function resolveArtifactContentType(rawMediaType: string): string {
  const baseType = rawMediaType.split(';')[0].trim().toLowerCase() || 'application/octet-stream'
  if (
    baseType.startsWith('text/') ||
    baseType === 'image/svg+xml' ||
    baseType === 'application/json' ||
    baseType === 'application/javascript'
  ) {
    return `${baseType}; charset=utf-8`
  }
  return baseType
}

export function extensionForMediaType(mediaType: string): string {
  const baseType = mediaType.split(';')[0].trim().toLowerCase()
  switch (baseType) {
    case 'text/html':
      return '.html'
    case 'image/svg+xml':
      return '.svg'
    case 'text/markdown':
      return '.md'
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'application/pdf':
      return '.pdf'
    case 'application/json':
      return '.json'
    case 'text/plain':
      return '.txt'
    default:
      return ''
  }
}

export function buildArtifactDownloadFilename(
  title: string,
  artifactId: string | null,
  id: string,
  mediaType: string,
): string {
  const rawBase = (title || artifactId || id || 'artifact').trim()
  const sanitized = rawBase
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
  const base = sanitized || id || 'artifact'
  const ext = extensionForMediaType(mediaType)
  if (ext && !base.toLowerCase().endsWith(ext)) {
    return `${base}${ext}`
  }
  return base
}

export function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        const err = new Error('Request body too large') as HttpError
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object') as HttpError
          err.statusCode = 400
          reject(err)
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        const err = new Error('Invalid JSON body') as HttpError
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

export function parseOptionalWorktreeSetupCommand(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  return normalizeWorktreeSetupCommand(value)
}

export function parseOptionalGitHubQueueLimit(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value === 'boolean') {
    const err = new Error('github_queue_limit must be an integer between 10 and 200') as HttpError
    err.statusCode = 400
    throw err
  }
  const num = Number(value)
  if (!Number.isInteger(num) || num < 10 || num > 200) {
    const err = new Error('github_queue_limit must be an integer between 10 and 200') as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

export function parseOptionalInt(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const num = Number(value)
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error(`${label} must be a positive integer`) as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

export function parseOptionalNonNegFloat(value: unknown, label: string): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) {
    const err = new Error(`${label} must be a non-negative number`) as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

export function parseMaxLoops(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '' || typeof value === 'boolean') {
    const err = new Error('max_loops must be a non-negative integer') as HttpError
    err.statusCode = 400
    throw err
  }
  const num = Number(value)
  if (!Number.isInteger(num) || num < 0) {
    const err = new Error('max_loops must be a non-negative integer') as HttpError
    err.statusCode = 400
    throw err
  }
  return num
}

export function parseSubscriptions(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  const err = new Error('subscriptions must be an array of strings') as HttpError
  err.statusCode = 400
  throw err
}

export function parseOptionalNotificationKinds(value: unknown): NotificationKind[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    const err = new Error('kinds must be an array of notification kinds') as HttpError
    err.statusCode = 400
    throw err
  }
  const seen = new Set<NotificationKind>()
  const result: NotificationKind[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_NOTIFICATION_KINDS.has(item as NotificationKind)) {
      const err = new Error(`Invalid notification kind: ${String(item)}`) as HttpError
      err.statusCode = 400
      throw err
    }
    const kind = item as NotificationKind
    if (!seen.has(kind)) {
      seen.add(kind)
      result.push(kind)
    }
  }
  return result.length > 0 ? result : undefined
}
