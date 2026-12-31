export function parseMentions(body: string): string[] {
  const stripped = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const mentions: string[] = []
  const seen = new Set<string>()
  const regex = /(?:^|[\s([{"'.,;:!?])@([a-zA-Z0-9_-]+)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(stripped)) !== null) {
    const name = match[1].toLowerCase()
    if (!seen.has(name)) {
      seen.add(name)
      mentions.push(name)
    }
  }
  return mentions
}

export function parseSkillInvocations(body: string): string[] {
  const stripped = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const skills: string[] = []
  const seen = new Set<string>()
  const regex = /(?:^|[\s([{"'])\/([a-zA-Z0-9][a-zA-Z0-9_-]*)(?=$|[\s)\]}"'.,;:!?])/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(stripped)) !== null) {
    const name = match[1].toLowerCase()
    if (!seen.has(name)) {
      seen.add(name)
      skills.push(name)
    }
  }
  return skills
}

export function selectPrimaryTaskAgent<T extends { name: string; status: string }>(
  agents: T[],
  options?: { fallbackToPaused?: boolean },
): T | null {
  const active = agents.filter((a) => a.status !== 'paused')
  const matchActive =
    active.find((a) => a.name.toLowerCase() === 'engineer') ??
    active.find((a) => a.name.toLowerCase() === 'builder') ??
    active[0] ??
    null
  if (matchActive) return matchActive

  if (!options?.fallbackToPaused) return null
  return (
    agents.find((a) => a.name.toLowerCase() === 'engineer') ??
    agents.find((a) => a.name.toLowerCase() === 'builder') ??
    agents[0] ??
    null
  )
}
