import type { WorkflowStepDef } from '../../api';

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  max_loops: number;
  max_cost_usd: number | null;
  steps: WorkflowStepDef[];
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'feature-end-to-end',
    name: 'Feature End-to-End',
    description:
      'Research and plan the change for approval, implement with tests and a draft PR, then get an independent review.',
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'engineer',
        instruction:
          'Explore the relevant code and constraints, then present a concise implementation plan for user approval before coding.',
        gate: 'approval',
      },
      {
        agent: 'engineer',
        instruction:
          'Implement the approved plan with tests, run verification checks, and open/update a draft PR.',
        gate: 'auto',
      },
      {
        agent: 'reviewer',
        instruction:
          'Perform an independent read-only review of the diff for bugs, edge cases, and test coverage, and share your verdict for user approval.',
        gate: 'approval',
      },
    ],
  },
  {
    id: 'bug-fix-pipeline',
    name: 'Bug Fix Pipeline',
    description:
      'Find the root cause, apply a minimal fix with regression tests, and run an independent review.',
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'engineer',
        instruction:
          'Reproduce and locate the root cause, apply a minimal targeted fix with regression tests, and verify they pass.',
        gate: 'auto',
      },
      {
        agent: 'reviewer',
        instruction:
          'Verify the fix addresses the root cause without regressions or missing edge cases.',
        gate: 'auto',
      },
    ],
  },
  {
    id: 'pr-review',
    name: 'PR Review',
    description:
      "Review someone else's pull request (read-only) and summarize findings by severity in Chat.",
    max_loops: 1,
    max_cost_usd: null,
    steps: [
      {
        agent: 'reviewer',
        instruction:
          'Review the PR diff, commits, and tests for bugs, edge cases, security issues, and test gaps. End with a clear Verdict and severity-ordered findings.',
        gate: 'auto',
      },
    ],
  },
  {
    id: 'address-pr-comments',
    name: 'Address PR Comments',
    description:
      'Triage PR review comments and CI failures into a fix plan for approval, then apply and push the approved fixes.',
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'engineer',
        instruction:
          'Fetch all PR review comments, inline threads, and CI failures. Triage them into actionable fixes vs. discussion points and present a concise fix plan for user approval.',
        gate: 'approval',
      },
      {
        agent: 'engineer',
        instruction:
          'Apply the approved fixes on the PR branch, run relevant tests, and push updates.',
        gate: 'auto',
      },
    ],
  },
  {
    id: 'verified-implementation',
    name: 'Verified Implementation',
    description:
      'Implement the change with tests, run deterministic verification checks (auto-looping back on failure), then get an independent review.',
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        type: 'agent',
        agent: 'engineer',
        instruction: 'Implement the requested change with focused tests.',
        gate: 'auto',
      },
      {
        type: 'command',
        agent: 'verify',
        command: 'npm test && npm run build',
        instruction: 'Run tests and production build.',
        on_fail: 'send_back',
        save_artifact: true,
        gate: 'auto',
      },
      {
        type: 'agent',
        agent: 'reviewer',
        instruction:
          'Perform an independent read-only review of the diff, tests, and verification output for user approval.',
        gate: 'approval',
      },
    ],
  },
];

export function findMissingWorkflowAgents(
  steps: ReadonlyArray<{ type?: string; agent: string; ephemeral?: boolean }>,
  agents: ReadonlyArray<{ name: string }>
): string[] {
  const existing = new Set(agents.map((a) => a.name.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const missing: string[] = [];

  for (const step of steps) {
    if (step.type === 'command') continue;
    if (step.ephemeral) continue;
    const trimmed = step.agent.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!existing.has(key)) {
      missing.push(trimmed);
    }
  }

  return missing;
}
