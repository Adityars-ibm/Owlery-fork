import type { WorkflowStepDef } from './api';

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  lead_agent: string | null;
  max_loops: number;
  max_cost_usd: number | null;
  steps: WorkflowStepDef[];
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'feature-end-to-end',
    name: 'Feature End-to-End',
    description:
      'Research the codebase, approve the architectural design, implement the feature, and finish with a Lead-gated review.',
    lead_agent: 'lead',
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
        instruction: 'Review the diff for bugs, edge cases, and test coverage, then report to Lead.',
        gate: 'lead',
      },
    ],
  },
  {
    id: 'bug-fix-pipeline',
    name: 'Bug Fix Pipeline',
    description:
      'Investigate root cause, apply a minimal targeted fix with regression tests, and review before closing.',
    lead_agent: 'lead',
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
        instruction: 'Verify the fix addresses the root cause without regressions and report to Lead.',
        gate: 'lead',
      },
    ],
  },
  {
    id: 'pr-review-and-fix',
    name: 'PR Review & Fix',
    description:
      'Review an existing PR or branch, pause for your approval on findings, then address requested fixes.',
    lead_agent: null,
    max_loops: 1,
    max_cost_usd: null,
    steps: [
      {
        agent: 'reviewer',
        instruction: 'Review the diff and summarize findings by severity for approval.',
        gate: 'approval',
      },
      {
        agent: 'builder',
        instruction: 'Address the approved review findings and re-run relevant checks.',
        gate: 'auto',
      },
    ],
  },
];

export function findMissingWorkflowAgents(
  steps: ReadonlyArray<{ agent: string }>,
  leadAgent: string | null | undefined,
  agents: ReadonlyArray<{ name: string }>
): string[] {
  const existing = new Set(agents.map((a) => a.name.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const missing: string[] = [];

  const check = (raw: string | null | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (!existing.has(key)) {
      missing.push(trimmed);
    }
  };

  for (const step of steps) {
    check(step.agent);
  }
  check(leadAgent);

  return missing;
}
