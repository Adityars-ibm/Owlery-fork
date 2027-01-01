import type { TaskArtifactSummary } from './domain.ts'
import type { ProjectRunConfig, TaskProcess } from './processes.ts'

export type SseEvent =
  | {
      type: 'task_artifact_created'
      projectId: string
      taskId: string
      artifact: TaskArtifactSummary
      payload?: unknown
    }
  | {
      type: 'task_artifact_deleted'
      projectId: string
      taskId: string
      artifactId: string
      payload?: unknown
    }
  /** Emitted when a task process is created, transitions status, or updates ports/urls/logs. */
  | {
      type: 'task_process.updated'
      projectId: string
      taskId: string
      process?: TaskProcess
      payload?: unknown
    }
  /** Emitted when a task process record is deleted. */
  | {
      type: 'task_process.deleted'
      projectId: string
      taskId: string
      processId?: string
      payload?: unknown
    }
  /** Emitted when a project run configuration is created, updated, or deleted. */
  | {
      type: 'run_config.updated'
      projectId: string
      runConfig?: ProjectRunConfig
      payload?: unknown
    }
  | {
      type: string
      projectId: string | null
      payload?: unknown
      taskId?: string | null
      artifact?: unknown
      artifactId?: string
    }
