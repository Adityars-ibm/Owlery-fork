import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/
const MAX_DISPLAY_NAME_LENGTH = 80
const MAX_TOKEN_LENGTH = 512
const DEFAULT_FETCH_TIMEOUT_MS = 8000
const IDENTITY_TIMEOUT_MS = 1500
const MAX_RELAY_ERROR_CHARS = 240

export interface StoredUserProfile {
  handle: string | null
  display_name: string
  relay_url: string | null
  relay_token: string | null
  registered_at: string | null
  updated_at: string | null
}

export interface PublicUserProfile {
  handle: string | null
  display_name: string
  relay_url: string | null
  has_relay_token: boolean
  token_preview: string | null
  registered_at: string | null
  updated_at: string | null
  configured: boolean
  env_locked: boolean
}

export interface SuggestedIdentity {
  handle: string
  display_name: string
}

export interface VerifyRelayResult {
  ok: boolean
  connected: boolean
  handle: string | null
  display_name: string | null
  relay_url: string | null
  error: string | null
}

export interface ProfileStoreOptions {
  profilePath?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
}

export interface RegisterWithRelayInput {
  relay_url: unknown
  handle: unknown
  display_name?: unknown
}

export interface ConnectWithRelayTokenInput {
  relay_url: unknown
  relay_token: unknown
  display_name?: unknown
}

export interface UpdateProfileInput {
  display_name?: unknown
  handle?: unknown
}

export interface DisconnectRelayOptions {
  clearUrl?: boolean
}

export class ProfileError extends Error {
  readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'ProfileError'
    this.statusCode = statusCode
  }
}

export function normalizeHandle(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ProfileError(400, 'Handle must be a string.')
  }
  const normalized = raw.trim().toLowerCase()
  if (!HANDLE_RE.test(normalized)) {
    throw new ProfileError(
      400,
      'Handle must be 2-32 characters, start with a letter or number, and contain only lowercase letters, numbers, underscores, or hyphens.',
    )
  }
  return normalized
}

export function normalizeRelayUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ProfileError(400, 'Relay URL must be a string.')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new ProfileError(400, 'Relay URL is required.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ProfileError(400, 'Relay URL must be a valid http:// or https:// URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProfileError(400, 'Relay URL must use http:// or https://.')
  }
  if (parsed.username || parsed.password) {
    throw new ProfileError(400, 'Relay URL must not include embedded credentials.')
  }
  if (parsed.search || parsed.hash) {
    throw new ProfileError(400, 'Relay URL must not include query parameters or hash fragments.')
  }
  return parsed.toString().replace(/\/+$/, '')
}

export function normalizeDisplayName(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return ''
  }
  if (typeof raw !== 'string') {
    throw new ProfileError(400, 'Display name must be a string.')
  }
  return raw.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
}

export function maskToken(token: string | null | undefined): string | null {
  if (!token || typeof token !== 'string') return null
  const trimmed = token.trim()
  if (!trimmed) return null
  if (trimmed.length >= 8) {
    return `••••${trimmed.slice(-4)}`
  }
  return '••••'
}

function emptyStoredProfile(): StoredUserProfile {
  return {
    handle: null,
    display_name: '',
    relay_url: null,
    relay_token: null,
    registered_at: null,
    updated_at: null,
  }
}

function coerceNullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function getEnvOverrides(): {
  envUrl: string | null
  envToken: string | null
  envLocked: boolean
} {
  const envUrl = coerceNullableString(process.env.OWLERY_RELAY_URL)
  const envToken = coerceNullableString(process.env.OWLERY_RELAY_TOKEN)
  return {
    envUrl,
    envToken,
    envLocked: Boolean(envUrl || envToken),
  }
}

function resolveProfilePath(optionPath?: string): string {
  const explicit = coerceNullableString(optionPath)
  if (explicit) return path.resolve(explicit)
  const fromEnv = coerceNullableString(process.env.OWLERY_PROFILE_PATH)
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(os.homedir(), '.owlery', 'profile.json')
}

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(targetPath, mode)
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

function writeProfileAtomic(filePath: string, profile: StoredUserProfile): void {
  const dir = path.dirname(filePath)
  const dirExisted = fs.existsSync(dir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!dirExisted) {
    safeChmod(dir, 0o700)
  }

  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  const tmpPath = path.join(dir, tmpName)
  const serialized = `${JSON.stringify(profile, null, 2)}\n`

  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 })
    safeChmod(tmpPath, 0o600)
    fs.renameSync(tmpPath, filePath)
    safeChmod(filePath, 0o600)
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err
  }
}

function readProfileFile(filePath: string): StoredUserProfile {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return emptyStoredProfile()
    }
    console.warn(`[profile] Failed to read ${filePath}:`, err)
    return emptyStoredProfile()
  }

  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return emptyStoredProfile()
    }
    const record = parsed as Record<string, unknown>
    return {
      handle: coerceNullableString(record.handle),
      display_name:
        typeof record.display_name === 'string'
          ? record.display_name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
          : '',
      relay_url: coerceNullableString(record.relay_url),
      relay_token: coerceNullableString(record.relay_token),
      registered_at: coerceNullableString(record.registered_at),
      updated_at: coerceNullableString(record.updated_at),
    }
  } catch (err) {
    console.warn(`[profile] Failed to parse ${filePath}:`, err)
    return emptyStoredProfile()
  }
}

function toPublicProfile(stored: StoredUserProfile): PublicUserProfile {
  const { envUrl, envToken, envLocked } = getEnvOverrides()
  let effectiveUrl = envUrl ?? stored.relay_url
  if (effectiveUrl) {
    try {
      effectiveUrl = normalizeRelayUrl(effectiveUrl)
    } catch {
      // Keep raw value visible only if an env var is malformed so UI can show status.
    }
  }
  const effectiveToken = envToken ?? stored.relay_token
  return {
    handle: stored.handle,
    display_name: stored.display_name,
    relay_url: effectiveUrl,
    has_relay_token: Boolean(effectiveToken),
    token_preview: maskToken(effectiveToken),
    registered_at: stored.registered_at,
    updated_at: stored.updated_at,
    configured: Boolean(effectiveUrl && effectiveToken),
    env_locked: envLocked,
  }
}

function sanitizeSuggestedHandle(raw: string): string {
  const candidate = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[_-]+$/, '')
    .slice(0, 32)
  return HANDLE_RE.test(candidate) ? candidate : ''
}

function runCmd(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve('')
          return
        }
        resolve(String(stdout ?? '').trim())
      },
    )
  })
}

export async function detectSuggestedIdentity(): Promise<SuggestedIdentity> {
  const [gitName, ghLogin] = await Promise.all([
    runCmd('git', ['config', 'user.name'], IDENTITY_TIMEOUT_MS),
    runCmd('gh', ['api', 'user', '--jq', '.login'], IDENTITY_TIMEOUT_MS),
  ])

  let handle = sanitizeSuggestedHandle(ghLogin)
  if (!handle) {
    try {
      handle = sanitizeSuggestedHandle(os.userInfo().username)
    } catch {
      handle = ''
    }
  }

  const display_name = gitName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
  return { handle, display_name }
}

async function extractRelayErrorMessage(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json()
    if (typeof data === 'object' && data !== null) {
      const record = data as Record<string, unknown>
      const raw =
        typeof record.error === 'string'
          ? record.error
          : typeof record.message === 'string'
            ? record.message
            : null
      if (raw && raw.trim()) {
        return raw.trim().slice(0, MAX_RELAY_ERROR_CHARS)
      }
    }
  } catch {
    // Non-JSON or empty body.
  }
  return null
}

function validateRelayTokenInput(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ProfileError(400, 'Relay token must be a string.')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new ProfileError(400, 'Relay token is required.')
  }
  if (trimmed.length > MAX_TOKEN_LENGTH) {
    throw new ProfileError(400, `Relay token must be at most ${MAX_TOKEN_LENGTH} characters.`)
  }
  if (/\s/.test(trimmed)) {
    throw new ProfileError(400, 'Relay token must not contain whitespace.')
  }
  return trimmed
}

function formatFetchError(err: unknown, fallback: string): string {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    if ((err as { name?: unknown }).name === 'AbortError') {
      return 'Relay request timed out.'
    }
  }
  return fallback
}

export function createProfileStore(options: ProfileStoreOptions = {}) {
  const profilePath = resolveProfilePath(options.profilePath)
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS

  async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      return await fetchFn(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  function assertNotEnvLocked(): void {
    if (getEnvOverrides().envLocked) {
      throw new ProfileError(
        409,
        'Relay configuration is locked by OWLERY_RELAY_URL / OWLERY_RELAY_TOKEN environment variables.',
      )
    }
  }

  function getProfile(): PublicUserProfile {
    return toPublicProfile(readProfileFile(profilePath))
  }

  async function registerWithRelay(input: RegisterWithRelayInput): Promise<PublicUserProfile> {
    assertNotEnvLocked()
    const relayUrl = normalizeRelayUrl(input.relay_url)
    const handle = normalizeHandle(input.handle)
    const displayName = normalizeDisplayName(input.display_name)

    let response: Response
    try {
      response = await fetchWithTimeout(`${relayUrl}/v1/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle, display_name: displayName }),
      })
    } catch (err) {
      throw new ProfileError(502, formatFetchError(err, 'Could not reach the relay server.'))
    }

    if (response.status === 409) {
      const msg = await extractRelayErrorMessage(response)
      throw new ProfileError(409, msg || 'Handle is already registered on this relay.')
    }
    if (response.status === 400 || response.status === 422) {
      const msg = await extractRelayErrorMessage(response)
      throw new ProfileError(400, msg || 'Relay rejected registration details.')
    }
    if (response.status !== 200 && response.status !== 201) {
      const msg = await extractRelayErrorMessage(response)
      throw new ProfileError(502, msg || `Relay registration failed (HTTP ${response.status}).`)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new ProfileError(502, 'Relay returned an invalid JSON response.')
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new ProfileError(502, 'Relay returned an invalid registration response.')
    }
    const record = payload as Record<string, unknown>
    const token = coerceNullableString(record.token)
    if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) {
      throw new ProfileError(502, 'Relay registration response did not include a valid token.')
    }

    let resolvedHandle = handle
    if (typeof record.handle === 'string' && record.handle.trim()) {
      try {
        resolvedHandle = normalizeHandle(record.handle)
      } catch {
        throw new ProfileError(502, 'Relay returned an invalid handle.')
      }
    }

    const relayDisplayName =
      typeof record.display_name === 'string'
        ? record.display_name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        : ''
    const resolvedDisplayName = displayName || relayDisplayName

    const now = new Date().toISOString()
    const next: StoredUserProfile = {
      handle: resolvedHandle,
      display_name: resolvedDisplayName,
      relay_url: relayUrl,
      relay_token: token,
      registered_at: now,
      updated_at: now,
    }
    writeProfileAtomic(profilePath, next)
    return toPublicProfile(next)
  }

  async function connectWithRelayToken(
    input: ConnectWithRelayTokenInput,
  ): Promise<PublicUserProfile> {
    assertNotEnvLocked()
    const relayUrl = normalizeRelayUrl(input.relay_url)
    const relayToken = validateRelayTokenInput(input.relay_token)
    const inputDisplayName =
      input.display_name === undefined ? '' : normalizeDisplayName(input.display_name)

    let response: Response
    try {
      response = await fetchWithTimeout(`${relayUrl}/v1/me`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${relayToken}` },
      })
    } catch (err) {
      throw new ProfileError(502, formatFetchError(err, 'Could not reach the relay server.'))
    }

    if (response.status === 401 || response.status === 403) {
      throw new ProfileError(401, 'Relay rejected the token. Verify your token and try again.')
    }
    if (response.status !== 200) {
      const msg = await extractRelayErrorMessage(response)
      throw new ProfileError(502, msg || `Relay verification failed (HTTP ${response.status}).`)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new ProfileError(502, 'Relay returned an invalid JSON response.')
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new ProfileError(502, 'Relay returned an invalid profile response.')
    }
    const record = payload as Record<string, unknown>
    let relayHandle: string
    try {
      relayHandle = normalizeHandle(record.handle)
    } catch {
      throw new ProfileError(502, 'Relay returned an invalid handle.')
    }
    const relayDisplayName =
      typeof record.display_name === 'string'
        ? record.display_name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        : ''

    const existing = readProfileFile(profilePath)
    const now = new Date().toISOString()
    const next: StoredUserProfile = {
      handle: relayHandle,
      display_name: inputDisplayName || relayDisplayName || existing.display_name || '',
      relay_url: relayUrl,
      relay_token: relayToken,
      registered_at: existing.registered_at || now,
      updated_at: now,
    }
    writeProfileAtomic(profilePath, next)
    return toPublicProfile(next)
  }

  async function verifyRelayConnection(): Promise<VerifyRelayResult> {
    const stored = readProfileFile(profilePath)
    const { envUrl, envToken } = getEnvOverrides()
    const rawUrl = envUrl ?? stored.relay_url
    const effectiveToken = envToken ?? stored.relay_token

    if (!rawUrl || !effectiveToken) {
      return {
        ok: false,
        connected: false,
        handle: stored.handle,
        display_name: stored.display_name || null,
        relay_url: rawUrl,
        error: 'Relay is not configured',
      }
    }

    let relayUrl: string
    try {
      relayUrl = normalizeRelayUrl(rawUrl)
    } catch (err) {
      return {
        ok: false,
        connected: false,
        handle: stored.handle,
        display_name: stored.display_name || null,
        relay_url: rawUrl,
        error: err instanceof Error ? err.message : 'Invalid relay URL',
      }
    }

    let response: Response
    try {
      response = await fetchWithTimeout(`${relayUrl}/v1/me`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${effectiveToken}` },
      })
    } catch (err) {
      return {
        ok: false,
        connected: false,
        handle: stored.handle,
        display_name: stored.display_name || null,
        relay_url: relayUrl,
        error: formatFetchError(err, 'Could not reach the relay server.'),
      }
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        connected: false,
        handle: stored.handle,
        display_name: stored.display_name || null,
        relay_url: relayUrl,
        error: 'Relay rejected the token. It may have been revoked or expired.',
      }
    }

    if (response.status !== 200) {
      const msg = await extractRelayErrorMessage(response)
      return {
        ok: false,
        connected: false,
        handle: stored.handle,
        display_name: stored.display_name || null,
        relay_url: relayUrl,
        error: msg || `Relay check failed (HTTP ${response.status}).`,
      }
    }

    let relayHandle = stored.handle
    let relayDisplayName: string | null = stored.display_name || null
    try {
      const payload: unknown = await response.json()
      if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>
        const parsedHandle = coerceNullableString(record.handle)
        if (parsedHandle) relayHandle = parsedHandle.toLowerCase()
        if (typeof record.display_name === 'string') {
          const trimmed = record.display_name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
          if (trimmed) relayDisplayName = trimmed
        }
      }
    } catch {
      // Keep stored metadata if body cannot be parsed.
    }

    return {
      ok: true,
      connected: true,
      handle: relayHandle,
      display_name: relayDisplayName,
      relay_url: relayUrl,
      error: null,
    }
  }

  function updateProfile(input: UpdateProfileInput): PublicUserProfile {
    const stored = readProfileFile(profilePath)
    const { envToken } = getEnvOverrides()
    const isConnected = Boolean(envToken ?? stored.relay_token)

    let nextDisplayName = stored.display_name
    if (input.display_name !== undefined) {
      nextDisplayName = normalizeDisplayName(input.display_name)
    }

    let nextHandle = stored.handle
    if (input.handle !== undefined) {
      if (input.handle === null || (typeof input.handle === 'string' && !input.handle.trim())) {
        if (isConnected) {
          throw new ProfileError(
            400,
            'Cannot change handle while connected to a relay. Disconnect and re-register instead.',
          )
        }
        nextHandle = null
      } else {
        const normalized = normalizeHandle(input.handle)
        if (isConnected && normalized !== stored.handle) {
          throw new ProfileError(
            400,
            'Cannot change handle while connected to a relay. Disconnect and re-register instead.',
          )
        }
        nextHandle = normalized
      }
    }

    const next: StoredUserProfile = {
      ...stored,
      handle: nextHandle,
      display_name: nextDisplayName,
      updated_at: new Date().toISOString(),
    }
    writeProfileAtomic(profilePath, next)
    return toPublicProfile(next)
  }

  function disconnectRelay(disconnectOptions: DisconnectRelayOptions = {}): PublicUserProfile {
    assertNotEnvLocked()
    const stored = readProfileFile(profilePath)
    const next: StoredUserProfile = {
      ...stored,
      relay_token: null,
      registered_at: null,
      relay_url: disconnectOptions.clearUrl ? null : stored.relay_url,
      updated_at: new Date().toISOString(),
    }
    writeProfileAtomic(profilePath, next)
    return toPublicProfile(next)
  }

  return {
    profilePath,
    getProfile,
    registerWithRelay,
    connectWithRelayToken,
    verifyRelayConnection,
    updateProfile,
    disconnectRelay,
    detectSuggestedIdentity,
  }
}

export type ProfileStore = ReturnType<typeof createProfileStore>
