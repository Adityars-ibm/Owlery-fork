import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseSkillInvocations } from '../shared/routing.ts'
import type { DiscoveredSkill, SkillScope } from '../shared/types/skills.ts'

const DESCRIPTION_MAX_CHARS = 200

interface SkillRoot {
  dir: string
  scope: SkillScope
  source: string
}

interface ParsedFrontmatter {
  fields: Record<string, string>
  body: string
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\\\/g, '\\')
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'")
    }
  }
  return trimmed
}

function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.replace(/\r\n/g, '\n')
  const match = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/)
  if (!match) {
    return { fields: {}, body: normalized }
  }

  const rawFrontmatter = match[1]
  const body = normalized.slice(match[0].length)
  const fields: Record<string, string> = {}
  const lines = rawFrontmatter.split('\n')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue

    const keyMatch = line.match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/)
    if (!keyMatch) continue

    const key = keyMatch[1].toLowerCase()
    const rawValue = keyMatch[2].trim()

    if (/^[>|][+-]?$/.test(rawValue)) {
      const isFolded = rawValue.startsWith('>')
      const blockLines: string[] = []
      let minIndent: number | null = null

      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1]
        if (nextLine.trim() === '') {
          blockLines.push('')
          i += 1
          continue
        }
        const indentMatch = nextLine.match(/^([ \t]+)/)
        if (!indentMatch) break
        const indentLen = indentMatch[1].length
        if (minIndent === null || indentLen < minIndent) {
          minIndent = indentLen
        }
        blockLines.push(nextLine)
        i += 1
      }

      const dedented = blockLines.map((l) => (l === '' ? '' : l.slice(minIndent ?? 0)))
      while (dedented.length > 0 && dedented[dedented.length - 1] === '') {
        dedented.pop()
      }

      if (isFolded) {
        const paragraphs: string[] = []
        let current: string[] = []
        for (const l of dedented) {
          if (l === '') {
            if (current.length > 0) {
              paragraphs.push(current.join(' '))
              current = []
            }
          } else {
            current.push(l.trim())
          }
        }
        if (current.length > 0) {
          paragraphs.push(current.join(' '))
        }
        fields[key] = paragraphs.join('\n').trim()
      } else {
        fields[key] = dedented.join('\n').trim()
      }
    } else {
      fields[key] = unquoteYamlScalar(rawValue)
    }
  }

  return { fields, body }
}

function extractFallbackDescription(markdownBody: string): string {
  const lines = markdownBody.split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^#{1,6}\s/.test(trimmed)) continue
    if (/^[-*_]{3,}$/.test(trimmed)) continue
    return truncateDescription(trimmed)
  }
  return ''
}

function truncateDescription(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= DESCRIPTION_MAX_CHARS) return collapsed
  return `${collapsed.slice(0, DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`
}

function getSkillRoots(workspacePath: string, homeDir: string): SkillRoot[] {
  const roots: SkillRoot[] = [
    { dir: path.join(workspacePath, '.bob', 'skills'), scope: 'project', source: '.bob/skills' },
    { dir: path.join(workspacePath, '.agents', 'skills'), scope: 'project', source: '.agents/skills' },
    { dir: path.join(workspacePath, '.claude', 'skills'), scope: 'project', source: '.claude/skills' },
    { dir: path.join(homeDir, '.bob', 'skills'), scope: 'global', source: '~/.bob/skills' },
    { dir: path.join(homeDir, '.agents', 'skills'), scope: 'global', source: '~/.agents/skills' },
    { dir: path.join(homeDir, '.claude', 'skills'), scope: 'global', source: '~/.claude/skills' },
  ]
  return roots
}

export function discoverSkills(opts: { workspacePath: string; homeDir?: string }): DiscoveredSkill[] {
  const homeDir = opts.homeDir ?? os.homedir()
  const roots = getSkillRoots(opts.workspacePath, homeDir)
  const byName = new Map<string, DiscoveredSkill>()

  for (const root of roots) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

      const skillFilePath = path.resolve(root.dir, entry.name, 'SKILL.md')
      let content: string
      try {
        const stat = fs.statSync(skillFilePath)
        if (!stat.isFile()) continue
        content = fs.readFileSync(skillFilePath, 'utf8')
      } catch {
        continue
      }

      const { fields, body } = parseFrontmatter(content)
      const rawName = (fields.name || entry.name).trim().toLowerCase()
      if (!rawName || byName.has(rawName)) continue

      const description = fields.description
        ? truncateDescription(fields.description)
        : extractFallbackDescription(body)

      byName.set(rawName, {
        name: rawName,
        description,
        path: skillFilePath,
        scope: root.scope,
        source: root.source,
      })
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
}

export function resolveInvokedSkills(
  body: string,
  opts: { workspacePath: string; homeDir?: string },
): DiscoveredSkill[] {
  const invokedNames = parseSkillInvocations(body)
  if (invokedNames.length === 0) return []

  const discovered = discoverSkills(opts)
  const byName = new Map(discovered.map((skill) => [skill.name, skill]))

  const resolved: DiscoveredSkill[] = []
  for (const name of invokedNames) {
    const match = byName.get(name)
    if (match) {
      resolved.push(match)
    }
  }
  return resolved
}
