import { spawn } from 'node:child_process'
import process from 'node:process'

const API_HOST = '127.0.0.1'
const API_PORT = process.env.OWLERY_PORT || process.env.PORT || '8787'
const WEB_URL = 'http://127.0.0.1:5173'
const API_URL = `http://${API_HOST}:${API_PORT}`

const children = []
let shuttingDown = false

function shutdown(exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true

  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited process errors.
      }
    }
  }

  const forceKillTimer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore already-exited process errors.
        }
      }
    }
    process.exit(exitCode)
  }, 3000)
  forceKillTimer.unref()

  // Wait briefly for children to exit cleanly
  let remaining = children.filter((child) => child.exitCode === null).length
  if (remaining === 0) {
    clearTimeout(forceKillTimer)
    process.exit(exitCode)
    return
  }

  for (const child of children) {
    if (child.exitCode === null) {
      child.once('exit', () => {
        remaining -= 1
        if (remaining <= 0) {
          clearTimeout(forceKillTimer)
          process.exit(exitCode)
        }
      })
    }
  }
}

console.log('Starting Owlery...')
console.log(`  API server: ${API_URL}`)
console.log(`  Web UI:     ${WEB_URL}`)

const api = spawn(
  process.execPath,
  ['--watch', '--experimental-strip-types', 'server/index.ts'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      PORT: String(API_PORT),
    },
  },
)
children.push(api)

const web = spawn('npx', ['vite', '--host', '127.0.0.1'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env },
})
children.push(web)

for (const [label, child] of [
  ['API server', api],
  ['Vite dev server', web],
]) {
  child.on('error', (err) => {
    console.error(`[owlery] Failed to start ${label}:`, err)
    shutdown(1)
  })
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[owlery] ${label} exited unexpectedly (code=${code}, signal=${signal})`)
      shutdown(typeof code === 'number' && code !== 0 ? code : 1)
    }
  })
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
