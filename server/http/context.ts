import type { ServerResponse } from 'node:http'
import type { OwleryDb, Task, TaskSession } from '../db.ts'
import type { EventBus, SseEvent } from '../events.ts'
import type { ExecFileFn, GitHubQueueWatcher, PrWatcher } from '../github.ts'
import type { ProfileStore } from '../profile.ts'
import type { ProcessManager } from '../runtime/processManager.ts'

export type EnrichedTask = Task & {
  sessions: TaskSession[]
  workflow: ReturnType<OwleryDb['getTaskWorkflow']>
}

export interface RouteContext {
  db: OwleryDb
  bus: EventBus
  processManager: ProcessManager
  emit: (event: SseEvent) => void
  broadcastSse: (event: SseEvent) => void
  sseClients: Set<ServerResponse>
  profileStore: ProfileStore
  prWatcher: PrWatcher
  githubQueueWatcher: GitHubQueueWatcher
  shouldStartPrWatcher: boolean
  pickFolderFn?: () => Promise<string | null>
  worktreeRoot?: string
  bobBin?: string
  ghBin?: string
  ghExecFn?: ExecFileFn
  enrichTask: (task: Task) => EnrichedTask
  parseTaskIdQuery: (raw: string | null) => string | null | undefined
}
