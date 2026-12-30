import type { WorkflowStepDef } from './api';

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  final_orchestrator_review: boolean;
  max_loops: number;
  max_cost_usd: number | null;
  steps: WorkflowStepDef[];
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'feature-end-to-end',
    name: 'Feature End-to-End',
    description:
      'Research the codebase, approve the architectural design, implement the feature, and finish with an Orchestrator-gated review.',
    final_orchestrator_review: true,
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'researcher',
        instruction: 'Explore relevant code, constraints, and options. Post concise evidence-backed findings.',
        gate: 'auto',
      },
      {
        agent: 'architect',
        instruction: 'Draft the implementation spec and boundaries for user approval before coding.',
        gate: 'approval',
      },
      {
        agent: 'builder',
        instruction: 'Implement the approved spec with tests and run verification checks.',
        gate: 'auto',
      },
      {
        agent: 'reviewer',
        instruction: 'Review the diff for bugs, edge cases, and test coverage, then report to the Orchestrator.',
        gate: 'orchestrator',
      },
    ],
  },
  {
    id: 'bug-fix-pipeline',
    name: 'Bug Fix Pipeline',
    description:
      'Investigate root cause, apply a minimal targeted fix with regression tests, and review before closing.',
    final_orchestrator_review: true,
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'researcher',
        instruction: 'Reproduce and locate the root cause with exact file paths and evidence.',
        gate: 'auto',
      },
      {
        agent: 'builder',
        instruction: 'Apply a minimal fix, add or update regression tests, and verify they pass.',
        gate: 'auto',
      },
      {
        agent: 'reviewer',
        instruction: 'Verify the fix addresses the root cause without regressions and report to the Orchestrator.',
        gate: 'orchestrator',
      },
    ],
  },
  {
    id: 'pr-review',
    name: 'PR Review',
    description:
      "Review someone else's pull request (read-only) and summarize findings by severity in User Chat.",
    final_orchestrator_review: false,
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
      'Read review comments and CI failures on your own PR, approve a fix plan, then have Builder address them.',
    final_orchestrator_review: true,
    max_loops: 2,
    max_cost_usd: null,
    steps: [
      {
        agent: 'reviewer',
        instruction:
          'Fetch all PR review comments, inline threads, and CI failures. Triage them into actionable fixes vs. discussion points and present a concise fix plan for user approval.',
        gate: 'approval',
      },
      {
        agent: 'builder',
        instruction:
          'Implement the approved fixes for the PR comments on the PR branch, run tests, and push updates.',
        gate: 'auto',
      },
      {
        agent: 'reviewer',
        instruction:
          'Verify every addressed PR comment is resolved cleanly with no regressions and report to the Orchestrator.',
        gate: 'orchestrator',
      },
    ],
  },
];

export function findMissingWorkflowAgents(
  steps: ReadonlyArray<{ agent: string }>,
  agents: ReadonlyArray<{ name: string }>
): string[] {
  const existing = new Set(agents.map((a) => a.name.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const missing: string[] = [];

  for (const step of steps) {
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
