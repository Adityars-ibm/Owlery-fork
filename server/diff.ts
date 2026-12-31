import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GIT_EXEC_OPTIONS = {
  timeout: 30_000,
  maxBuffer: 20 * 1024 * 1024,
} as const

export const DEFAULT_MAX_FILE_BYTES = 150 * 1024
export const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024
export const DEFAULT_MAX_COMMITS = 50
const BINARY_SNIFF_BYTES = 8 * 1024
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export interface TaskDiffLine {
  type: 'context' | 'add' | 'del'
  oldLine: number | null
  newLine: number | null
  content: string
}

export interface TaskDiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: TaskDiffLine[]
}

export interface TaskDiffFile {
  path: string
  oldPath: string | null
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked'
  additions: number
  deletions: number
  isBinary: boolean
  truncated: boolean
  hunks: TaskDiffHunk[]
}

export interface TaskDiffCommit {
  hash: string
  shortHash: string
  subject: string
  author: string
  relativeDate: string
}

export interface TaskDiffResponse {
  available: boolean
  reason?: string
  mode: 'branch' | 'working'
  worktreePath: string | null
  currentBranch: string | null
  baseBranch: string | null
  totalAdditions: number
  totalDeletions: number
  truncated: boolean
  files: TaskDiffFile[]
  commits: TaskDiffCommit[]
}

export interface GetTaskDiffOptions {
  mode?: 'branch' | 'working'
  defaultBranch?: string
  maxFileBytes?: number
  maxTotalBytes?: number
  maxCommits?: number
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/
const BINARY_FILES_RE = /^Binary files (.+) and (.+) differ$/

function makeUnavailableResponse(
  mode: 'branch' | 'working',
  reason: string,
): TaskDiffResponse {
  return {
    available: false,
    reason,
    mode,
    worktreePath: null,
    currentBranch: null,
    baseBranch: null,
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    files: [],
    commits: [],
  }
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw
  const inner = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[++i]
      if (next >= '0' && next <= '7' && i + 2 < inner.length) {
        const oct = inner.slice(i, i + 3)
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 2
          continue
        }
      }
      switch (next) {
        case 'a':
          bytes.push(0x07)
          break
        case 'b':
          bytes.push(0x08)
          break
        case 'f':
          bytes.push(0x0c)
          break
        case 'n':
          bytes.push(0x0a)
          break
        case 'r':
          bytes.push(0x0d)
          break
        case 't':
          bytes.push(0x09)
          break
        case 'v':
          bytes.push(0x0b)
          break
        case '\\':
          bytes.push(0x5c)
          break
        case '"':
          bytes.push(0x22)
          break
        default:
          bytes.push(...Buffer.from(next, 'utf8'))
          break
      }
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'))
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw.trim())
  if (unquoted.startsWith(prefix)) return unquoted.slice(prefix.length)
  return unquoted
}

function parseDiffGitHeader(rest: string): { oldPath: string; newPath: string } {
  const trimmed = rest.trim()
  if (trimmed.startsWith('"')) {
    let i = 1
    while (i < trimmed.length) {
      if (trimmed[i] === '\\') {
        i += 2
        continue
      }
      if (trimmed[i] === '"') {
        const oldRaw = trimmed.slice(0, i + 1)
        const newRaw = trimmed.slice(i + 1).trim()
        return {
          oldPath: stripDiffPrefix(oldRaw, 'a/'),
          newPath: stripDiffPrefix(newRaw, 'b/'),
        }
      }
      i++
    }
  }
  // Fast path: identical path on both sides ("a/<p> b/<p>")
  if (trimmed.startsWith('a/') && (trimmed.length - 1) % 2 === 0) {
    const mid = (trimmed.length - 1) / 2
    if (trimmed[mid] === ' ') {
      const left = trimmed.slice(2, mid)
      const rightPart = trimmed.slice(mid + 1)
      if (rightPart === `b/${left}`) {
        return { oldPath: left, newPath: left }
      }
    }
  }
  const sepIdx = trimmed.indexOf(' b/')
  if (sepIdx !== -1) {
    return {
      oldPath: stripDiffPrefix(trimmed.slice(0, sepIdx), 'a/'),
      newPath: stripDiffPrefix(trimmed.slice(sepIdx + 1), 'b/'),
    }
  }
  return { oldPath: trimmed, newPath: trimmed }
}

interface RawFileBuilder {
  headerOldPath: string | null
  headerNewPath: string | null
  minusPath: string | null
  plusPath: string | null
  renameFrom: string | null
  renameTo: string | null
  isNewFile: boolean
  isDeletedFile: boolean
  isRenamed: boolean
  isBinary: boolean
  additions: number
  deletions: number
  hunks: TaskDiffHunk[]
}

function finalizeRawFile(raw: RawFileBuilder): TaskDiffFile {
  let status: TaskDiffFile['status'] = 'modified'
  if (raw.isRenamed || raw.renameFrom !== null || raw.renameTo !== null) {
    status = 'renamed'
  } else if (raw.isNewFile || raw.minusPath === '/dev/null') {
    status = 'added'
  } else if (raw.isDeletedFile || raw.plusPath === '/dev/null') {
    status = 'deleted'
  }

  let filePath = ''
  let oldPath: string | null = null

  if (status === 'renamed') {
    oldPath = raw.renameFrom ?? (raw.minusPath !== '/dev/null' ? raw.minusPath : null) ?? raw.headerOldPath
    filePath = raw.renameTo ?? (raw.plusPath !== '/dev/null' ? raw.plusPath : null) ?? raw.headerNewPath ?? oldPath ?? ''
  } else if (status === 'added') {
    filePath =
      (raw.plusPath && raw.plusPath !== '/dev/null' ? raw.plusPath : null) ??
      raw.headerNewPath ??
      raw.headerOldPath ??
      ''
    oldPath = null
  } else if (status === 'deleted') {
    filePath =
      (raw.minusPath && raw.minusPath !== '/dev/null' ? raw.minusPath : null) ??
      raw.headerOldPath ??
      raw.headerNewPath ??
      ''
    oldPath = null
  } else {
    filePath =
      (raw.plusPath && raw.plusPath !== '/dev/null' ? raw.plusPath : null) ??
      raw.headerNewPath ??
      (raw.minusPath && raw.minusPath !== '/dev/null' ? raw.minusPath : null) ??
      raw.headerOldPath ??
      ''
    oldPath = null
  }

  return {
    path: filePath,
    oldPath,
    status,
    additions: raw.additions,
    deletions: raw.deletions,
    isBinary: raw.isBinary,
    truncated: false,
    hunks: raw.hunks,
  }
}

export function parseUnifiedDiff(rawDiff: string): TaskDiffFile[] {
  if (!rawDiff) return []
  const rawLines = rawDiff.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }

  const files: TaskDiffFile[] = []
  let current: RawFileBuilder | null = null
  let currentHunk: TaskDiffHunk | null = null
  let curOldLine = 0
  let curNewLine = 0
  let oldRemaining = 0
  let newRemaining = 0

  const flushFile = () => {
    if (current) {
      files.push(finalizeRawFile(current))
      current = null
      currentHunk = null
      oldRemaining = 0
      newRemaining = 0
    }
  }

  for (const rawLine of rawLines) {
    const line = stripTrailingCr(rawLine)

    if (currentHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith('+')) {
        currentHunk.lines.push({
          type: 'add',
          oldLine: null,
          newLine: curNewLine++,
          content: line.slice(1),
        })
        if (current) current.additions++
        newRemaining = Math.max(0, newRemaining - 1)
        continue
      }
      if (line.startsWith('-')) {
        currentHunk.lines.push({
          type: 'del',
          oldLine: curOldLine++,
          newLine: null,
          content: line.slice(1),
        })
        if (current) current.deletions++
        oldRemaining = Math.max(0, oldRemaining - 1)
        continue
      }
      if (line.startsWith(' ')) {
        currentHunk.lines.push({
          type: 'context',
          oldLine: curOldLine++,
          newLine: curNewLine++,
          content: line.slice(1),
        })
        oldRemaining = Math.max(0, oldRemaining - 1)
        newRemaining = Math.max(0, newRemaining - 1)
        continue
      }
      if (line === '\\ No newline at end of file') {
        continue
      }
      // Unexpected line inside hunk: close the hunk and fall through to header parsing.
      currentHunk = null
      oldRemaining = 0
      newRemaining = 0
    }

    if (line.startsWith('diff --git ')) {
      flushFile()
      const parsed = parseDiffGitHeader(line.slice('diff --git '.length))
      current = {
        headerOldPath: parsed.oldPath,
        headerNewPath: parsed.newPath,
        minusPath: null,
        plusPath: null,
        renameFrom: null,
        renameTo: null,
        isNewFile: false,
        isDeletedFile: false,
        isRenamed: false,
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      }
      continue
    }

    if (!current) {
      continue
    }

    if (line === '\\ No newline at end of file') {
      continue
    }

    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER_RE.exec(line)
      if (match) {
        const oldStart = Number.parseInt(match[1], 10)
        const oldLines = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1
        const newStart = Number.parseInt(match[3], 10)
        const newLines = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1
        currentHunk = {
          header: line,
          oldStart,
          oldLines,
          newStart,
          newLines,
          lines: [],
        }
        current.hunks.push(currentHunk)
        curOldLine = oldStart
        curNewLine = newStart
        oldRemaining = oldLines
        newRemaining = newLines
        continue
      }
    }

    if (line.startsWith('new file mode ')) {
      current.isNewFile = true
    } else if (line.startsWith('deleted file mode ')) {
      current.isDeletedFile = true
    } else if (line.startsWith('rename from ')) {
      current.isRenamed = true
      current.renameFrom = unquoteGitPath(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) {
      current.isRenamed = true
      current.renameTo = unquoteGitPath(line.slice('rename to '.length))
    } else if (line.startsWith('--- ')) {
      const rawMinus = line.slice(4).trim()
      current.minusPath = rawMinus === '/dev/null' ? '/dev/null' : stripDiffPrefix(rawMinus, 'a/')
    } else if (line.startsWith('+++ ')) {
      const rawPlus = line.slice(4).trim()
      current.plusPath = rawPlus === '/dev/null' ? '/dev/null' : stripDiffPrefix(rawPlus, 'b/')
    } else if (line === 'GIT binary patch') {
      current.isBinary = true
    } else {
      const binaryMatch = BINARY_FILES_RE.exec(line)
      if (binaryMatch) {
        current.isBinary = true
        const left = binaryMatch[1].trim()
        const right = binaryMatch[2].trim()
        if (left === '/dev/null') {
          current.minusPath = '/dev/null'
          current.plusPath = stripDiffPrefix(right, 'b/')
        } else if (right === '/dev/null') {
          current.minusPath = stripDiffPrefix(left, 'a/')
          current.plusPath = '/dev/null'
        } else {
          if (current.minusPath === null) current.minusPath = stripDiffPrefix(left, 'a/')
          if (current.plusPath === null) current.plusPath = stripDiffPrefix(right, 'b/')
        }
      }
    }
  }

  flushFile()
  return files
}

function applyPayloadCaps(
  files: TaskDiffFile[],
  maxFileBytes: number,
  maxTotalBytes: number,
): { files: TaskDiffFile[]; truncated: boolean } {
  let totalBytes = 0
  let overallTruncated = false
  const result: TaskDiffFile[] = []

  for (const file of files) {
    if (file.isBinary || file.hunks.length === 0) {
      if (file.truncated) overallTruncated = true
      result.push(file)
      continue
    }

    if (totalBytes >= maxTotalBytes) {
      overallTruncated = true
      result.push({
        ...file,
        truncated: true,
        hunks: [],
      })
      continue
    }

    let fileBytes = 0
    let fileTruncated = file.truncated
    const keptHunks: TaskDiffHunk[] = []

    outer: for (const hunk of file.hunks) {
      const keptLines: TaskDiffLine[] = []
      for (const line of hunk.lines) {
        const lineBytes = Buffer.byteLength(line.content, 'utf8') + 1
        if (fileBytes + lineBytes > maxFileBytes || totalBytes + lineBytes > maxTotalBytes) {
          fileTruncated = true
          overallTruncated = true
          if (keptLines.length > 0) {
            keptHunks.push({ ...hunk, lines: keptLines })
          }
          break outer
        }
        fileBytes += lineBytes
        totalBytes += lineBytes
        keptLines.push(line)
      }
      keptHunks.push({ ...hunk, lines: keptLines })
    }

    if (fileTruncated) {
      overallTruncated = true
    }

    result.push({
      ...file,
      truncated: fileTruncated,
      hunks: keptHunks,
    })
  }

  return { files: result, truncated: overallTruncated }
}

async function execGit(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    encoding: 'utf8',
    ...GIT_EXEC_OPTIONS,
  })
  return String(stdout ?? '')
}

async function isGitRepoAsync(worktreePath: string): Promise<boolean> {
  try {
    await execGit(['-C', worktreePath, 'rev-parse', '--is-inside-work-tree'])
    return true
  } catch {
    return false
  }
}

async function hasHeadCommitAsync(worktreePath: string): Promise<boolean> {
  try {
    await execGit(['-C', worktreePath, 'rev-parse', '--verify', 'HEAD'])
    return true
  } catch {
    return false
  }
}

async function getCurrentBranchAsync(worktreePath: string): Promise<string | null> {
  try {
    const raw = (await execGit(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (!raw || raw === 'HEAD') return null
    return raw
  } catch {
    return null
  }
}

async function getOriginDefaultBranchRefAsync(worktreePath: string): Promise<string | null> {
  try {
    const raw = (
      await execGit(['-C', worktreePath, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
    ).trim()
    if (!raw) return null
    const prefix = 'refs/remotes/'
    return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
  } catch {
    return null
  }
}

async function resolveBaseAndMergeBaseAsync(
  worktreePath: string,
  defaultBranch?: string,
): Promise<{ baseBranch: string | null; mergeBase: string | null }> {
  const candidates: string[] = []
  const seen = new Set<string>()
  const addCandidate = (ref: string | null | undefined) => {
    const trimmed = ref?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  if (defaultBranch?.trim()) {
    const db = defaultBranch.trim()
    if (db.startsWith('origin/')) {
      addCandidate(db)
      addCandidate(db.slice('origin/'.length))
    } else {
      addCandidate(`origin/${db}`)
      addCandidate(db)
    }
  }

  const originHeadRef = await getOriginDefaultBranchRefAsync(worktreePath)
  if (originHeadRef) {
    addCandidate(originHeadRef)
    if (originHeadRef.startsWith('origin/')) {
      addCandidate(originHeadRef.slice('origin/'.length))
    }
  }

  addCandidate('origin/main')
  addCandidate('main')
  addCandidate('origin/master')
  addCandidate('master')

  for (const candidate of candidates) {
    try {
      await execGit(['-C', worktreePath, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
    } catch {
      continue
    }
    try {
      const mergeBase = (
        await execGit(['-C', worktreePath, 'merge-base', 'HEAD', candidate])
      ).trim()
      if (mergeBase) {
        return { baseBranch: candidate, mergeBase }
      }
    } catch {
      continue
    }
  }

  return { baseBranch: null, mergeBase: null }
}

async function getCommitsSinceAsync(
  worktreePath: string,
  mergeBase: string,
  maxCommits: number,
): Promise<TaskDiffCommit[]> {
  try {
    const raw = await execGit([
      '-C',
      worktreePath,
      'log',
      '-n',
      String(maxCommits),
      '--format=%H%x00%h%x00%s%x00%an%x00%cr%x1e',
      `${mergeBase}..HEAD`,
    ])
    if (!raw.trim()) return []
    const commits: TaskDiffCommit[] = []
    for (const record of raw.split('\x1e')) {
      const trimmed = record.replace(/^\r?\n/, '').trimEnd()
      if (!trimmed) continue
      const parts = trimmed.split('\x00')
      if (parts.length < 5) continue
      const [hash, shortHash, subject, author, relativeDate] = parts
      commits.push({
        hash: hash.trim(),
        shortHash: shortHash.trim(),
        subject,
        author,
        relativeDate,
      })
    }
    return commits
  } catch {
    return []
  }
}

async function readUntrackedFileEntry(
  worktreePath: string,
  relPath: string,
  maxFileBytes: number,
): Promise<TaskDiffFile | null> {
  const fullPath = path.join(worktreePath, relPath)
  let stat: fs.Stats
  try {
    stat = await fs.promises.lstat(fullPath)
  } catch {
    return null
  }
  if (!stat.isFile()) {
    return null
  }

  let fh: fs.promises.FileHandle | null = null
  try {
    fh = await fs.promises.open(fullPath, 'r')
    const sniffLen = Math.min(stat.size, BINARY_SNIFF_BYTES)
    if (sniffLen > 0) {
      const sniffBuf = Buffer.allocUnsafe(sniffLen)
      const { bytesRead } = await fh.read(sniffBuf, 0, sniffLen, 0)
      if (sniffBuf.subarray(0, bytesRead).includes(0)) {
        return {
          path: relPath,
          oldPath: null,
          status: 'untracked',
          additions: 0,
          deletions: 0,
          isBinary: true,
          truncated: false,
          hunks: [],
        }
      }
    }

    const fileTruncated = stat.size > maxFileBytes
    const readLen = Math.min(stat.size, maxFileBytes)
    let text = ''
    if (readLen > 0) {
      const readBuf = Buffer.allocUnsafe(readLen)
      const { bytesRead } = await fh.read(readBuf, 0, readLen, 0)
      text = readBuf.subarray(0, bytesRead).toString('utf8')
    }

    if (text.length === 0) {
      return {
        path: relPath,
        oldPath: null,
        status: 'untracked',
        additions: 0,
        deletions: 0,
        isBinary: false,
        truncated: fileTruncated,
        hunks: [],
      }
    }

    let normalized = text
    if (!fileTruncated && normalized.endsWith('\n')) {
      normalized = normalized.slice(0, -1)
    }
    const rawLines = normalized.split('\n').map(stripTrailingCr)
    if (fileTruncated && rawLines.length > 1) {
      // Avoid returning a partial trailing line sliced mid-byte/mid-line.
      rawLines.pop()
    }

    const lines: TaskDiffLine[] = rawLines.map((content, idx) => ({
      type: 'add',
      oldLine: null,
      newLine: idx + 1,
      content,
    }))

    return {
      path: relPath,
      oldPath: null,
      status: 'untracked',
      additions: lines.length,
      deletions: 0,
      isBinary: false,
      truncated: fileTruncated,
      hunks:
        lines.length > 0
          ? [
              {
                header: `@@ -0,0 +1,${lines.length} @@`,
                oldStart: 0,
                oldLines: 0,
                newStart: 1,
                newLines: lines.length,
                lines,
              },
            ]
          : [],
    }
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

async function listUntrackedFilesAsync(worktreePath: string): Promise<string[]> {
  try {
    const raw = await execGit([
      '-c',
      'core.quotepath=false',
      '-C',
      worktreePath,
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ])
    return raw.split('\0').filter((entry) => entry.length > 0)
  } catch {
    return []
  }
}

async function getNameStatusFallbackFiles(
  worktreePath: string,
  targetRev: string,
): Promise<TaskDiffFile[]> {
  try {
    const raw = await execGit([
      '-c',
      'core.quotepath=false',
      '-C',
      worktreePath,
      'diff',
      '--name-status',
      '-M',
      '-z',
      targetRev,
    ])
    const tokens = raw.split('\0').filter((t) => t.length > 0)
    const files: TaskDiffFile[] = []
    for (let i = 0; i < tokens.length; i++) {
      const code = tokens[i]
      if (code.startsWith('R') || code.startsWith('C')) {
        const oldPath = tokens[++i] ?? ''
        const newPath = tokens[++i] ?? ''
        files.push({
          path: newPath,
          oldPath: code.startsWith('R') ? oldPath : null,
          status: code.startsWith('R') ? 'renamed' : 'added',
          additions: 0,
          deletions: 0,
          isBinary: false,
          truncated: true,
          hunks: [],
        })
      } else {
        const filePath = tokens[++i] ?? ''
        const status: TaskDiffFile['status'] =
          code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'
        files.push({
          path: filePath,
          oldPath: null,
          status,
          additions: 0,
          deletions: 0,
          isBinary: false,
          truncated: true,
          hunks: [],
        })
      }
    }
    return files
  } catch {
    return []
  }
}

export async function getTaskDiffAsync(
  worktreePath: string | null | undefined,
  opts: GetTaskDiffOptions = {},
): Promise<TaskDiffResponse> {
  const mode: 'branch' | 'working' = opts.mode === 'working' ? 'working' : 'branch'
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxCommits = opts.maxCommits ?? DEFAULT_MAX_COMMITS

  if (!worktreePath) {
    return makeUnavailableResponse(mode, 'No worktree created for this task yet.')
  }

  try {
    await fs.promises.access(worktreePath)
  } catch {
    return makeUnavailableResponse(mode, 'No worktree created for this task yet.')
  }

  if (!(await isGitRepoAsync(worktreePath))) {
    return makeUnavailableResponse(mode, 'Worktree is not a valid git repository.')
  }

  const [currentBranch, hasHead] = await Promise.all([
    getCurrentBranchAsync(worktreePath),
    hasHeadCommitAsync(worktreePath),
  ])

  let baseBranch: string | null = null
  let mergeBase: string | null = null
  let targetRev: string | null = null

  if (hasHead) {
    if (mode === 'branch') {
      const resolved = await resolveBaseAndMergeBaseAsync(worktreePath, opts.defaultBranch)
      if (resolved.mergeBase && resolved.baseBranch) {
        baseBranch = resolved.baseBranch
        mergeBase = resolved.mergeBase
        targetRev = resolved.mergeBase
      } else {
        // Gracefully fall back to working diff vs HEAD when no base branch/merge-base exists.
        targetRev = 'HEAD'
      }
    } else {
      targetRev = 'HEAD'
    }
  } else {
    targetRev = EMPTY_TREE_SHA1
  }

  let parsedFiles: TaskDiffFile[] = []
  let diffOverflowed = false

  if (targetRev) {
    try {
      const rawDiff = await execGit([
        '-c',
        'core.quotepath=false',
        '-C',
        worktreePath,
        'diff',
        '--no-color',
        '--no-ext-diff',
        '-M',
        '--unified=3',
        targetRev,
      ])
      parsedFiles = parseUnifiedDiff(rawDiff)
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : null
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        diffOverflowed = true
        parsedFiles = await getNameStatusFallbackFiles(worktreePath, targetRev)
      } else {
        parsedFiles = []
      }
    }
  }

  const seenPaths = new Set<string>(parsedFiles.map((f) => f.path))
  const untrackedPaths = await listUntrackedFilesAsync(worktreePath)
  const untrackedFiles: TaskDiffFile[] = []
  for (const relPath of untrackedPaths) {
    if (seenPaths.has(relPath)) continue
    seenPaths.add(relPath)
    const entry = await readUntrackedFileEntry(worktreePath, relPath, maxFileBytes)
    if (entry) {
      untrackedFiles.push(entry)
    }
  }

  const allFiles = [...parsedFiles, ...untrackedFiles]
  let totalAdditions = 0
  let totalDeletions = 0
  for (const file of allFiles) {
    totalAdditions += file.additions
    totalDeletions += file.deletions
  }

  const capped = applyPayloadCaps(allFiles, maxFileBytes, maxTotalBytes)
  const commits =
    mode === 'branch' && mergeBase && hasHead
      ? await getCommitsSinceAsync(worktreePath, mergeBase, maxCommits)
      : []

  return {
    available: true,
    mode,
    worktreePath,
    currentBranch,
    baseBranch,
    totalAdditions,
    totalDeletions,
    truncated: diffOverflowed || capped.truncated,
    files: capped.files,
    commits,
  }
}
