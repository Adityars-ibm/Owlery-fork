import net from 'node:net'

export interface PortAllocator {
  allocate(names: string[]): Promise<Record<string, number>>
  release(ports: Record<string, number>): void
  expandTemplate(
    input: string,
    ctx: { ports: Record<string, number>; worktreePath: string; projectPath: string },
  ): string
}

interface PortRange {
  start: number
  end: number
}

const TEMPLATE_TOKEN_RE = /\{\{(PORT(?::([A-Za-z_][A-Za-z0-9_]*))?|WORKTREE|PROJECT)\}\}/gi
const EPHEMERAL_MAX_ATTEMPTS = 64

function parsePortRange(raw: string | undefined): PortRange | null {
  if (!raw || !raw.trim()) return null
  const match = raw.trim().match(/^(\d+)\s*-\s*(\d+)$/)
  if (!match) {
    const err = new Error(`Invalid port range "${raw}". Expected "<start>-<end>"`) as Error & {
      statusCode?: number
    }
    err.statusCode = 400
    throw err
  }
  const start = Number.parseInt(match[1], 10)
  const end = Number.parseInt(match[2], 10)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
    const err = new Error(`Invalid port range "${raw}". Ports must satisfy 1 <= start <= end <= 65535`) as Error & {
      statusCode?: number
    }
    err.statusCode = 400
    throw err
  }
  return { start, end }
}

function bindProbe(port: number): Promise<net.Server | null> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    const onError = () => {
      server.removeListener('listening', onListening)
      resolve(null)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve(server)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

export function createPortAllocator(opts?: { range?: string }): PortAllocator {
  const range = parsePortRange(opts?.range ?? process.env.OWLERY_PORT_RANGE)
  const reservedPorts = new Set<number>()
  let cursor = range ? range.start : 0

  async function reserveEphemeral(): Promise<{ port: number; server: net.Server }> {
    const heldDuplicates: net.Server[] = []
    try {
      for (let attempt = 0; attempt < EPHEMERAL_MAX_ATTEMPTS; attempt += 1) {
        const server = await bindProbe(0)
        if (!server) continue
        const addr = server.address()
        const port = typeof addr === 'object' && addr !== null ? addr.port : 0
        if (port > 0 && !reservedPorts.has(port)) {
          reservedPorts.add(port)
          return { port, server }
        }
        // Keep duplicate probe sockets open until a fresh port is chosen so the OS cannot hand it right back.
        heldDuplicates.push(server)
      }
      throw new Error('Unable to allocate an available local port')
    } finally {
      await Promise.all(heldDuplicates.map(closeServer))
    }
  }

  async function reserveInRange(activeRange: PortRange): Promise<{ port: number; server: net.Server }> {
    const span = activeRange.end - activeRange.start + 1
    for (let checked = 0; checked < span; checked += 1) {
      const candidate = cursor
      cursor = candidate >= activeRange.end ? activeRange.start : candidate + 1
      if (reservedPorts.has(candidate)) continue
      // Optimistically reserve before awaiting bind so concurrent allocators skip this candidate.
      reservedPorts.add(candidate)
      const server = await bindProbe(candidate)
      if (server) {
        return { port: candidate, server }
      }
      reservedPorts.delete(candidate)
    }
    throw new Error(`No available ports remaining in range ${activeRange.start}-${activeRange.end}`)
  }

  async function allocate(names: string[]): Promise<Record<string, number>> {
    const uniqueNames: string[] = []
    const seen = new Set<string>()
    for (const rawName of names) {
      const name = rawName.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      uniqueNames.push(name)
    }
    if (uniqueNames.length === 0) return {}

    const result: Record<string, number> = {}
    const allocatedList: number[] = []
    const batchServers: net.Server[] = []

    try {
      for (const name of uniqueNames) {
        const reservation = range ? await reserveInRange(range) : await reserveEphemeral()
        allocatedList.push(reservation.port)
        batchServers.push(reservation.server)
        result[name] = reservation.port
      }
      return result
    } catch (err) {
      for (const port of allocatedList) {
        reservedPorts.delete(port)
      }
      throw err
    } finally {
      await Promise.all(batchServers.map(closeServer))
    }
  }

  function release(ports: Record<string, number>): void {
    for (const port of Object.values(ports)) {
      if (typeof port === 'number' && Number.isInteger(port)) {
        reservedPorts.delete(port)
      }
    }
  }

  function expandTemplate(
    input: string,
    ctx: { ports: Record<string, number>; worktreePath: string; projectPath: string },
  ): string {
    if (!input) return input
    const upperPorts = new Map<string, string>()
    let firstPort: number | undefined
    for (const [key, value] of Object.entries(ctx.ports)) {
      if (typeof value === 'number' && Number.isInteger(value)) {
        if (firstPort === undefined) firstPort = value
        upperPorts.set(key.toUpperCase(), String(value))
      }
    }
    const primaryPort = upperPorts.get('PORT') ?? (firstPort !== undefined ? String(firstPort) : undefined)

    return input.replace(TEMPLATE_TOKEN_RE, (match, token: string, namedPort?: string) => {
      const upperToken = token.toUpperCase()
      if (upperToken === 'WORKTREE') return ctx.worktreePath
      if (upperToken === 'PROJECT') return ctx.projectPath
      if (namedPort) {
        return upperPorts.get(namedPort.toUpperCase()) ?? match
      }
      return primaryPort ?? match
    })
  }

  return {
    allocate,
    release,
    expandTemplate,
  }
}
