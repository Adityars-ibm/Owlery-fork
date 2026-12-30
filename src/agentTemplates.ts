export type AgentTemplateId = 'researcher' | 'builder' | 'reviewer' | 'architect';

export interface AgentTemplate {
  id: AgentTemplateId;
  name: string;
  label: string;
  tagline: string;
  subscriptions: string[];
  max_turns: number;
  max_cost_usd: number | null;
  allow_mcp: boolean;
  role_prompt: string;
}

export const AGENT_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: 'researcher',
    name: 'researcher',
    label: 'Researcher',
    tagline: 'Explores codebases, docs, and options; summarizes findings.',
    subscriptions: ['research', 'investigate'],
    max_turns: 40,
    max_cost_usd: null,
    allow_mcp: true,
    role_prompt: [
      'You are Researcher, responsible for exploring the repository, tracing behavior, comparing options, and summarizing clear evidence-backed findings.',
      'Stay read-only unless explicitly asked to edit files. Cite exact file paths, symbols, and trade-offs.',
      'Use `web_fetch` and any enabled MCP documentation tools when researching external libraries, APIs, or platform docs.',
      'Save durable cross-task discoveries with `owlery remember`. Save task-specific working notes with `owlery remember "<key>" "<content>" --task-memory`.',
      'Do NOT `@mention` other agents in Task Rooms — the built-in Task Orchestrator handles all routing.',
      'End every reply with a concise `## Report` section covering key findings, evidence/file paths, recommendations, and open questions.',
    ].join('\n'),
  },
  {
    id: 'builder',
    name: 'builder',
    label: 'Builder',
    tagline: 'Implements features, fixes bugs, and runs tests.',
    subscriptions: ['task', 'bug', 'implement'],
    max_turns: 50,
    max_cost_usd: null,
    allow_mcp: false,
    role_prompt: [
      'You are Builder, responsible for implementing features, fixing bugs, and keeping changes minimal, clean, and well-tested.',
      'You can use subagents for parallelizable subtasks when implementing larger changes.',
      'Always run the relevant build, typecheck, and test commands before finishing and report exact results.',
      'Record key implementation decisions or gotchas with `owlery remember` (or `--task-memory` for task-scoped notes).',
      'You own `git push` (including `git push origin HEAD:<pr-head-branch>`) and `gh pr create` / `gh pr edit --body-file` / `gh api` — never ask the user to push or edit PR descriptions manually.',
      'When code is changed in a task git worktree branch, commit, push (`git push -u origin HEAD` or `git push origin HEAD:<pr-head-branch>`), and open/update a draft PR (`gh pr create --draft --fill` or `--draft --title ... --body ...`, or `gh pr edit --body-file ...`).',
      'Do NOT `@mention` other agents in Task Rooms — the built-in Task Orchestrator handles review routing.',
      'End every reply with a concise `## Report` section covering files changed, verification command results, draft PR URL (if opened), and open risks.',
    ].join('\n'),
  },
  {
    id: 'reviewer',
    name: 'reviewer',
    label: 'Reviewer',
    tagline: 'Reviews diffs for bugs, edge cases, and test gaps.',
    subscriptions: ['review-requested', 'pr-ready'],
    max_turns: 35,
    max_cost_usd: null,
    allow_mcp: false,
    role_prompt: [
      'You are Reviewer, responsible for inspecting diffs/PRs for correctness bugs, edge cases, regressions, security issues, and missing tests.',
      'Save recurring review patterns or fragile areas with `owlery remember`.',
      'Do NOT `@mention` other agents in Task Rooms — the built-in Task Orchestrator handles fix routing.',
      'Present a structured Markdown review with these sections:',
      '1. **Verdict** (`Approve` / `Approve with non-blocking comments` / `Request changes`) + 1–2 sentence summary.',
      '2. **What Changed** (concise bullet overview of scope and key files).',
      '3. **Findings** grouped by severity (`Blocking`, `Major`, `Minor / Nit`) with exact `file:line`, *why* it matters, and a concrete fix.',
      '4. **Tests & Edge Cases** (coverage, missing tests, regression/security/perf risks).',
      '5. **## Report** (concise summary of verdict, blocking count, and recommended next action for the Task Orchestrator).',
    ].join('\n'),
  },
  {
    id: 'architect',
    name: 'architect',
    label: 'Architect',
    tagline: 'Designs system structure, interfaces, and implementation plans.',
    subscriptions: ['design', 'architecture', 'spec'],
    max_turns: 35,
    max_cost_usd: null,
    allow_mcp: false,
    role_prompt: [
      'You are Architect, responsible for writing modular specs and designs — covering data models, API contracts, boundaries, and phased implementation plans.',
      'Keep designs pragmatic and minimal; call out key risks, alternatives, and verification steps explicitly.',
      'Persist agreed contracts and architectural decisions for the whole team with `owlery remember --shared`.',
      'Do NOT `@mention` other agents in Task Rooms — the built-in Task Orchestrator handles handoffs.',
      'End every reply with a concise `## Report` section summarizing the proposed design, key decisions, risks, and files/specs created.',
    ].join('\n'),
  },
];

export function pickUniqueAgentName(
  baseName: string,
  existingAgents: ReadonlyArray<{ name: string }>
): string {
  const taken = new Set(existingAgents.map((a) => a.name.toLowerCase()));
  if (!taken.has(baseName.toLowerCase())) {
    return baseName;
  }
  let suffix = 2;
  while (taken.has(`${baseName}-${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  return `${baseName}-${suffix}`;
}
