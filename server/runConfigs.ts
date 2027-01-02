import fs from 'node:fs'
import path from 'node:path'
import type { OwleryDb, Project } from './db.ts'
import type {
  ProjectRunConfigsResponse,
  ResolvedRunConfig,
  RunConfigKind,
  RunConfigSource,
} from '../shared/types/processes.ts'

export const SENSITIVE_ENV_KEY_RE = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|AUTH/i

const SERVICE_COMMAND_RE = /\b(uvicorn|gunicorn|flask|runserver|fastapi|serve|dev)\b/i
const SERVICE_SCRIPT_NAME_RE = /^(dev|start|serve|watch|preview|server)(:|$)/i
const PORT_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i
const MAX_CONFIG_NAME_LENGTH = 80
const MAX_PORT_NAMES = 8

const WORKTREE_PYTHON_CANDIDATES = [
  '.venv/bin/python',
  'venv/bin/python',
  '.venv/Scripts/python.exe',
]

export function redactEnvForDisplay(env: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    redacted[key] = SENSITIVE_ENV_KEY_RE.test(key) ? '***' : value
  }
  return redacted
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeCwdRel(raw: unknown): string {
  if (typeof raw !== 'string' || raw.includes('\0')) return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return ''
  }
  const parts = trimmed.split(/[/\\]+/)
  const normalized: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') return ''
    normalized.push(part)
  }
  return normalized.join('/')
}

function normalizeStringEnv(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !key.trim() || key.includes('\0') || key.includes('=')) continue
    if (typeof value !== 'string' || value.includes('\0')) continue
    out[key] = value
  }
  return out
}

function normalizePortNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!PORT_NAME_RE.test(trimmed)) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_PORT_NAMES) break
  }
  return out
}

function normalizeOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function normalizeReadyPattern(raw: unknown): string | null {
  const pattern = normalizeOptionalString(raw)
  if (!pattern) return null
  try {
    new RegExp(pattern)
    return pattern
  } catch {
    return null
  }
}

function inferKindFromCommand(command: string): RunConfigKind {
  return SERVICE_COMMAND_RE.test(command) ? 'service' : 'script'
}

function shellQuoteIfNeeded(value: string): string {
  if (!value) return "''"
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

function getFileMtimeIso(filePath: string): string {
  try {
    return fs.statSync(filePath).mtime.toISOString()
  } catch {
    return new Date(0).toISOString()
  }
}

function toPosixRelative(rootDir: string, targetPath: string): string | null {
  const absRoot = path.resolve(rootDir)
  const absTarget = path.resolve(targetPath)
  const rel = path.relative(absRoot, absTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

function detectWorktreePython(workspacePath: string, cwdRel: string): string {
  for (const candidate of WORKTREE_PYTHON_CANDIDATES) {
    const absPath = path.join(workspacePath, candidate)
    try {
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        return cwdRel ? shellQuoteIfNeeded(`{{WORKTREE}}/${candidate}`) : shellQuoteIfNeeded(candidate)
      }
    } catch {
      continue
    }
  }
  return 'python3'
}

function detectPackageManager(workspacePath: string): { bin: string; runPrefix: string } {
  if (fs.existsSync(path.join(workspacePath, 'pnpm-lock.yaml'))) {
    return { bin: 'pnpm', runPrefix: 'pnpm run' }
  }
  if (fs.existsSync(path.join(workspacePath, 'yarn.lock'))) {
    return { bin: 'yarn', runPrefix: 'yarn' }
  }
  return { bin: 'npm', runPrefix: 'npm run' }
}

function makeDiscoveredConfig(input: {
  projectId: string
  name: string
  kind: RunConfigKind
  command: string
  cwd_rel?: string
  env?: Record<string, string>
  env_file?: string | null
  port_names?: string[]
  url_template?: string | null
  ready_pattern?: string | null
  source: RunConfigSource
  source_path: string
  timestamp: string
}): ResolvedRunConfig {
  return {
    id: null,
    project_id: input.projectId,
    name: input.name.slice(0, MAX_CONFIG_NAME_LENGTH),
    kind: input.kind,
    command: input.command,
    cwd_rel: input.cwd_rel ?? '',
    env: input.env ?? {},
    env_file: input.env_file ?? null,
    port_names: input.port_names ?? [],
    url_template: input.url_template ?? null,
    ready_pattern: input.ready_pattern ?? null,
    created_at: input.timestamp,
    updated_at: input.timestamp,
    source: input.source,
    source_path: input.source_path,
    editable: false,
  }
}

function discoverOwleryJsonConfigs(workspacePath: string, projectId: string): ResolvedRunConfig[] {
  const relPath = '.owlery/run-configs.json'
  const filePath = path.join(workspacePath, relPath)
  let rawText: string
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return []
    rawText = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return []
  }

  const list = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.configs)
      ? parsed.configs
      : null
  if (!list) return []

  const timestamp = getFileMtimeIso(filePath)
  const results: ResolvedRunConfig[] = []

  for (const item of list) {
    if (!isPlainObject(item)) continue
    const name = normalizeOptionalString(item.name)
    const command = normalizeOptionalString(item.command)
    if (!name || !command) continue

    const kind: RunConfigKind =
      item.kind === 'service' || item.kind === 'script'
        ? item.kind
        : inferKindFromCommand(command)
    const cwd_rel = sanitizeCwdRel(item.cwd_rel ?? item.cwd)
    const env = normalizeStringEnv(item.env)
    const env_file = normalizeOptionalString(item.env_file ?? item.envFile)
    const port_names = normalizePortNames(item.port_names ?? item.ports)
    const url_template = normalizeOptionalString(item.url_template ?? item.url)
    const ready_pattern = normalizeReadyPattern(item.ready_pattern ?? item.readyPattern)

    results.push(
      makeDiscoveredConfig({
        projectId,
        name,
        kind,
        command,
        cwd_rel,
        env,
        env_file,
        port_names,
        url_template,
        ready_pattern,
        source: 'owlery_json',
        source_path: relPath,
        timestamp,
      }),
    )
  }

  return results
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
        try {
          return String.fromCodePoint(code)
        } catch {
          return match
        }
      }
    }
  })
}

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = re.exec(attrSource)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '')
}

function expandProjectDirMacro(raw: string, workspacePath: string): string {
  return raw.replace(/\$PROJECT_DIR\$/g, workspacePath)
}

function resolveXmlCwdRel(rawDir: string | undefined, workspacePath: string): string {
  if (!rawDir) return ''
  const trimmed = rawDir.trim()
  if (!trimmed) return ''
  const expanded = expandProjectDirMacro(trimmed, workspacePath)
  if (expanded.startsWith('$')) return ''
  const resolved = path.resolve(workspacePath, expanded)
  const rel = toPosixRelative(workspacePath, resolved)
  if (rel === null || rel === '.') return ''
  return sanitizeCwdRel(rel)
}

function normalizeScriptTarget(rawTarget: string, workspacePath: string, cwdRel: string): string {
  const trimmed = rawTarget.trim()
  if (!trimmed) return ''
  if (!trimmed.includes('$PROJECT_DIR$')) {
    return shellQuoteIfNeeded(trimmed)
  }
  const expanded = expandProjectDirMacro(trimmed, workspacePath)
  const effectiveCwd = cwdRel ? path.resolve(workspacePath, cwdRel) : path.resolve(workspacePath)
  const relToCwd = toPosixRelative(effectiveCwd, expanded)
  if (relToCwd !== null && relToCwd !== '') {
    return shellQuoteIfNeeded(relToCwd)
  }
  const relToRoot = toPosixRelative(workspacePath, expanded)
  if (relToRoot !== null && relToRoot !== '') {
    return shellQuoteIfNeeded(path.resolve(expanded))
  }
  return shellQuoteIfNeeded(expanded)
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function parsePyCharmConfiguration(
  attrs: Record<string, string>,
  body: string,
  workspacePath: string,
  projectId: string,
  sourcePath: string,
  timestamp: string,
): ResolvedRunConfig | null {
  if (attrs.default === 'true' || attrs.temporary === 'true') return null
  const name = normalizeOptionalString(attrs.name)
  if (!name) return null

  const type = attrs.type ?? ''
  const factoryName = attrs.factoryName ?? ''
  const combinedType = `${type} ${factoryName}`

  const options: Record<string, string> = {}
  const optRe = /<option\b([^>]*?)\/>/g
  let optMatch: RegExpExecArray | null
  while ((optMatch = optRe.exec(body)) !== null) {
    const optAttrs = parseXmlAttributes(optMatch[1])
    if (optAttrs.name !== undefined && optAttrs.value !== undefined) {
      options[optAttrs.name] = optAttrs.value
    }
  }

  const env: Record<string, string> = {}
  const envsBlockMatch = body.match(/<envs\b[^>]*>([\s\S]*?)<\/envs>/)
  if (envsBlockMatch) {
    const envRe = /<env\b([^>]*?)\/>/g
    let envMatch: RegExpExecArray | null
    while ((envMatch = envRe.exec(envsBlockMatch[1])) !== null) {
      const envAttrs = parseXmlAttributes(envMatch[1])
      if (
        envAttrs.name &&
        envAttrs.name.trim() &&
        !envAttrs.name.includes('=') &&
        !envAttrs.name.includes('\0') &&
        envAttrs.value !== undefined &&
        !envAttrs.value.includes('\0')
      ) {
        env[envAttrs.name] = envAttrs.value
      }
    }
  }

  const rawWorkingDir = options.WORKING_DIRECTORY ?? attrs['working-dir'] ?? ''
  const cwd_rel = resolveXmlCwdRel(rawWorkingDir, workspacePath)

  // 1. pytest / Python tests
  if (
    /PyTestsConfigurationType|py\.test|pytest/i.test(combinedType) ||
    type === 'tests'
  ) {
    const python = detectWorktreePython(workspacePath, cwd_rel)
    const rawTarget = options._new_target ?? options.SCRIPT_NAME ?? options.TARGET ?? ''
    const cleanTarget = stripSurroundingQuotes(rawTarget)
    const rawParams = options._new_additionalArguments ?? options.PARAMETERS ?? ''
    const params = expandProjectDirMacro(rawParams.trim(), workspacePath)
    const parts = [python, '-m', 'pytest']
    if (cleanTarget) {
      parts.push(normalizeScriptTarget(cleanTarget, workspacePath, cwd_rel))
    }
    if (params) parts.push(params)
    return makeDiscoveredConfig({
      projectId,
      name,
      kind: 'script',
      command: parts.join(' '),
      cwd_rel,
      env,
      source: 'pycharm',
      source_path: sourcePath,
      timestamp,
    })
  }

  // 2. Python / Flask / FastAPI / Uvicorn
  if (/PythonConfigurationType|Python\.FlaskServer|FastAPI|Uvicorn/i.test(combinedType)) {
    const python = detectWorktreePython(workspacePath, cwd_rel)
    const interpOpts = (options.INTERPRETER_OPTIONS ?? '').trim()
    const moduleMode = options.MODULE_MODE === 'true' || options.targetType === 'MODULE'
    const moduleName = (options.MODULE_NAME ?? (moduleMode ? options.target : '') ?? '').trim()
    const scriptName = (options.SCRIPT_NAME ?? (!moduleMode ? options.target : '') ?? '').trim()
    const rawParams = options.PARAMETERS ?? options.additionalOptions ?? ''
    const params = expandProjectDirMacro(rawParams.trim(), workspacePath)
    const isFlask = /Flask/i.test(combinedType)

    const parts: string[] = [python]
    if (interpOpts) parts.push(interpOpts)

    if (moduleMode && moduleName) {
      parts.push('-m', moduleName)
      if (params) parts.push(params)
    } else if (isFlask && !moduleName && !scriptName) {
      parts.push('-m', 'flask', 'run')
      if (params) parts.push(params)
    } else if (isFlask && scriptName && !env.FLASK_APP) {
      const target = normalizeScriptTarget(scriptName, workspacePath, cwd_rel)
      parts.push('-m', 'flask', '--app', target, 'run')
      if (params) parts.push(params)
    } else if (scriptName) {
      parts.push(normalizeScriptTarget(scriptName, workspacePath, cwd_rel))
      if (params) parts.push(params)
    } else if (moduleName) {
      parts.push('-m', moduleName)
      if (params) parts.push(params)
    } else {
      return null
    }

    const command = parts.join(' ')
    return makeDiscoveredConfig({
      projectId,
      name,
      kind: inferKindFromCommand(command),
      command,
      cwd_rel,
      env,
      source: 'pycharm',
      source_path: sourcePath,
      timestamp,
    })
  }

  // 3. Shell script / command
  if (/ShConfigurationType/i.test(type)) {
    const executeFile = options.EXECUTE_SCRIPT_FILE === 'true'
    const scriptText = (options.SCRIPT_TEXT ?? '').trim()
    const scriptPath = (options.SCRIPT_PATH ?? '').trim()
    const scriptOpts = expandProjectDirMacro((options.SCRIPT_OPTIONS ?? '').trim(), workspacePath)

    let command = ''
    if (!executeFile && scriptText) {
      command = expandProjectDirMacro(scriptText, workspacePath)
    } else if (scriptPath) {
      const target = normalizeScriptTarget(scriptPath, workspacePath, cwd_rel)
      command = scriptOpts ? `${target} ${scriptOpts}` : target
    } else if (scriptText) {
      command = expandProjectDirMacro(scriptText, workspacePath)
    }
    if (!command) return null

    const scriptWorkingDir = options.SCRIPT_WORKING_DIRECTORY ?? rawWorkingDir
    const shCwdRel = resolveXmlCwdRel(scriptWorkingDir, workspacePath)
    return makeDiscoveredConfig({
      projectId,
      name,
      kind: inferKindFromCommand(command),
      command,
      cwd_rel: shCwdRel,
      env,
      source: 'pycharm',
      source_path: sourcePath,
      timestamp,
    })
  }

  // 4. Node.js
  if (/NodeJSConfigurationType/i.test(type)) {
    const nodeParams = (attrs['node-parameters'] ?? options['node-parameters'] ?? '').trim()
    const jsFile = (
      attrs['path-to-js-file'] ??
      options['path-to-js-file'] ??
      options.SCRIPT_PATH ??
      ''
    ).trim()
    const appParams = expandProjectDirMacro(
      (attrs['application-parameters'] ?? options['application-parameters'] ?? '').trim(),
      workspacePath,
    )
    if (!jsFile) return null
    const parts = ['node']
    if (nodeParams) parts.push(nodeParams)
    parts.push(normalizeScriptTarget(jsFile, workspacePath, cwd_rel))
    if (appParams) parts.push(appParams)
    const command = parts.join(' ')
    return makeDiscoveredConfig({
      projectId,
      name,
      kind: inferKindFromCommand(command),
      command,
      cwd_rel,
      env,
      source: 'pycharm',
      source_path: sourcePath,
      timestamp,
    })
  }

  // 5. npm / pnpm / yarn
  if (type === 'js.build_tools.npm') {
    const cmdTagMatch = body.match(/<command\b([^>]*?)\/>/)
    const npmCmd = cmdTagMatch ? (parseXmlAttributes(cmdTagMatch[1]).value ?? 'run').trim() : 'run'
    const argsTagMatch = body.match(/<arguments\b([^>]*?)\/>/)
    const args = argsTagMatch
      ? expandProjectDirMacro((parseXmlAttributes(argsTagMatch[1]).value ?? '').trim(), workspacePath)
      : ''
    const scriptsBlockMatch = body.match(/<scripts\b[^>]*>([\s\S]*?)<\/scripts>/)
    let scriptName = ''
    if (scriptsBlockMatch) {
      const scriptTagMatch = scriptsBlockMatch[1].match(/<script\b([^>]*?)\/>/)
      if (scriptTagMatch) {
        scriptName = (parseXmlAttributes(scriptTagMatch[1]).value ?? '').trim()
      }
    }
    if (!scriptName && npmCmd === 'run') return null

    const pkgJsonMatch = body.match(/<package-json\b([^>]*?)\/>/)
    let npmCwdRel = cwd_rel
    if (pkgJsonMatch) {
      const pkgVal = parseXmlAttributes(pkgJsonMatch[1]).value ?? ''
      if (pkgVal) {
        const pkgDir = path.dirname(expandProjectDirMacro(pkgVal, workspacePath))
        npmCwdRel = resolveXmlCwdRel(pkgDir, workspacePath)
      }
    }

    const pmDir = npmCwdRel ? path.resolve(workspacePath, npmCwdRel) : workspacePath
    const pm = detectPackageManager(pmDir)
    const parts: string[] =
      npmCmd === 'run'
        ? [pm.runPrefix, shellQuoteIfNeeded(scriptName)]
        : [pm.bin, npmCmd, ...(scriptName ? [shellQuoteIfNeeded(scriptName)] : [])]
    if (args) parts.push(args)
    const command = parts.join(' ')
    const kind: RunConfigKind =
      scriptName && SERVICE_SCRIPT_NAME_RE.test(scriptName)
        ? 'service'
        : inferKindFromCommand(command)
    return makeDiscoveredConfig({
      projectId,
      name,
      kind,
      command,
      cwd_rel: npmCwdRel,
      env,
      source: 'pycharm',
      source_path: sourcePath,
      timestamp,
    })
  }

  return null
}

function parsePyCharmXmlFragment(
  xml: string,
  workspacePath: string,
  projectId: string,
  sourcePath: string,
  timestamp: string,
): ResolvedRunConfig[] {
  const cleaned = stripXmlComments(xml)
  const configs: ResolvedRunConfig[] = []
  const re = /<configuration\b([^>]*)>([\s\S]*?)<\/configuration>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(cleaned)) !== null) {
    const attrs = parseXmlAttributes(match[1])
    const parsed = parsePyCharmConfiguration(
      attrs,
      match[2],
      workspacePath,
      projectId,
      sourcePath,
      timestamp,
    )
    if (parsed) configs.push(parsed)
  }
  return configs
}

function listFilesBySuffix(dirPath: string, suffix: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
}

function discoverPyCharmConfigs(workspacePath: string, projectId: string): ResolvedRunConfig[] {
  const results: ResolvedRunConfig[] = []
  const seenNames = new Set<string>()

  const pushUnique = (items: ResolvedRunConfig[]) => {
    for (const item of items) {
      const key = item.name.trim().toLowerCase()
      if (seenNames.has(key)) continue
      seenNames.add(key)
      results.push(item)
    }
  }

  // 1. .run/*.run.xml
  const dotRunDir = path.join(workspacePath, '.run')
  for (const filename of listFilesBySuffix(dotRunDir, '.run.xml')) {
    const filePath = path.join(dotRunDir, filename)
    const relPath = `.run/${filename}`
    try {
      const xml = fs.readFileSync(filePath, 'utf8')
      const timestamp = getFileMtimeIso(filePath)
      pushUnique(parsePyCharmXmlFragment(xml, workspacePath, projectId, relPath, timestamp))
    } catch {
      continue
    }
  }

  // 2. .idea/runConfigurations/*.xml
  const ideaRunDir = path.join(workspacePath, '.idea', 'runConfigurations')
  for (const filename of listFilesBySuffix(ideaRunDir, '.xml')) {
    const filePath = path.join(ideaRunDir, filename)
    const relPath = `.idea/runConfigurations/${filename}`
    try {
      const xml = fs.readFileSync(filePath, 'utf8')
      const timestamp = getFileMtimeIso(filePath)
      pushUnique(parsePyCharmXmlFragment(xml, workspacePath, projectId, relPath, timestamp))
    } catch {
      continue
    }
  }

  // 3. .idea/workspace.xml (<component name="RunManager">)
  const workspaceXmlPath = path.join(workspacePath, '.idea', 'workspace.xml')
  try {
    if (fs.existsSync(workspaceXmlPath) && fs.statSync(workspaceXmlPath).isFile()) {
      const xml = stripXmlComments(fs.readFileSync(workspaceXmlPath, 'utf8'))
      const timestamp = getFileMtimeIso(workspaceXmlPath)
      const compRe = /<component\b([^>]*)>([\s\S]*?)<\/component>/g
      let compMatch: RegExpExecArray | null
      while ((compMatch = compRe.exec(xml)) !== null) {
        const compAttrs = parseXmlAttributes(compMatch[1])
        if (compAttrs.name !== 'RunManager') continue
        pushUnique(
          parsePyCharmXmlFragment(
            compMatch[2],
            workspacePath,
            projectId,
            '.idea/workspace.xml',
            timestamp,
          ),
        )
      }
    }
  } catch {
    // ignore malformed or unreadable workspace.xml
  }

  return results
}

function discoverPackageJsonScripts(workspacePath: string, projectId: string): ResolvedRunConfig[] {
  const filePath = path.join(workspacePath, 'package.json')
  let rawText: string
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return []
    rawText = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return []
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.scripts)) return []

  const pm = detectPackageManager(workspacePath)
  const timestamp = getFileMtimeIso(filePath)
  const results: ResolvedRunConfig[] = []

  for (const [scriptName, scriptCmd] of Object.entries(parsed.scripts)) {
    if (typeof scriptCmd !== 'string') continue
    const trimmedName = scriptName.trim()
    if (!trimmedName) continue
    const kind: RunConfigKind = SERVICE_SCRIPT_NAME_RE.test(trimmedName) ? 'service' : 'script'
    results.push(
      makeDiscoveredConfig({
        projectId,
        name: trimmedName,
        kind,
        command: `${pm.runPrefix} ${shellQuoteIfNeeded(trimmedName)}`,
        source: 'package_json',
        source_path: 'package.json',
        timestamp,
      }),
    )
  }

  return results
}

export function discoverRepoRunConfigs(
  workspacePath: string,
  projectId = '',
): ResolvedRunConfig[] {
  if (!workspacePath) return []
  try {
    if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
      return []
    }
  } catch {
    return []
  }

  return [
    ...discoverOwleryJsonConfigs(workspacePath, projectId),
    ...discoverPyCharmConfigs(workspacePath, projectId),
    ...discoverPackageJsonScripts(workspacePath, projectId),
  ]
}

export function resolveProjectRunConfigs(
  db: OwleryDb,
  project: Project,
  workspacePath?: string,
): ProjectRunConfigsResponse {
  const saved = db.listProjectRunConfigs(project.id)
  const effectiveWorkspace =
    workspacePath && fs.existsSync(workspacePath) ? workspacePath : project.path
  const discovered = discoverRepoRunConfigs(effectiveWorkspace, project.id)

  const seen = new Set<string>()
  const resolved: ResolvedRunConfig[] = []

  for (const cfg of saved) {
    const key = cfg.name.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    resolved.push({
      ...cfg,
      source: 'project',
      source_path: null,
      editable: true,
    })
  }

  for (const cfg of discovered) {
    const key = cfg.name.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    resolved.push(cfg)
  }

  return { saved, discovered, resolved }
}
