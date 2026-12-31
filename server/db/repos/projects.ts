import crypto from 'node:crypto'
import type {
  Project,
  ResetProjectDeletedCounts,
  ResetProjectOptions,
} from '../../../shared/types/domain.ts'
import {
  makeDbError,
  normalizeGitHubQueueLimit,
  normalizeGitHubRepo,
  normalizeWorktreeSetupCommand,
} from '../connection.ts'
import type {
  CreateProjectInput,
  DbContext,
  UpdateProjectInput,
} from '../connection.ts'
import { toProject } from '../mappers.ts'

export function createProjectsRepo(ctx: DbContext) {
  const { allRows, getRow, runSql, inTransaction } = ctx

  function listProjects(): Project[] {
    return allRows('SELECT * FROM projects ORDER BY created_at ASC, rowid ASC').map(toProject)
  }

  function getProject(id: string): Project | null {
    const row = getRow('SELECT * FROM projects WHERE id = ?', id)
    return row ? toProject(row) : null
  }

  function createProject(input: CreateProjectInput): Project {
    const name = input.name.trim()
    const projectPath = input.path.trim()
    if (!name) throw makeDbError('Project name is required', 400)
    if (!projectPath) throw makeDbError('Project path is required', 400)

    const id = crypto.randomUUID()
    const created_at = new Date().toISOString()
    const description = (input.description ?? '').trim()
    const github_issues_repo =
      input.github_issues_repo !== undefined
        ? normalizeGitHubRepo(input.github_issues_repo)
        : null
    const github_queue_limit =
      input.github_queue_limit !== undefined
        ? normalizeGitHubQueueLimit(input.github_queue_limit)
        : null
    const worktree_setup_command =
      input.worktree_setup_command !== undefined
        ? normalizeWorktreeSetupCommand(input.worktree_setup_command)
        : null

    runSql(
      'INSERT INTO projects (id, name, path, description, github_issues_repo, github_queue_limit, worktree_setup_command, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      name,
      projectPath,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      created_at,
    )
    return {
      id,
      name,
      path: projectPath,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      created_at,
    }
  }

  function updateProject(id: string, input: UpdateProjectInput): Project | null {
    const existing = getProject(id)
    if (!existing) return null

    const name = input.name !== undefined ? input.name.trim() : existing.name
    if (!name) throw makeDbError('Project name is required', 400)

    const description =
      input.description !== undefined ? input.description.trim() : existing.description

    const github_issues_repo =
      input.github_issues_repo !== undefined
        ? normalizeGitHubRepo(input.github_issues_repo)
        : existing.github_issues_repo

    const github_queue_limit =
      input.github_queue_limit !== undefined
        ? normalizeGitHubQueueLimit(input.github_queue_limit)
        : existing.github_queue_limit

    const worktree_setup_command =
      input.worktree_setup_command !== undefined
        ? normalizeWorktreeSetupCommand(input.worktree_setup_command)
        : existing.worktree_setup_command

    runSql(
      'UPDATE projects SET name = ?, description = ?, github_issues_repo = ?, github_queue_limit = ?, worktree_setup_command = ? WHERE id = ?',
      name,
      description,
      github_issues_repo,
      github_queue_limit,
      worktree_setup_command,
      id,
    )
    return getProject(id)
  }

  function deleteProject(id: string): boolean {
    const info = runSql('DELETE FROM projects WHERE id = ?', id)
    return Number(info.changes) > 0
  }

  function resetProjectData(
    projectId: string,
    options: ResetProjectOptions = {},
  ): { project: Project; deleted: ResetProjectDeletedCounts } | null {
    const project = getProject(projectId)
    if (!project) return null

    const includeAgentsAndWorkflows = Boolean(options.includeAgentsAndWorkflows)

    return inTransaction(() => {
      const taskSessions = Number(
        runSql(
          'DELETE FROM task_sessions WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)',
          projectId,
        ).changes,
      )
      const taskWorkflows = Number(
        runSql('DELETE FROM task_workflows WHERE project_id = ?', projectId).changes,
      )
      runSql('DELETE FROM task_artifacts WHERE project_id = ?', projectId)
      const approvals = Number(
        runSql('DELETE FROM approvals WHERE project_id = ?', projectId).changes,
      )
      runSql('DELETE FROM notifications WHERE project_id = ?', projectId)
      const runs = Number(
        runSql('DELETE FROM runs WHERE project_id = ?', projectId).changes,
      )
      const messages = Number(
        runSql('DELETE FROM messages WHERE project_id = ?', projectId).changes,
      )
      const memories = Number(
        runSql('DELETE FROM memories WHERE project_id = ?', projectId).changes,
      )
      const tasks = Number(
        runSql('DELETE FROM tasks WHERE project_id = ?', projectId).changes,
      )

      let workflows = 0
      let agents = 0
      if (includeAgentsAndWorkflows) {
        workflows = Number(
          runSql('DELETE FROM workflows WHERE project_id = ?', projectId).changes,
        )
        agents = Number(
          runSql('DELETE FROM agents WHERE project_id = ?', projectId).changes,
        )
      } else {
        runSql(
          "UPDATE agents SET status = 'idle', bob_session_id = NULL WHERE project_id = ?",
          projectId,
        )
      }

      return {
        project,
        deleted: {
          tasks,
          task_workflows: taskWorkflows,
          task_sessions: taskSessions,
          messages,
          runs,
          approvals,
          memories,
          agents,
          workflows,
        },
      }
    })
  }

  return {
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    resetProjectData,
  }
}
