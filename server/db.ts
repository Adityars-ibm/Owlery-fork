import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import type {
  Agent,
  AgentStatus,
  Approval,
  ApprovalKind,
  ApprovalStatus,
  Memory,
  Message,
  MessageAuthorType,
  Notification,
  NotificationKind,
  Project,
  ResetProjectDeletedCounts,
  ResetProjectOptions,
  Run,
  RunStatus,
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskSession,
  TaskStatus,
  TaskWorkflow,
  TaskWorkflowStatus,
  TaskWorkflowStepState,
  TaskWorkflowStepStatus,
  Workflow,
  WorkflowStepDef,
  WorkflowStepGate,
} from '../shared/types/domain.ts'
import type {
  CreateProjectRunConfigInput,
  ProcessLogEntry,
  ProcessLogStream,
  ProcessLogStreamFrame,
  ProcessLogsResponse,
  ProjectRunConfig,
  ProjectRunConfigsResponse,
  ResolvedRunConfig,
  RunConfigKind,
  RunConfigSource,
  StartTaskProcessInput,
  StartTaskProcessResult,
  TaskProcess,
  TaskProcessStatus,
  UpdateProjectRunConfigInput,
} from '../shared/types/processes.ts'
import { createDbContext } from './db/connection.ts'
import { initializeSchema } from './db/schema.ts'
import { createProjectsRepo } from './db/repos/projects.ts'
import { createAgentsRepo } from './db/repos/agents.ts'
import { createMemoriesRepo } from './db/repos/memories.ts'
import { createTasksRepo } from './db/repos/tasks.ts'
import { createMessagesRepo } from './db/repos/messages.ts'
import { createRunsRepo } from './db/repos/runs.ts'
import { createApprovalsRepo } from './db/repos/approvals.ts'
import { createWorkflowsRepo } from './db/repos/workflows.ts'
import { createNotificationsRepo } from './db/repos/notifications.ts'
import { createProcessesRepo } from './db/repos/processes.ts'

export type {
  Agent,
  AgentStatus,
  Approval,
  ApprovalKind,
  ApprovalStatus,
  Memory,
  Message,
  MessageAuthorType,
  Notification,
  NotificationKind,
  Project,
  ResetProjectDeletedCounts,
  ResetProjectOptions,
  Run,
  RunStatus,
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskSession,
  TaskStatus,
  TaskWorkflow,
  TaskWorkflowStatus,
  TaskWorkflowStepState,
  TaskWorkflowStepStatus,
  Workflow,
  WorkflowStepDef,
  WorkflowStepGate,
  ProjectRunConfig,
  ResolvedRunConfig,
  ProjectRunConfigsResponse,
  RunConfigKind,
  RunConfigSource,
  TaskProcess,
  TaskProcessStatus,
  ProcessLogStream,
  ProcessLogEntry,
  ProcessLogsResponse,
  ProcessLogStreamFrame,
  StartTaskProcessInput,
  StartTaskProcessResult,
  CreateProjectRunConfigInput,
  UpdateProjectRunConfigInput,
}

export type {
  CreateAgentInput,
  CreateApprovalInput,
  CreateMemoryInput,
  CreateMessageInput,
  CreateNotificationInput,
  CreateProjectInput,
  CreateRunInput,
  CreateTaskArtifactInput,
  CreateTaskInput,
  CreateTaskProcessInput,
  CreateTaskWorkflowInput,
  CreateWorkflowInput,
  DbError,
  DecideApprovalInput,
  ListNotificationsOptions,
  UpdateAgentInput,
  UpdateMemoryInput,
  UpdateProjectInput,
  UpdateRunInput,
  UpdateTaskInput,
  UpdateTaskProcessInput,
  UpdateTaskWorkflowInput,
  UpdateWorkflowInput,
} from './db/connection.ts'

export {
  CI_AUTO_FIX_MAX_ATTEMPTS_DEFAULT,
  CI_AUTO_FIX_MAX_ATTEMPTS_MAX,
  CI_AUTO_FIX_MAX_ATTEMPTS_MIN,
  CI_LOG_COMMAND_MAX_LENGTH,
  GITHUB_QUEUE_LIMIT_MAX,
  GITHUB_QUEUE_LIMIT_MIN,
  VALID_NOTIFICATION_KINDS,
  WORKTREE_SETUP_COMMAND_MAX_LENGTH,
  normalizeCiAutoFixEnabled,
  normalizeCiAutoFixMaxAttempts,
  normalizeCiLogCommand,
  normalizeGitHubRepo,
  normalizeWorktreeSetupCommand,
} from './db/connection.ts'

export function createDb(dbPath?: string) {
  const resolvedPath = dbPath || process.env.OWLERY_DB_PATH || 'owlery.sqlite'
  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(path.resolve(resolvedPath))
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  const sqlite = new DatabaseSync(resolvedPath)
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec('PRAGMA journal_mode = WAL;')
  sqlite.exec('PRAGMA busy_timeout = 5000;')

  initializeSchema(sqlite)

  const ctx = createDbContext(sqlite)
  const projectsRepo = createProjectsRepo(ctx)
  const agentsRepo = createAgentsRepo(ctx)
  const memoriesRepo = createMemoriesRepo(ctx)
  const tasksRepo = createTasksRepo(ctx)
  const messagesRepo = createMessagesRepo(ctx)
  const runsRepo = createRunsRepo(ctx)
  const approvalsRepo = createApprovalsRepo(ctx)
  const workflowsRepo = createWorkflowsRepo(ctx)
  const notificationsRepo = createNotificationsRepo(ctx)
  const processesRepo = createProcessesRepo(ctx)

  function close(): void {
    ctx.clearStatementCache()
    sqlite.close()
  }

  return {
    dbPath: resolvedPath,
    close,
    ...projectsRepo,
    ...agentsRepo,
    ...memoriesRepo,
    ...tasksRepo,
    ...messagesRepo,
    ...runsRepo,
    ...approvalsRepo,
    ...workflowsRepo,
    ...notificationsRepo,
    ...processesRepo,
  }
}

export type OwleryDb = ReturnType<typeof createDb>

