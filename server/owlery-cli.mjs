#!/usr/bin/env node
import fs from 'node:fs'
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
      arg === '--brief-file'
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
              : arg.slice(2)
      flags[key] = next
      i += 1
    } else if (arg === '--shared') {
      flags.shared = true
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
    } else {
      positionals.push(arg)
    }
  }
  return { positionals, flags }
}

async function requestJson(url, method = 'GET', payload) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    })
  } catch (err) {
    fail(`Request failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  const text = await response.text()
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

function postJson(url, payload) {
  return requestJson(url, 'POST', payload)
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

    const result = await postJson(`${apiUrl}/api/projects/${encodeURIComponent(projectId)}/messages`, {
      author_type: 'agent',
      author_name: agentName,
      body,
      channel,
      task_id: taskId,
      event_type: flags.event || null,
      thread_id: flags.thread || null,
      hop_count: hopCount,
    })
    console.log(JSON.stringify(result))
    return
  }

  if (command === 'remember') {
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
    const [sub, ...subArgs] = positionals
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
    if (sub === 'advance') {
      const note = subArgs.join(' ').trim()
      const result = await postJson(`${base}/advance`, note ? { note } : {})
      console.log(JSON.stringify(result))
      return
    }
    if (sub === 'send-back') {
      const [rawTarget, ...feedbackParts] = subArgs
      const feedback = feedbackParts.join(' ').trim()
      if (!rawTarget || !feedback) {
        fail('Usage: owlery workflow send-back <stepIndexOrAgentName> "<feedback>" [--task <id>]')
      }
      const target = /^\d+$/.test(rawTarget) ? Number(rawTarget) : rawTarget
      const result = await postJson(`${base}/send-back`, { target, feedback })
      console.log(JSON.stringify(result))
      return
    }
    if (sub === 'complete') {
      const summary = subArgs.join(' ').trim()
      const result = await postJson(`${base}/complete`, summary ? { summary } : {})
      console.log(JSON.stringify(result))
      return
    }
    if (sub === 'pause') {
      const reason = subArgs.join(' ').trim()
      const result = await postJson(`${base}/pause`, reason ? { reason } : {})
      console.log(JSON.stringify(result))
      return
    }

    fail('Usage: owlery workflow <status|advance|send-back|complete|pause> ... [--task <id>]')
  }

  fail('Usage: owlery <post|remember|ask|workflow> ...')
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err))
})
