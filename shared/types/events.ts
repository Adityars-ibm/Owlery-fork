import type { TaskArtifactSummary } from './domain.ts'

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
  | {
      type: string
      projectId: string | null
      payload?: unknown
      taskId?: string | null
      artifact?: unknown
      artifactId?: string
    }
