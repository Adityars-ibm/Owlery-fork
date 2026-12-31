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

async function requestJson(url, method = 'GET', payload) {
  let response
  let text
  const rawTimeout = Number(process.env.OWLERY_CLI_TIMEOUT_MS)
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 30_000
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

function postJson(url, payload) {
  return requestJson(url, 'POST', payload)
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
  const { positionals, flags } = parseArgs(rest)

  if (command === 'post') {
    const body = positionals.join(' ').trim()
    if (!body) {
      fail('Usage: owlery post "<message>" [--board user|agents] [--event <type>] [--thread <id>] [--task <id>]')
    }
    if (!agentName) {
      fail('Missing OWLERY_AGENT_NAME environment variable')
    }

    let channel = flags.board ? String(flags.board).trim().toLowerCase() : ''
    if (channel && channel !== 'user' && channel !== 'agents') {
      fail(`Invalid --board value "${flags.board}" (expected "user" or "agents")`)
    }
    if (!channel) {
      channel = /@[a-zA-Z0-9_-]+/.test(body) || flags.event ? 'agents' : 'user'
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
      channel,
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
        fail('Usage: owlery workflow propose (--template <id-or-name> | --name "<name>" (--steps \'<json>\' | --steps-file <path>)) [--prompt "<msg>"] [--description "<desc>"] [--save-template] [--max-loops <n>] [--max-cost <usd>] [--task <id>]')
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

  fail('Usage: owlery <post|remember|memory|ask|workflow|artifact> ...')
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err))
})
