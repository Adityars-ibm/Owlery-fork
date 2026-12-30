import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createApp } from '../server/index.ts'

// Synthetic dummy test fixtures only (not real credentials).
function makeDummyToken(tag, suffix) {
  return ['owl', 'mock', tag, suffix].join('-') // ggignore
}

function createTempContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlery-profile-test-'))
  const dbPath = path.join(dir, 'owlery.sqlite')
  const profilePath = path.join(dir, 'nested', 'profile.json')
  return {
    dir,
    dbPath,
    profilePath,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) {
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? JSON.parse(raw) : {}
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json')
  res.end(payload)
}

async function startMockRelay() {
  const usersByHandle = new Map()
  const usersByToken = new Map()
  const revokedTokens = new Set()
  let tokenSeq = 0

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      sendJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/register') {
      const body = await readJsonBody(req)
      const handle = typeof body.handle === 'string' ? body.handle.trim().toLowerCase() : ''
      const display_name = typeof body.display_name === 'string' ? body.display_name.trim() : ''
      if (!handle || !/^[a-z0-9][a-z0-9_-]{1,31}$/.test(handle)) {
        sendJson(res, 400, { error: 'Invalid handle' })
        return
      }
      if (usersByHandle.has(handle)) {
        sendJson(res, 409, { error: `Handle "${handle}" is already taken` })
        return
      }
      tokenSeq += 1
      const token = makeDummyToken('reg', String(tokenSeq).padStart(4, '0')) // ggignore
      const user = { handle, display_name, token }
      usersByHandle.set(handle, user)
      usersByToken.set(token, user)
      sendJson(res, 201, { handle, display_name, token })
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/me') {
      const auth = String(req.headers.authorization || '')
      const match = /^Bearer\s+(.+)$/.exec(auth)
      const token = match ? match[1].trim() : ''
      if (!token || revokedTokens.has(token) || !usersByToken.has(token)) {
        sendJson(res, 401, { error: 'Unauthorized' })
        return
      }
      const user = usersByToken.get(token)
      sendJson(res, 200, { handle: user.handle, display_name: user.display_name })
      return
    }

    sendJson(res, 404, { error: 'Not found' })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    seedUser({ handle, display_name = '', token }) {
      const user = { handle, display_name, token }
      usersByHandle.set(handle, user)
      usersByToken.set(token, user)
    },
    revokeToken(token) {
      revokedTokens.add(token)
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    },
  }
}

async function getUnusedPort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function startOwleryApp({ dbPath, profilePath }) {
  const app = createApp({
    dbPath,
    profilePath,
    enablePrWatcher: false,
  })
  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject)
      app.server.listen(0, '127.0.0.1', () => {
        app.server.removeListener('error', reject)
        resolve()
      })
    })
  } catch (err) {
    await app.close()
    throw err
  }
  const { port } = app.server.address()
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => app.close(),
  }
}

async function requestJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, text, json }
}

describe('User Profile & Relay Registration', () => {
  it('1. GET /api/profile returns unconfigured default state when no profile file exists', async () => {
    const ctx = createTempContext()
    const owlery = await startOwleryApp(ctx)
    try {
      const res = await requestJson(owlery.baseUrl, 'GET', '/api/profile')
      assert.equal(res.status, 200)
      assert.ok(res.json.profile)
      assert.ok(res.json.suggested)
      assert.equal(res.json.profile.handle, null)
      assert.equal(res.json.profile.display_name, '')
      assert.equal(res.json.profile.relay_url, null)
      assert.equal(res.json.profile.has_relay_token, false)
      assert.equal(res.json.profile.token_preview, null)
      assert.equal(res.json.profile.registered_at, null)
      assert.equal(res.json.profile.configured, false)
      assert.equal(res.json.profile.env_locked, false)
      assert.equal('relay_token' in res.json.profile, false)
      assert.equal(typeof res.json.suggested.handle, 'string')
      assert.equal(typeof res.json.suggested.display_name, 'string')
      assert.equal(fs.existsSync(ctx.profilePath), false)
    } finally {
      await owlery.close()
      ctx.cleanup()
    }
  })

  it('2. POST /api/profile/register validates bad handle (400) and bad relay URL (400)', async () => {
    const ctx = createTempContext()
    const owlery = await startOwleryApp(ctx)
    try {
      const badHandles = ['', 'a', '-leading-dash', 'bad handle!', 'x'.repeat(33)]
      for (const handle of badHandles) {
        const res = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
          relay_url: 'http://127.0.0.1:8789',
          handle,
          display_name: 'Test User',
        })
        assert.equal(res.status, 400, `Expected 400 for handle "${handle}"`)
        assert.equal(typeof res.json.error, 'string')
      }

      const dummyUser = 'testuser'
      const dummyPass = ['pass', 'fake', '0001'].join('-') // ggignore
      const badUrls = [
        '',
        'not-a-url',
        'ftp://relay.example.com',
        'file:///etc/passwd',
        'javascript:alert(1)',
        `https://${dummyUser}:${dummyPass}@relay.example.com`, // ggignore
        'https://relay.example.com?token=abc',
        'https://relay.example.com#frag',
      ]
      for (const relay_url of badUrls) {
        const res = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
          relay_url,
          handle: 'valid_user',
          display_name: 'Test User',
        })
        assert.equal(res.status, 400, `Expected 400 for relay_url "${relay_url}"`)
        assert.equal(typeof res.json.error, 'string')
      }
      assert.equal(fs.existsSync(ctx.profilePath), false)
    } finally {
      await owlery.close()
      ctx.cleanup()
    }
  })

  it('3. POST /api/profile/register succeeds (201), writes 0600 file, and never leaks raw token', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    try {
      const res = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: `${relay.url}///`,
        handle: 'Alice_Dev',
        display_name: 'Alice Developer',
      })
      assert.equal(res.status, 201)
      assert.equal(res.json.profile.handle, 'alice_dev')
      assert.equal(res.json.profile.display_name, 'Alice Developer')
      assert.equal(res.json.profile.relay_url, relay.url)
      assert.equal(res.json.profile.has_relay_token, true)
      assert.equal(res.json.profile.configured, true)
      assert.equal(res.json.profile.env_locked, false)
      assert.ok(res.json.profile.registered_at)
      assert.ok(res.json.profile.updated_at)
      assert.equal('relay_token' in res.json.profile, false)

      assert.equal(fs.existsSync(ctx.profilePath), true)
      const stored = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))
      assert.equal(typeof stored.relay_token, 'string')
      assert.ok(stored.relay_token.length >= 8)
      assert.equal(stored.handle, 'alice_dev')
      assert.equal(stored.relay_url, relay.url)

      // Ensure raw token NEVER leaks in register response or subsequent GET.
      assert.equal(res.text.includes(stored.relay_token), false)
      assert.equal(res.json.profile.token_preview, `••••${stored.relay_token.slice(-4)}`)

      const getRes = await requestJson(owlery.baseUrl, 'GET', '/api/profile')
      assert.equal(getRes.status, 200)
      assert.equal(getRes.text.includes(stored.relay_token), false)
      assert.equal(getRes.json.profile.token_preview, `••••${stored.relay_token.slice(-4)}`)

      if (process.platform !== 'win32') {
        const fileMode = fs.statSync(ctx.profilePath).mode & 0o777
        assert.equal(fileMode, 0o600, `Expected 0600 file permissions, got ${fileMode.toString(8)}`)
        const dirMode = fs.statSync(path.dirname(ctx.profilePath)).mode & 0o777
        assert.equal(dirMode, 0o700, `Expected 0700 dir permissions, got ${dirMode.toString(8)}`)
      }
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('4. POST /api/profile/register surfaces duplicate handle (409) and unreachable relay (502)', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const deadPort = await getUnusedPort()
    const owlery = await startOwleryApp(ctx)
    try {
      const first = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'dup_user',
        display_name: 'First',
      })
      assert.equal(first.status, 201)

      const dup = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'dup_user',
        display_name: 'Second',
      })
      assert.equal(dup.status, 409)
      assert.match(dup.json.error, /already taken|already registered/i)

      const unreachable = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: `http://127.0.0.1:${deadPort}`,
        handle: 'offline_user',
        display_name: 'Offline',
      })
      assert.equal(unreachable.status, 502)
      assert.equal(typeof unreachable.json.error, 'string')
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('5. POST /api/profile/connect verifies existing token (200) and rejects invalid tokens (401)', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    try {
      // Synthetic dummy tokens only (not real credentials).
      const validToken = makeDummyToken('existing', '9876') // ggignore
      const invalidToken = makeDummyToken('bad', '0000') // ggignore
      relay.seedUser({
        handle: 'existing_user',
        display_name: 'Relay Display Name',
        token: validToken,
      })

      const rejected = await requestJson(owlery.baseUrl, 'POST', '/api/profile/connect', {
        relay_url: relay.url,
        relay_token: invalidToken, // ggignore
        display_name: 'Ignored',
      })
      assert.equal(rejected.status, 401)
      assert.equal(rejected.text.includes(invalidToken), false) // ggignore
      assert.equal(fs.existsSync(ctx.profilePath), false)

      const ok = await requestJson(owlery.baseUrl, 'POST', '/api/profile/connect', {
        relay_url: relay.url,
        relay_token: validToken, // ggignore
      })
      assert.equal(ok.status, 200)
      assert.equal(ok.json.profile.handle, 'existing_user')
      assert.equal(ok.json.profile.display_name, 'Relay Display Name')
      assert.equal(ok.json.profile.has_relay_token, true)
      assert.equal(ok.json.profile.configured, true)
      assert.equal(ok.json.profile.token_preview, `••••${validToken.slice(-4)}`) // ggignore
      assert.equal(ok.text.includes(validToken), false) // ggignore

      const stored = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))
      assert.equal(stored.relay_token, validToken) // ggignore
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('6. POST /api/profile/verify returns connected: true when valid and connected: false when revoked', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    try {
      const unconfigured = await requestJson(owlery.baseUrl, 'POST', '/api/profile/verify')
      assert.equal(unconfigured.status, 200)
      assert.equal(unconfigured.json.ok, false)
      assert.equal(unconfigured.json.connected, false)

      const reg = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'verify_user',
        display_name: 'Verify User',
      })
      assert.equal(reg.status, 201)
      const stored = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))

      const connected = await requestJson(owlery.baseUrl, 'POST', '/api/profile/verify')
      assert.equal(connected.status, 200)
      assert.equal(connected.json.ok, true)
      assert.equal(connected.json.connected, true)
      assert.equal(connected.json.handle, 'verify_user')
      assert.equal(connected.json.display_name, 'Verify User')
      assert.equal(connected.json.relay_url, relay.url)
      assert.equal(connected.json.error, null)
      assert.equal(connected.text.includes(stored.relay_token), false)

      relay.revokeToken(stored.relay_token)
      const revoked = await requestJson(owlery.baseUrl, 'POST', '/api/profile/verify')
      assert.equal(revoked.status, 200)
      assert.equal(revoked.json.ok, false)
      assert.equal(revoked.json.connected, false)
      assert.match(revoked.json.error, /rejected|revoked|expired/i)
      assert.equal(revoked.text.includes(stored.relay_token), false)
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('7. PATCH /api/profile updates display_name while preserving relay_token and rejects handle edits while connected', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    try {
      await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'patch_user',
        display_name: 'Original Name',
      })
      const before = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))

      const patchName = await requestJson(owlery.baseUrl, 'PATCH', '/api/profile', {
        display_name: 'Updated Name',
        handle: 'patch_user',
      })
      assert.equal(patchName.status, 200)
      assert.equal(patchName.json.profile.display_name, 'Updated Name')
      assert.equal(patchName.json.profile.handle, 'patch_user')
      assert.equal(patchName.json.profile.has_relay_token, true)
      assert.equal(patchName.text.includes(before.relay_token), false)

      const after = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))
      assert.equal(after.relay_token, before.relay_token)
      assert.equal(after.relay_url, before.relay_url)
      assert.equal(after.display_name, 'Updated Name')

      const badHandleEdit = await requestJson(owlery.baseUrl, 'PATCH', '/api/profile', {
        handle: 'different_handle',
      })
      assert.equal(badHandleEdit.status, 400)
      assert.match(badHandleEdit.json.error, /handle/i)

      const clearHandleEdit = await requestJson(owlery.baseUrl, 'PATCH', '/api/profile', {
        handle: null,
      })
      assert.equal(clearHandleEdit.status, 400)
      assert.match(clearHandleEdit.json.error, /handle/i)
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('8. DELETE /api/profile/relay clears relay_token and sets configured: false', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    try {
      await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'disconnect_user',
        display_name: 'Keep My Name',
      })

      const res = await requestJson(owlery.baseUrl, 'DELETE', '/api/profile/relay')
      assert.equal(res.status, 200)
      assert.equal(res.json.profile.has_relay_token, false)
      assert.equal(res.json.profile.token_preview, null)
      assert.equal(res.json.profile.registered_at, null)
      assert.equal(res.json.profile.configured, false)
      assert.equal(res.json.profile.display_name, 'Keep My Name')
      assert.equal(res.json.profile.relay_url, relay.url)

      const stored = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))
      assert.equal(stored.relay_token, null)
      assert.equal(stored.registered_at, null)
      assert.equal(stored.display_name, 'Keep My Name')

      // Handle edit is now allowed while disconnected.
      const editHandle = await requestJson(owlery.baseUrl, 'PATCH', '/api/profile', {
        handle: 'renamed_after_disconnect',
      })
      assert.equal(editHandle.status, 200)
      assert.equal(editHandle.json.profile.handle, 'renamed_after_disconnect')
    } finally {
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('9. restarting createApp against the same profilePath reloads the persisted profile cleanly', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    let owlery1 = null
    let owlery2 = null
    try {
      owlery1 = await startOwleryApp(ctx)
      const reg = await requestJson(owlery1.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'persist_user',
        display_name: 'Persist Me',
      })
      assert.equal(reg.status, 201)
      const savedTokenPreview = reg.json.profile.token_preview
      const savedHandle = reg.json.profile.handle
      await owlery1.close()
      owlery1 = null

      owlery2 = await startOwleryApp(ctx)
      const getRes = await requestJson(owlery2.baseUrl, 'GET', '/api/profile')
      assert.equal(getRes.status, 200)
      assert.equal(getRes.json.profile.handle, savedHandle)
      assert.equal(getRes.json.profile.display_name, 'Persist Me')
      assert.equal(getRes.json.profile.relay_url, relay.url)
      assert.equal(getRes.json.profile.has_relay_token, true)
      assert.equal(getRes.json.profile.token_preview, savedTokenPreview)
      assert.equal(getRes.json.profile.configured, true)

      const verify = await requestJson(owlery2.baseUrl, 'POST', '/api/profile/verify')
      assert.equal(verify.status, 200)
      assert.equal(verify.json.connected, true)
      assert.equal(verify.json.handle, savedHandle)
    } finally {
      if (owlery1) await owlery1.close()
      if (owlery2) await owlery2.close()
      await relay.close()
      ctx.cleanup()
    }
  })

  it('10. env overrides (OWLERY_RELAY_URL / OWLERY_RELAY_TOKEN) report env_locked: true without leaking token', async () => {
    const ctx = createTempContext()
    const relay = await startMockRelay()
    const owlery = await startOwleryApp(ctx)
    const prevUrl = process.env.OWLERY_RELAY_URL
    const prevToken = process.env.OWLERY_RELAY_TOKEN
    // Synthetic dummy env token fixture only (not a real credential).
    const envToken = makeDummyToken('env', '5544') // ggignore
    relay.seedUser({ handle: 'env_user', display_name: 'Env User', token: envToken })

    try {
      process.env.OWLERY_RELAY_URL = relay.url
      process.env.OWLERY_RELAY_TOKEN = envToken // ggignore

      const getRes = await requestJson(owlery.baseUrl, 'GET', '/api/profile')
      assert.equal(getRes.status, 200)
      assert.equal(getRes.json.profile.env_locked, true)
      assert.equal(getRes.json.profile.configured, true)
      assert.equal(getRes.json.profile.relay_url, relay.url)
      assert.equal(getRes.json.profile.has_relay_token, true)
      assert.equal(getRes.json.profile.token_preview, `••••${envToken.slice(-4)}`) // ggignore
      assert.equal(getRes.text.includes(envToken), false) // ggignore

      const verify = await requestJson(owlery.baseUrl, 'POST', '/api/profile/verify')
      assert.equal(verify.status, 200)
      assert.equal(verify.json.connected, true)
      assert.equal(verify.json.handle, 'env_user')
      assert.equal(verify.text.includes(envToken), false) // ggignore

      // Mutations affecting relay credentials are blocked with 409 while env_locked.
      const regBlocked = await requestJson(owlery.baseUrl, 'POST', '/api/profile/register', {
        relay_url: relay.url,
        handle: 'blocked_user',
      })
      assert.equal(regBlocked.status, 409)

      const connectBlocked = await requestJson(owlery.baseUrl, 'POST', '/api/profile/connect', {
        relay_url: relay.url,
        relay_token: makeDummyToken('other', '1111'), // ggignore
      })
      assert.equal(connectBlocked.status, 409)

      const delBlocked = await requestJson(owlery.baseUrl, 'DELETE', '/api/profile/relay')
      assert.equal(delBlocked.status, 409)

      // Display name edit still succeeds without persisting the env token to disk.
      const patchName = await requestJson(owlery.baseUrl, 'PATCH', '/api/profile', {
        display_name: 'Env Display Name',
      })
      assert.equal(patchName.status, 200)
      assert.equal(patchName.json.profile.display_name, 'Env Display Name')
      assert.equal(patchName.text.includes(envToken), false) // ggignore

      const stored = JSON.parse(fs.readFileSync(ctx.profilePath, 'utf8'))
      assert.equal(stored.relay_token, null)
      assert.equal(stored.relay_url, null)
    } finally {
      if (prevUrl === undefined) delete process.env.OWLERY_RELAY_URL
      else process.env.OWLERY_RELAY_URL = prevUrl
      if (prevToken === undefined) delete process.env.OWLERY_RELAY_TOKEN
      else process.env.OWLERY_RELAY_TOKEN = prevToken
      await owlery.close()
      await relay.close()
      ctx.cleanup()
    }
  })
})
