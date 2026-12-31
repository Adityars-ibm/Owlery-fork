export type SkillScope = 'project' | 'global'

export interface DiscoveredSkill {
  name: string        // normalized lowercase slug, e.g. "pr-review"
  description: string // from SKILL.md frontmatter or first non-heading line
  path: string        // absolute path to SKILL.md
  scope: SkillScope   // 'project' | 'global'
  source: string      // e.g. '.bob/skills', '.agents/skills', '.claude/skills', '~/.bob/skills', etc.
}
