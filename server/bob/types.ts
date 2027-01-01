import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ResolvedRunConfig, TaskProcess } from '../../shared/types/processes.ts'
import type { DiscoveredSkill } from '../../shared/types/skills.ts'
import type { Agent, Memory, Message, Project, Task } from '../db.ts'
import type { PrStatusSnapshot } from '../github.ts'

export interface ParsedBobResult {
  status: string
  lastMessage: string
  costUsd: number
  maxCostUsd: number
  taskId: string | null
  raw: Record<string, unknown>
}

export interface WorkflowContext {
  workflowId: string
  workflowName: string
  stepIndex: number
  totalSteps: number
  stepAgent: string
  stepInstruction?: string
  gate: string
  loopCount: number
  maxLoops: number
  stepsSummary: string
  reviewNote?: string | null
  status?: string
}

export interface PrWorktreeStatus {
  synced: boolean
  localHeadSha: string | null
  dirty: boolean
  error?: string
}

// Compatible both before and after `headRefOid: string | null` lands on PrStatusSnapshot.
export type PrStatusForPrompt = Omit<PrStatusSnapshot, 'headRefOid'> & {
  headRefOid?: string | null
}

export interface BuildPromptInput {
  project: Project
  agent: Agent
  projectMemories: Memory[]
  agentMemories: Memory[]
  recentMessages: Message[]
  task?: Task | null
  triggerMessage?: Message | null
  promptOverride?: string | null
  workflowContext?: WorkflowContext | null
  lastRunCutoff?: string | null
  prStatus?: PrStatusForPrompt | null
  lastPrHeadSha?: string | null
  prWorktreeStatus?: PrWorktreeStatus | null
  invokedSkills?: DiscoveredSkill[]
  runConfigs?: ResolvedRunConfig[]
  taskProcesses?: TaskProcess[]
}

export const DEFAULT_EPHEMERAL_STEP_ROLE_PROMPT =
  'You are a fresh, zero-context workflow step agent. You have no prior chat history or saved agent memory. Execute the assigned step directly in the workspace, verify your work, and reply concisely with your findings and results.'

export interface BuildEphemeralStepPromptInput {
  project: Project
  agentName: string
  rolePrompt?: string | null
  task: Task
  workflowContext: WorkflowContext
  promptOverride?: string | null
  prStatus?: PrStatusForPrompt | null
  prWorktreeStatus?: PrWorktreeStatus | null
  runConfigs?: ResolvedRunConfig[]
  taskProcesses?: TaskProcess[]
}

export interface CapturedBobArtifact {
  artifactId: string | null
  title: string
  description: string
  mediaType: string
  content: string
}

export interface RunAgentInput {
  runId: string
  project: Project
  agent: Agent
  task?: Task | null
  prompt: string
  fallbackPrompt?: string | null
  resumeSessionId?: string | null
  resumeCumulativeCostUsd?: number
  maxTurnsOverride?: number | null
  effectiveRunCapUsd?: number | null
  hopCount: number
  apiUrl: string
  workflowContext?: WorkflowContext | null
  onActivity?: (activity: string) => void
  onDelta?: (text: string, delta: string, reset?: boolean) => void
  onArtifact?: (artifact: CapturedBobArtifact) => void
}

export interface RunAgentResult {
  status: 'completed' | 'failed' | 'cancelled'
  output: string
  error: string | null
  costUsd: number
  sessionCostUsd: number
  sessionId: string | null
  usedFreshFallback?: boolean
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export interface BobRunnerOptions {
  spawnFn?: SpawnFn
  bobBin?: string
  runTimeoutMs?: number
  idleTimeoutMs?: number
  deltaThrottleMs?: number
}
