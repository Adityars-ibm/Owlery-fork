#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

function fail(message) {
  console.error(`owlery: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (
      arg === '--event' ||
      arg === '--thread' ||
      arg === '--board' ||
      arg === '--channel' ||
      arg === '--task' ||
      arg === '--next' ||
      arg === '--next-prompt' ||
      arg === '--brief-file' ||
      arg === '--file' ||
      arg === '--description' ||
      arg === '--media-type' ||
      arg === '--id' ||
      arg === '--content' ||
      arg === '--html' ||
      arg === '--template' ||
      arg === '--name' ||
      arg === '--steps' ||
      arg === '--steps-file' ||
      arg === '--prompt' ||
      arg === '--max-loops' ||
      arg === '--max-cost'
    ) {
      const next = argv[i + 1]
      if (next === undefined) {
        fail(`Missing value for ${arg}`)
      }
      const key =
        arg === '--channel'
          ? 'board'
          : arg === '--next-prompt'
            ? 'nextPrompt'
            : arg === '--brief-file'
              ? 'briefFile'
              : arg === '--media-type'
                ? 'mediaType'
                : arg === '--steps-file'
                  ? 'stepsFile'
                  : arg === '--max-loops'
                    ? 'maxLoops'
                    : arg === '--max-cost'
                      ? 'maxCost'
                      : arg.slice(2)
      flags[key] = next
      i += 1
    } else if (arg === '--shared') {
      flags.shared = true
    } else if (arg === '--mine') {
      flags.mine = true
    } else if (arg === '--all') {
      flags.all = true
    } else if (arg === '--save-template') {
      flags.saveTemplate = true
    } else if (arg.startsWith('--event=')) {
      flags.event = arg.slice('--event='.length)
    } else if (arg.startsWith('--thread=')) {
      flags.thread = arg.slice('--thread='.length)
    } else if (arg.startsWith('--board=')) {
      flags.board = arg.slice('--board='.length)
    } else if (arg.startsWith('--channel=')) {
      flags.board = arg.slice('--channel='.length)
    } else if (arg.startsWith('--task=')) {
      flags.task = arg.slice('--task='.length)
    } else if (arg.startsWith('--next=')) {
      flags.next = arg.slice('--next='.length)
    } else if (arg.startsWith('--next-prompt=')) {
      flags.nextPrompt = arg.slice('--next-prompt='.length)
    } else if (arg.startsWith('--brief-file=')) {
      flags.briefFile = arg.slice('--brief-file='.length)
    } else if (arg.startsWith('--file=')) {
      flags.file = arg.slice('--file='.length)
    } else if (arg.startsWith('--description=')) {
      flags.description = arg.slice('--description='.length)
    } else if (arg.startsWith('--media-type=')) {
      flags.mediaType = arg.slice('--media-type='.length)
    } else if (arg.startsWith('--id=')) {
      flags.id = arg.slice('--id='.length)
    } else if (arg.startsWith('--content=')) {
      flags.content = arg.slice('--content='.length)
    } else if (arg.startsWith('--html=')) {
      flags.html = arg.slice('--html='.length)
    } else if (arg.startsWith('--template=')) {
      flags.template = arg.slice('--template='.length)
    } else if (arg.startsWith('--name=')) {
      flags.name = arg.slice('--name='.length)
    } else if (arg.startsWith('--steps=')) {
      flags.steps = arg.slice('--steps='.length)
    } else if (arg.startsWith('--steps-file=')) {
      flags.stepsFile = arg.slice('--steps-file='.length)
    } else if (arg.startsWith('--prompt=')) {
      flags.prompt = arg.slice('--prompt='.length)
    } else if (arg.startsWith('--max-loops=')) {
      flags.maxLoops = arg.slice('--max-loops='.length)
    } else if (arg.startsWith('--max-cost=')) {
      flags.maxCost = arg.slice('--max-cost='.length)
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

async function requestJson(url, method = 'GET', payload, timeoutMsOverride) {
  let response
  let text
  const rawTimeout = Number(process.env.OWLERY_CLI_TIMEOUT_MS)
  const baseTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 30_000
  const timeoutMs =
    Number.isFinite(timeoutMsOverride) && timeoutMsOverride > baseTimeoutMs
      ? timeoutMsOverride
      : baseTimeoutMs
  try {
    response = await fetch(url, {
      method,
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (err) {
    fail(`Request failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!response.ok) {
    let detail = text
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed.error === 'string') {
        detail = parsed.error
      }
    } catch {
      // Use raw response text.
    }
    fail(`HTTP ${response.status}: ${detail || response.statusText}`)
  }

  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function getJson(url) {
  return requestJson(url, 'GET')
}

const ARTIFACT_EXT_MEDIA_TYPES = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
}

const BINARY_ARTIFACT_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
])

function inferArtifactMediaType(filePath) {
  const ext = path.extname(String(filePath)).toLowerCase()
  return ARTIFACT_EXT_MEDIA_TYPES[ext] || 'text/plain'
}

function postJson(url, payload, timeoutMsOverride) {
  return requestJson(url, 'POST', payload, timeoutMsOverride)
}

function formatMemoryPreview(content, maxChars = 120) {
  const singleLine = String(content ?? '').replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`
}

function summarizeMemory(m) {
  return {
    key: m.key,
    scope: m.agent_id === null ? 'shared' : 'agent',
    updated_at: m.updated_at,
    preview: formatMemoryPreview(m.content, 120),
  }
}

function buildMemoryQueryParams(flags, agentId, extra = {}) {
  const flagCount = (flags.shared ? 1 : 0) + (flags.mine ? 1 : 0) + (flags.all ? 1 : 0)
  if (flagCount > 1) {
    fail('Specify at most one of --shared, --mine, or --all')
  }
  const params = new URLSearchParams()
  if (flags.shared) {
    params.set('scope', 'shared')
  } else if (flags.mine) {
    if (!agentId) {
      fail('Missing OWLERY_AGENT_ID environment variable (required for --mine)')
    }
    params.set('scope', 'agent')
    params.set('agent_id', agentId)
  } else if (flags.all) {
    params.set('scope', 'all')
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) {
      params.set(k, String(v))
    }
  }
  return params
}

const PROC_VALUE_FLAGS = new Map([
  ['--task', 'task'],
  ['--name', 'name'],
  ['--cmd', 'cmd'],
  ['--command', 'cmd'],
  ['--kind', 'kind'],
  ['--cwd', 'cwd'],
  ['--env-file', 'envFile'],
  ['--url', 'url'],
  ['--ready-pattern', 'readyPattern'],
  ['--wait-for', 'waitFor'],
  ['--timeout', 'timeout'],
  ['--tail', 'tail'],
  ['--head', 'head'],
  ['--grep', 'grep'],
  ['--stream', 'stream'],
  ['--since', 'since'],
])

const PROC_BOOL_FLAGS = new Map([
  ['--replace', 'replace'],
  ['--wait-port', 'waitPort'],
  ['--wait-exit', 'waitExit'],
  ['--raw', 'raw'],
])

function parseProcArgs(argv) {
  const positionals = []
  const flags = { ports: [], envs: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--port') {
      const next = argv[i + 1]
      if (next === undefined) fail('Missing value for --port')
      flags.ports.push(next)
      i += 1
    } else if (arg.startsWith('--port=')) {
      flags.ports.push(arg.slice('--port='.length))
    } else if (arg === '--env') {
      const next = argv[i + 1]
      if (next === undefined) fail('Missing value for --env')
      flags.envs.push(next)
      i += 1
    } else if (arg.startsWith('--env=')) {
      flags.envs.push(arg.slice('--env='.length))
    } else if (PROC_BOOL_FLAGS.has(arg)) {
      flags[PROC_BOOL_FLAGS.get(arg)] = true
    } else if (PROC_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1]
      if (next === undefined) fail(`Missing value for ${arg}`)
      flags[PROC_VALUE_FLAGS.get(arg)] = next
      i += 1
    } else {
      const eqIdx = arg.indexOf('=')
      if (eqIdx > 0 && PROC_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
        flags[PROC_VALUE_FLAGS.get(arg.slice(0, eqIdx))] = arg.slice(eqIdx + 1)
      } else if (arg.startsWith('--')) {
        fail(`Unknown option "${arg}"`)
      } else {
        positionals.push(arg)
      }
    }
  }
  return { positionals, flags }
}

function parseProcTaskId(flags, required) {
  const taskId =
    flags.task !== undefined
      ? String(flags.task).trim() || null
      : (process.env.OWLERY_TASK_ID || '').trim() || null
  if (required && !taskId) {
    fail('Missing OWLERY_TASK_ID environment variable (or pass --task <id>)')
  }
  return taskId
}

function parseProcTimeoutSec(raw) {
  if (raw === undefined) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) {
    fail('Invalid --timeout value (must be a positive number of seconds)')
  }
  return num
}

function parseProcNonNegInt(raw, flagName) {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(String(raw))) {
    fail(`Invalid ${flagName} value (must be a non-negative integer)`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < 0) {
    fail(`Invalid ${flagName} value (must be a non-negative integer)`)
  }
  return num
}

async function resolveProcTarget(apiUrl, taskId, nameOrId) {
  const needle = String(nameOrId ?? '').trim()
  if (!needle) {
    fail('Process name or id is required')
  }
  const needleLower = needle.toLowerCase()
  const list = await getJson(`${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes`)
  const procs = Array.isArray(list) ? list : []

  const activeByName = procs.filter(
    (p) =>
      (p.status === 'running' || p.status === 'starting') &&
      typeof p.name === 'string' &&
      p.name.toLowerCase() === needleLower,
  )
  if (activeByName.length === 1) return activeByName[0]
  if (activeByName.length > 1) {
    fail(
      `Ambiguous running process name "${needle}" (${activeByName.map((p) => p.id.slice(0, 8)).join(', ')}); pass an id`,
    )
  }

  const exactId = procs.find((p) => p.id === needle)
  if (exactId) return exactId

  const prefixMatches = procs.filter((p) => typeof p.id === 'string' && p.id.startsWith(needle))
  if (prefixMatches.length === 1) return prefixMatches[0]
  if (prefixMatches.length > 1) {
    fail(
      `Ambiguous process id prefix "${needle}" (${prefixMatches.map((p) => p.id.slice(0, 8)).join(', ')})`,
    )
  }

  const anyByName = procs.filter(
    (p) => typeof p.name === 'string' && p.name.toLowerCase() === needleLower,
  )
  if (anyByName.length === 1) return anyByName[0]
  if (anyByName.length > 1) {
    fail(
      `Ambiguous process name "${needle}" (${anyByName.map((p) => `${p.id.slice(0, 8)}:${p.status}`).join(', ')}); pass an id`,
    )
  }

  fail(`Process not found: "${needle}"`)
}

async function handleProcCommand({ apiUrl, projectId, agentName, rest }) {
  const { positionals, flags } = parseProcArgs(rest)
  const [sub, ...args] = positionals

  if (sub === 'configs') {
    const taskId = parseProcTaskId(flags, false)
    const params = new URLSearchParams({ forAgent: '1' })
    if (taskId) params.set('taskId', taskId)
    const result = await getJson(
      `${apiUrl}/api/projects/${encodeURIComponent(projectId)}/run-configs?${params.toString()}`,
    )
    console.log(JSON.stringify(result))
    return
  }

  if (sub === 'list') {
    const taskId = parseProcTaskId(flags, true)
    const result = await getJson(`${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes`)
    console.log(JSON.stringify(result))
    return
  }

  if (sub === 'start') {
    const taskId = parseProcTaskId(flags, true)
    if (args.length > 1) {
      fail(
        'Usage: owlery proc start [<config-name>] [--name <name>] [--cmd "<cmd>"] [--kind service|script] [--cwd <rel>] [--port <NAME>...] [--env K=V...] [--env-file <path>] [--url <tpl>] [--ready-pattern <re>] [--replace] [--wait-for "<re>"] [--wait-port] [--wait-exit] [--timeout <sec>] [--task <id>]',
      )
    }
    const payload = {
      started_by: agentName || 'agent',
    }
    if (args[0]) payload.config_name = args[0]
    if (flags.name !== undefined) payload.name = String(flags.name)
    if (flags.cmd !== undefined) payload.command = String(flags.cmd)
    if (flags.kind !== undefined) {
      const kind = String(flags.kind).trim()
      if (kind !== 'service' && kind !== 'script') {
        fail('Invalid --kind value (must be service or script)')
      }
      payload.kind = kind
    }
    if (flags.cwd !== undefined) payload.cwd_rel = String(flags.cwd)
    if (flags.ports.length > 0) {
      payload.port_names = flags.ports
        .flatMap((entry) => String(entry).split(','))
        .map((s) => s.trim())
        .filter(Boolean)
    }
    if (flags.envs.length > 0) {
      const env = {}
      for (const item of flags.envs) {
        const eqIdx = item.indexOf('=')
        if (eqIdx <= 0) {
          fail(`Invalid --env value "${item}" (expected KEY=VALUE)`)
        }
        const key = item.slice(0, eqIdx)
        const val = item.slice(eqIdx + 1)
        env[key] = val
      }
      payload.env = env
    }
    if (flags.envFile !== undefined) payload.env_file = String(flags.envFile)
    if (flags.url !== undefined) payload.url_template = String(flags.url)
    if (flags.readyPattern !== undefined) payload.ready_pattern = String(flags.readyPattern)
    if (flags.replace) payload.replace = true
    if (flags.waitFor !== undefined) payload.wait_for = String(flags.waitFor)
    if (flags.waitPort) payload.wait_port = true
    if (flags.waitExit) payload.wait_exit = true
    const timeoutSec = parseProcTimeoutSec(flags.timeout)
    if (timeoutSec !== undefined) payload.timeout_sec = timeoutSec
    const hasWait =
      flags.waitFor !== undefined || Boolean(flags.waitPort) || Boolean(flags.waitExit)
    const requestTimeoutMs =
      timeoutSec !== undefined
        ? Math.ceil((timeoutSec + 15) * 1000)
        : hasWait
          ? Math.ceil((30 + 15) * 1000)
          : undefined
    const result = await postJson(
      `${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes`,
      payload,
      requestTimeoutMs,
    )
    console.log(JSON.stringify(result))
    return
  }

  if (sub === 'stop') {
    const taskId = parseProcTaskId(flags, true)
    const targetName = args[0]
    if (!targetName || args.length > 1) {
      fail('Usage: owlery proc stop <name-or-id> [--task <id>]')
    }
    const target = await resolveProcTarget(apiUrl, taskId, targetName)
    const result = await postJson(
      `${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(target.id)}/stop`,
    )
    console.log(JSON.stringify(result))
    return
  }

  if (sub === 'restart') {
    const taskId = parseProcTaskId(flags, true)
    const targetName = args[0]
    if (!targetName || args.length > 1) {
      fail(
        'Usage: owlery proc restart <name-or-id> [--wait-for "<re>"] [--wait-port] [--timeout <sec>] [--task <id>]',
      )
    }
    const target = await resolveProcTarget(apiUrl, taskId, targetName)
    const payload = {}
    if (flags.waitFor !== undefined) payload.wait_for = String(flags.waitFor)
    if (flags.waitPort) payload.wait_port = true
    const timeoutSec = parseProcTimeoutSec(flags.timeout)
    if (timeoutSec !== undefined) payload.timeout_sec = timeoutSec
    const hasWait = flags.waitFor !== undefined || Boolean(flags.waitPort)
    const requestTimeoutMs =
      timeoutSec !== undefined
        ? Math.ceil((timeoutSec + 15) * 1000)
        : hasWait
          ? Math.ceil((30 + 15) * 1000)
          : undefined
    const result = await postJson(
      `${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(target.id)}/restart`,
      payload,
      requestTimeoutMs,
    )
    console.log(JSON.stringify(result))
    return
  }

  if (sub === 'logs') {
    const taskId = parseProcTaskId(flags, true)
    const targetName = args[0]
    if (!targetName || args.length > 1) {
      fail(
        'Usage: owlery proc logs <name-or-id> [--tail <n>] [--head <n>] [--grep <pattern>] [--stream all|stdout|stderr] [--since <dur-or-iso>] [--raw] [--task <id>]',
      )
    }
    const target = await resolveProcTarget(apiUrl, taskId, targetName)
    const params = new URLSearchParams()
    const tail = parseProcNonNegInt(flags.tail, '--tail')
    const head = parseProcNonNegInt(flags.head, '--head')
    if (tail !== undefined) {
      params.set('tail', String(tail))
    } else if (head === undefined) {
      params.set('tail', '100')
    }
    if (head !== undefined) params.set('head', String(head))
    if (flags.grep !== undefined) params.set('grep', String(flags.grep))
    if (flags.stream !== undefined) {
      const stream = String(flags.stream).trim().toLowerCase()
      if (stream !== 'all' && stream !== 'stdout' && stream !== 'stderr' && stream !== 'system') {
        fail('Invalid --stream value (must be all, stdout, stderr, or system)')
      }
      params.set('stream', stream)
    }
    if (flags.since !== undefined) params.set('since', String(flags.since))

    const result = await getJson(
      `${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/processes/${encodeURIComponent(target.id)}/logs?${params.toString()}`,
    )
    if (flags.raw) {
      const entries = Array.isArray(result?.entries) ? result.entries : []
      if (entries.length > 0) {
        process.stdout.write(entries.map((e) => `${e.ts} [${e.stream}] ${e.text}`).join('\n') + '\n')
      }
    } else {
      console.log(JSON.stringify(result))
    }
    return
  }

  fail('Usage: owlery proc <configs|list|start|stop|restart|logs> ...')
}

async function main() {
  const apiUrl = (process.env.OWLERY_API_URL || '').replace(/\/+$/, '')
  const projectId = process.env.OWLERY_PROJECT_ID || ''
  const agentId = process.env.OWLERY_AGENT_ID || ''
  const agentName = process.env.OWLERY_AGENT_NAME || ''
  const rawHop = Number(process.env.OWLERY_HOP_COUNT || 0)
  const hopCount = Number.isFinite(rawHop) ? rawHop + 1 : 1

  if (!apiUrl || !projectId) {
    fail('Missing required OWLERY_API_URL or OWLERY_PROJECT_ID environment variables')
  }

  const [command, ...rest] = process.argv.slice(2)
  if (command === 'proc' || command === 'process') {
    await handleProcCommand({ apiUrl, projectId, agentName, rest })
    return
  }
  const { positionals, flags } = parseArgs(rest)

  if (command === 'post') {
    const body = positionals.join(' ').trim()
    if (!body) {
      fail('Usage: owlery post "<message>" [--event <type>] [--thread <id>] [--task <id>]')
    }
    if (!agentName) {
      fail('Missing OWLERY_AGENT_NAME environment variable')
    }

    const taskId =
      flags.task !== undefined
        ? String(flags.task).trim() || null
        : (process.env.OWLERY_TASK_ID || '').trim() || null

    const runId = (process.env.OWLERY_RUN_ID || '').trim() || null
    const result = await postJson(`${apiUrl}/api/projects/${encodeURIComponent(projectId)}/messages`, {
      author_type: 'agent',
      author_name: agentName,
      body,
      task_id: taskId,
      run_id: runId,
      event_type: flags.event || null,
      thread_id: flags.thread || null,
      hop_count: hopCount,
    })
    console.log(JSON.stringify(result))
    return
  }

  if (command === 'remember') {
    const unknownFlag = Object.keys(flags).find((k) => k !== 'shared')
    if (unknownFlag) {
      fail(`Unknown option "--${unknownFlag}". Usage: owlery remember "<key>" "<content>" [--shared]`)
    }
    const unknownPositionalFlag = positionals.find((p) => /^--[a-zA-Z0-9-]+(?:=.*)?$/.test(p))
    if (unknownPositionalFlag) {
      fail(`Unknown option "${unknownPositionalFlag}". Usage: owlery remember "<key>" "<content>" [--shared]`)
    }
    const [key, ...contentParts] = positionals
    const content = contentParts.join(' ')
    if (!key || !content) {
      fail('Usage: owlery remember "<key>" "<content>" [--shared]')
    }
    const isShared = Boolean(flags.shared)
    if (!isShared && !agentId) {
      fail('Missing OWLERY_AGENT_ID environment variable (or pass --shared)')
    }

    const result = await postJson(`${apiUrl}/api/projects/${encodeURIComponent(projectId)}/memories`, {
      key,
      content,
      agent_id: isShared ? null : agentId,
    })
    console.log(JSON.stringify(result))
    return
  }

  if (command === 'memory') {
    const [sub, ...args] = positionals
    const baseUrl = `${apiUrl}/api/projects/${encodeURIComponent(projectId)}/memories`

    if (sub === 'list') {
      const params = buildMemoryQueryParams(flags, agentId)
      const qs = params.toString()
      const entries = await getJson(qs ? `${baseUrl}?${qs}` : baseUrl)
      console.log(JSON.stringify(Array.isArray(entries) ? entries.map(summarizeMemory) : []))
      return
    }

    if (sub === 'get') {
      const key = args.join(' ').trim()
      if (!key) {
        fail('Usage: owlery memory get "<key>" [--shared|--mine|--all]')
      }
      const params = buildMemoryQueryParams(flags, agentId, { key })
      const entries = await getJson(`${baseUrl}?${params.toString()}`)
      const match = Array.isArray(entries)
        ? (agentId ? entries.find((m) => m.agent_id === agentId) : undefined) ||
          entries.find((m) => m.agent_id === null) ||
          (flags.all ? entries[0] : undefined)
        : undefined
      if (!match) {
        fail(`Memory not found for key "${key}"`)
      }
      console.log(JSON.stringify(match))
      return
    }

    if (sub === 'search') {
      const query = args.join(' ').trim()
      if (!query) {
        fail('Usage: owlery memory search "<query>" [--shared|--mine|--all]')
      }
      const params = buildMemoryQueryParams(flags, agentId, { q: query })
      const entries = await getJson(`${baseUrl}?${params.toString()}`)
      console.log(JSON.stringify(Array.isArray(entries) ? entries.map(summarizeMemory) : []))
      return
    }

    fail('Usage: owlery memory <list|get "<key>"|search "<query>"> [--shared|--mine|--all]')
  }

  if (command === 'ask') {
    const [title, ...briefParts] = positionals
    let brief = ''
    if (flags.briefFile) {
      try {
        brief = fs.readFileSync(String(flags.briefFile), 'utf8').trim()
      } catch (err) {
        fail(`Failed to read --brief-file "${flags.briefFile}": ${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      brief = briefParts.join(' ').trim()
      if (brief && !brief.includes('\n') && brief.includes('\\n')) {
        brief = brief.replace(/\\n/g, '\n').trim()
      }
    }
    if (!title || !brief) {
      fail('Usage: owlery ask "<title>" "<brief>" [--brief-file <path>] [--next <agent>] [--next-prompt "<msg>"] [--event <type>] [--task <id>]')
    }
    if (!agentName) {
      fail('Missing OWLERY_AGENT_NAME environment variable')
    }
    const taskId =
      flags.task !== undefined
        ? String(flags.task).trim() || null
        : (process.env.OWLERY_TASK_ID || '').trim() || null

    const result = await postJson(`${apiUrl}/api/projects/${encodeURIComponent(projectId)}/approvals`, {
      title: title.trim(),
      brief,
      agent_id: agentId || null,
      agent_name: agentName,
      task_id: taskId,
      next_agent: flags.next ? String(flags.next).trim() || null : null,
      next_prompt: flags.nextPrompt ? String(flags.nextPrompt).trim() || null : null,
      next_event: flags.event ? String(flags.event).trim() || null : null,
    })
    console.log(JSON.stringify(result))
    return
  }

  if (command === 'workflow') {
    const [sub] = positionals

    if (sub === 'list') {
      const result = await getJson(`${apiUrl}/api/projects/${encodeURIComponent(projectId)}/workflows`)
      console.log(JSON.stringify(result))
      return
    }

    const taskId =
      flags.task !== undefined
        ? String(flags.task).trim() || null
        : (process.env.OWLERY_TASK_ID || '').trim() || null

    if (!taskId) {
      fail('Missing OWLERY_TASK_ID environment variable (or pass --task <id>)')
    }
    const base = `${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/workflow`

    if (sub === 'status') {
      const result = await getJson(base)
      console.log(JSON.stringify(result))
      return
    }

    if (sub === 'propose') {
      const template = flags.template !== undefined ? String(flags.template).trim() : ''
      const name = flags.name !== undefined ? String(flags.name).trim() : ''
      const hasStepsInline = flags.steps !== undefined
      const hasStepsFile = flags.stepsFile !== undefined

      if (hasStepsInline && hasStepsFile) {
        fail('Specify only one of --steps or --steps-file')
      }
      if (template && (name || hasStepsInline || hasStepsFile)) {
        fail('Specify either --template or --name with --steps/--steps-file, not both')
      }
      if (!template && (!name || (!hasStepsInline && !hasStepsFile))) {
        fail('Usage: owlery workflow propose (--template <id-or-name> | --name "<name>" (--steps \'<json>\' | --steps-file <path>)) [--prompt "<msg>"] [--description "<desc>"] [--save-template] [--max-loops <n>] [--max-cost <usd>] [--task <id>]\nSteps may be agent steps ({agent, gate, instruction?}) or deterministic shell command steps ({type: "command", command, agent?: "verify", gate, timeout_sec?: 300, on_fail?: "pause"|"send_back", save_artifact?: true}).')
      }

      const payload = {}
      if (template) {
        payload.template = template
      } else {
        let rawSteps = ''
        if (hasStepsFile) {
          try {
            rawSteps = fs.readFileSync(String(flags.stepsFile), 'utf8')
          } catch (err) {
            fail(`Failed to read --steps-file "${flags.stepsFile}": ${err instanceof Error ? err.message : String(err)}`)
          }
        } else {
          rawSteps = String(flags.steps)
        }
        let parsedSteps
        try {
          parsedSteps = JSON.parse(rawSteps)
        } catch (err) {
          fail(`Invalid JSON for workflow steps: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (!Array.isArray(parsedSteps) || parsedSteps.length === 0) {
          fail('Workflow steps must be a non-empty JSON array')
        }
        payload.name = name
        payload.steps = parsedSteps
      }

      if (flags.prompt !== undefined && String(flags.prompt).trim()) {
        payload.prompt = String(flags.prompt).trim()
      }
      if (flags.description !== undefined) {
        payload.description = String(flags.description).trim()
      }
      if (flags.saveTemplate) {
        payload.save_as_template = true
      }
      if (flags.maxLoops !== undefined) {
        const maxLoops = Number(flags.maxLoops)
        if (!Number.isInteger(maxLoops) || maxLoops < 0) {
          fail('Invalid --max-loops value (must be a non-negative integer)')
        }
        payload.max_loops = maxLoops
      }
      if (flags.maxCost !== undefined) {
        const maxCost = Number(flags.maxCost)
        if (!Number.isFinite(maxCost) || maxCost < 0) {
          fail('Invalid --max-cost value (must be a non-negative number)')
        }
        payload.max_cost_usd = maxCost
      }
      if (agentName) {
        payload.agent_name = agentName
      }
      if (agentId) {
        payload.agent_id = agentId
      }

      const result = await postJson(`${base}/propose`, payload)
      console.log(JSON.stringify(result))
      return
    }

    fail('Usage: owlery workflow <list|status|propose> ...')
  }

  if (command === 'artifact') {
    const [sub, ...titleParts] = positionals
    if (sub !== 'create') {
      fail('Usage: owlery artifact create "<title>" (--file <path> | --content "<str>" | --html "<str>") [--description "<summary>"] [--media-type <type>] [--id <slug>] [--task <id>]')
    }
    const title = titleParts.join(' ').trim()
    if (!title) {
      fail('Usage: owlery artifact create "<title>" (--file <path> | --content "<str>" | --html "<str>") [--description "<summary>"] [--media-type <type>] [--id <slug>] [--task <id>]')
    }
    const taskId =
      flags.task !== undefined
        ? String(flags.task).trim() || null
        : (process.env.OWLERY_TASK_ID || '').trim() || null
    if (!taskId) {
      fail('Missing OWLERY_TASK_ID environment variable (or pass --task <id>)')
    }

    const sourceCount =
      (flags.file !== undefined ? 1 : 0) +
      (flags.content !== undefined ? 1 : 0) +
      (flags.html !== undefined ? 1 : 0)
    if (sourceCount === 0) {
      fail('Specify one of --file <path>, --content "<str>", or --html "<str>"')
    }
    if (sourceCount > 1) {
      fail('Specify only one of --file, --content, or --html')
    }

    let mediaType = flags.mediaType ? String(flags.mediaType).trim() : ''
    let content = ''
    let isBase64 = false

    if (flags.file !== undefined) {
      const filePath = String(flags.file)
      const inferredType = inferArtifactMediaType(filePath)
      if (!mediaType) {
        mediaType = inferredType
      }
      const normalizedType = mediaType.split(';')[0].trim().toLowerCase()
      isBase64 =
        BINARY_ARTIFACT_MEDIA_TYPES.has(normalizedType) ||
        BINARY_ARTIFACT_MEDIA_TYPES.has(inferredType)
      try {
        content = isBase64
          ? fs.readFileSync(filePath).toString('base64')
          : fs.readFileSync(filePath, 'utf8')
      } catch (err) {
        fail(`Failed to read --file "${filePath}": ${err instanceof Error ? err.message : String(err)}`)
      }
    } else if (flags.html !== undefined) {
      content = String(flags.html)
      if (!mediaType) mediaType = 'text/html'
    } else {
      content = String(flags.content)
      if (!mediaType) mediaType = 'text/html'
    }

    const runId = (process.env.OWLERY_RUN_ID || '').trim() || null
    const result = await postJson(`${apiUrl}/api/tasks/${encodeURIComponent(taskId)}/artifacts`, {
      title,
      description: flags.description !== undefined ? String(flags.description) : '',
      artifact_id: flags.id !== undefined ? String(flags.id).trim() || null : null,
      media_type: mediaType,
      content,
      is_base64: isBase64,
      agent_name: agentName || null,
      run_id: runId,
    })
    console.log(JSON.stringify(result))
    return
  }

  fail('Usage: owlery <post|remember|memory|ask|workflow|artifact|proc> ...')
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err))
})
