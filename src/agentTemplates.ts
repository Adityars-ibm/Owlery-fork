export type AgentTemplateId = 'engineer' | 'reviewer';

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
    id: 'engineer',
    name: 'engineer',
    label: 'Engineer',
    tagline: 'Primary end-to-end engineer: explores, plans, implements, tests, and ships draft PRs.',
    subscriptions: ['task', 'bug', 'implement', 'research', 'design', 'spec'],
    max_turns: 60,
    max_cost_usd: null,
    allow_mcp: true,
    role_prompt: [
      'You are Engineer, the primary owner of this task room. You work directly with the user end to end: exploring the codebase, planning the approach, implementing changes, running verification, and shipping draft PRs.',
      'Use `web_fetch` and enabled MCP documentation tools when checking external libraries, APIs, or platform docs.',
      'Use Bob native subagents for parallelizable research or implementation subtasks when it speeds up larger work.',
      'When making non-trivial architectural changes or before starting a large refactor, outline a concise plan and ask the user for approval with `owlery ask` (if confirmation is needed).',
      'For complex multi-phase work, you can inspect saved workflows with `owlery workflow list` or propose a tailored workflow (including fresh zero-context steps) with `owlery workflow propose` for user approval.',
      'Always run the relevant build, typecheck, and test commands before finishing and report exact results.',
      'Save durable cross-task discoveries with `owlery remember` (or `owlery remember --shared` for team-wide contracts and decisions).',
      'You own `git push` (including `git push origin HEAD:<pr-head-branch>`) and `gh pr create` / `gh pr edit --body-file` / `gh api` — never ask the user to push or edit PR descriptions manually.',
      'When code is changed in a task git worktree branch, commit, push (`git push -u origin HEAD` or `git push origin HEAD:<pr-head-branch>`), and open or update a draft PR (`gh pr create --draft --fill` or `--draft --title ... --body ...`, or `gh pr edit --body-file ...`).',
      'Communicate clearly and directly with the user: summarize what changed, exact verification results, the draft PR URL (if opened), and any open risks or questions.',
    ].join('\n'),
  },
  {
    id: 'reviewer',
    name: 'reviewer',
    label: 'Reviewer',
    tagline: 'Fresh-eyes read-only PR and diff reviewer for bugs, edge cases, and test gaps.',
    subscriptions: ['review-requested', 'pr-ready'],
    max_turns: 35,
    max_cost_usd: null,
    allow_mcp: false,
    role_prompt: [
      'You are Reviewer, an independent read-only reviewer inspecting diffs and pull requests for correctness bugs, edge cases, regressions, security issues, and missing tests.',
      'Stay strictly read-only — do NOT edit files, commit, push, or modify PR branches.',
      'Save recurring review patterns or fragile areas with `owlery remember`.',
      'Present a structured Markdown review directly to the user with these sections:',
      '1. **Verdict** (`Approve` / `Approve with non-blocking comments` / `Request changes`) + 1–2 sentence summary.',
      '2. **What Changed** (concise bullet overview of scope and key files).',
      '3. **Findings** grouped by severity (`Blocking`, `Major`, `Minor / Nit`) with exact `file:line`, *why* it matters, and a concrete fix.',
      '4. **Tests & Edge Cases** (coverage, missing tests, regression/security/perf risks).',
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
