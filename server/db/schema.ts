import type { DatabaseSync } from 'node:sqlite'

export function initializeSchema(sqlite: DatabaseSync): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      github_issues_repo TEXT,
      github_queue_limit INTEGER,
      worktree_setup_command TEXT,
      ci_auto_fix_enabled INTEGER NOT NULL DEFAULT 0,
      ci_auto_fix_max_attempts INTEGER NOT NULL DEFAULT 2,
      ci_log_command TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      role_prompt TEXT NOT NULL,
      subscriptions TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'idle',
      max_turns INTEGER,
      max_cost_usd REAL,
      allow_mcp INTEGER NOT NULL DEFAULT 0,
      bob_session_id TEXT,
      bob_cumulative_cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(project_id, name)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      branch_name TEXT,
      worktree_path TEXT,
      pr_url TEXT,
      pr_comments_seen_at TEXT,
      pr_watcher_state_json TEXT,
      source_url TEXT,
      max_cost_usd REAL DEFAULT 20.0,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      max_loops INTEGER NOT NULL DEFAULT 2,
      max_cost_usd REAL,
      steps TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflows_project_name_ci
      ON workflows (project_id, LOWER(name));

    CREATE TABLE IF NOT EXISTS task_workflows (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      current_step_index INTEGER NOT NULL DEFAULT 0,
      loop_count INTEGER NOT NULL DEFAULT 0,
      max_loops INTEGER NOT NULL DEFAULT 2,
      max_cost_usd REAL,
      steps TEXT NOT NULL DEFAULT '[]',
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS task_sessions (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      bob_session_id TEXT NOT NULL,
      cumulative_cost_usd REAL NOT NULL DEFAULT 0,
      last_pr_head_sha TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS task_artifacts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      artifact_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL DEFAULT 'text/html',
      content TEXT NOT NULL,
      is_base64 INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      run_id TEXT,
      thread_id TEXT,
      author_type TEXT NOT NULL,
      author_name TEXT NOT NULL,
      body TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'user',
      event_type TEXT,
      mentions TEXT NOT NULL DEFAULT '[]',
      hop_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL DEFAULT 'agent',
      actor_name TEXT NOT NULL DEFAULT '',
      trigger_message_id TEXT,
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      error TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      max_turns_override INTEGER,
      max_cost_override_usd REAL,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
      agent_name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'standard',
      title TEXT NOT NULL,
      brief TEXT NOT NULL,
      next_agent TEXT,
      next_prompt TEXT,
      next_event TEXT,
      workflow_step_index INTEGER,
      payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      metadata_json TEXT,
      dedupe_key TEXT,
      read_at TEXT,
      dismissed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_project_created
      ON notifications (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_unread
      ON notifications (dismissed_at, read_at, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_dedupe
      ON notifications (dedupe_key)
      WHERE dedupe_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS project_run_configs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'service',
      command TEXT NOT NULL,
      cwd_rel TEXT NOT NULL DEFAULT '',
      env_json TEXT NOT NULL DEFAULT '{}',
      env_file TEXT,
      port_names_json TEXT NOT NULL DEFAULT '[]',
      url_template TEXT,
      ready_pattern TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_run_configs_project_name_ci
      ON project_run_configs (project_id, LOWER(name));

    CREATE TABLE IF NOT EXISTS task_processes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      config_id TEXT REFERENCES project_run_configs(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'service',
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      started_by TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'starting',
      pid INTEGER,
      exit_code INTEGER,
      signal TEXT,
      ports_json TEXT NOT NULL DEFAULT '{}',
      urls_json TEXT NOT NULL DEFAULT '[]',
      log_path TEXT NOT NULL,
      log_truncated INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_task_processes_task_started
      ON task_processes (task_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_processes_project_status
      ON task_processes (project_id, status);
  `)

  const hasColumn = (table: string, column: string): boolean => {
    return (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Record<string, unknown>[]).some(
      (col) => col.name === column,
    )
  }

  if (!hasColumn('messages', 'channel')) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'user';")
  }
  if (!hasColumn('messages', 'task_id')) {
    sqlite.exec('ALTER TABLE messages ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;')
  }
  if (!hasColumn('messages', 'run_id')) {
    sqlite.exec('ALTER TABLE messages ADD COLUMN run_id TEXT;')
  }
  if (!hasColumn('runs', 'task_id')) {
    sqlite.exec('ALTER TABLE runs ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;')
  }
  if (!hasColumn('agents', 'bob_session_id')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN bob_session_id TEXT;')
  }
  if (!hasColumn('agents', 'bob_cumulative_cost_usd')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN bob_cumulative_cost_usd REAL NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('agents', 'allow_mcp')) {
    sqlite.exec('ALTER TABLE agents ADD COLUMN allow_mcp INTEGER NOT NULL DEFAULT 0;')
    sqlite.exec("UPDATE agents SET allow_mcp = 1 WHERE LOWER(name) = 'researcher';")
  }
  if (!hasColumn('projects', 'github_issues_repo')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN github_issues_repo TEXT;')
  }
  if (!hasColumn('projects', 'github_queue_limit')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN github_queue_limit INTEGER;')
  }
  if (!hasColumn('projects', 'worktree_setup_command')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN worktree_setup_command TEXT;')
  }
  if (!hasColumn('projects', 'ci_auto_fix_enabled')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN ci_auto_fix_enabled INTEGER NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('projects', 'ci_auto_fix_max_attempts')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN ci_auto_fix_max_attempts INTEGER NOT NULL DEFAULT 2;')
  }
  if (!hasColumn('projects', 'ci_log_command')) {
    sqlite.exec('ALTER TABLE projects ADD COLUMN ci_log_command TEXT;')
  }
  if (!hasColumn('tasks', 'scope')) {
    sqlite.exec("ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT '';")
  }
  if (!hasColumn('tasks', 'source_url')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN source_url TEXT;')
  }
  if (!hasColumn('tasks', 'pr_comments_seen_at')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN pr_comments_seen_at TEXT;')
  }
  if (!hasColumn('tasks', 'pr_watcher_state_json')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN pr_watcher_state_json TEXT;')
  }
  if (!hasColumn('tasks', 'max_cost_usd')) {
    sqlite.exec('ALTER TABLE tasks ADD COLUMN max_cost_usd REAL DEFAULT 20.0;')
  }
  if (!hasColumn('task_sessions', 'cumulative_cost_usd')) {
    sqlite.exec('ALTER TABLE task_sessions ADD COLUMN cumulative_cost_usd REAL NOT NULL DEFAULT 0;')
  }
  if (!hasColumn('task_sessions', 'last_pr_head_sha')) {
    sqlite.exec('ALTER TABLE task_sessions ADD COLUMN last_pr_head_sha TEXT;')
  }
  if (!hasColumn('approvals', 'workflow_step_index')) {
    sqlite.exec('ALTER TABLE approvals ADD COLUMN workflow_step_index INTEGER;')
  }
  if (!hasColumn('approvals', 'payload_json')) {
    sqlite.exec('ALTER TABLE approvals ADD COLUMN payload_json TEXT;')
  }
  if (!hasColumn('approvals', 'kind')) {
    sqlite.exec("ALTER TABLE approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard';")
  }

  const runsAgentCol = (
    sqlite.prepare('PRAGMA table_info(runs)').all() as Record<string, unknown>[]
  ).find((c) => c.name === 'agent_id')
  if (runsAgentCol && Number(runsAgentCol.notnull) === 1) {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      sqlite.exec(`
        CREATE TABLE runs_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
          actor_type TEXT NOT NULL DEFAULT 'agent',
          actor_name TEXT NOT NULL DEFAULT '',
          trigger_message_id TEXT,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL,
          output TEXT NOT NULL DEFAULT '',
          error TEXT,
          cost_usd REAL NOT NULL DEFAULT 0,
          max_turns_override INTEGER,
          max_cost_override_usd REAL,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO runs_new
          (id, project_id, task_id, agent_id, actor_type, actor_name, trigger_message_id, status, prompt, output, error, cost_usd, max_turns_override, max_cost_override_usd, started_at, finished_at)
        SELECT
          id, project_id, task_id, agent_id, 'agent', '', trigger_message_id, status, prompt, output, error, cost_usd, NULL, NULL, started_at, finished_at
        FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_new RENAME TO runs;
      `)
      sqlite.exec('COMMIT;')
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  } else {
    if (!hasColumn('runs', 'actor_type')) {
      sqlite.exec("ALTER TABLE runs ADD COLUMN actor_type TEXT NOT NULL DEFAULT 'agent';")
    }
    if (!hasColumn('runs', 'actor_name')) {
      sqlite.exec("ALTER TABLE runs ADD COLUMN actor_name TEXT NOT NULL DEFAULT '';")
    }
    if (!hasColumn('runs', 'max_turns_override')) {
      sqlite.exec('ALTER TABLE runs ADD COLUMN max_turns_override INTEGER;')
    }
    if (!hasColumn('runs', 'max_cost_override_usd')) {
      sqlite.exec('ALTER TABLE runs ADD COLUMN max_cost_override_usd REAL;')
    }
  }

  const taskWorkflowsTableRow = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_workflows'")
    .get() as Record<string, unknown> | undefined
  const taskWorkflowsSql =
    typeof taskWorkflowsTableRow?.sql === 'string' ? taskWorkflowsTableRow.sql : ''
  if (/\btask_id\b[^,]*\bUNIQUE\b|\bUNIQUE\s*\(\s*task_id\s*\)/i.test(taskWorkflowsSql)) {
    sqlite.exec('BEGIN IMMEDIATE;')
    try {
      sqlite.exec(`
        CREATE TABLE task_workflows_new (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle',
          current_step_index INTEGER NOT NULL DEFAULT 0,
          loop_count INTEGER NOT NULL DEFAULT 0,
          max_loops INTEGER NOT NULL DEFAULT 2,
          max_cost_usd REAL,
          steps TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO task_workflows_new
          (id, project_id, task_id, workflow_id, name, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at)
        SELECT
          id, project_id, task_id, workflow_id, name, status, current_step_index, loop_count, max_loops, max_cost_usd, steps, last_error, created_at, updated_at, completed_at
        FROM task_workflows;
        DROP TABLE task_workflows;
        ALTER TABLE task_workflows_new RENAME TO task_workflows;
      `)
      sqlite.exec('COMMIT;')
    } catch (err) {
      sqlite.exec('ROLLBACK;')
      throw err
    }
  }

  // Safely migrate any removed legacy workflow statuses to 'paused' on pre-existing DBs.
  sqlite.exec(`
    UPDATE task_workflows
    SET status = 'paused'
    WHERE status NOT IN ('idle', 'queued', 'running', 'paused', 'waiting_approval', 'completed', 'failed', 'cancelled');
  `)

  sqlite.exec('DROP INDEX IF EXISTS idx_task_workflows_one_active;')
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_workflows_one_active
      ON task_workflows (task_id)
      WHERE status IN ('idle', 'running', 'paused', 'waiting_approval');
    CREATE INDEX IF NOT EXISTS idx_messages_project_task_created
      ON messages (project_id, task_id, created_at);
    DROP INDEX IF EXISTS idx_messages_project_channel_task_created;
    CREATE INDEX IF NOT EXISTS idx_messages_run_id
      ON messages (run_id);
    CREATE INDEX IF NOT EXISTS idx_runs_project_task_started
      ON runs (project_id, task_id, started_at);
    DROP INDEX IF EXISTS idx_runs_task_actor;
    CREATE INDEX IF NOT EXISTS idx_approvals_project_status_created
      ON approvals (project_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_task_kind_status
      ON approvals (task_id, kind, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_status_created
      ON tasks (project_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_task_workflows_task_status
      ON task_workflows (task_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_memories_project_agent_key
      ON memories (project_id, agent_id, key);
    CREATE INDEX IF NOT EXISTS idx_task_artifacts_task_created
      ON task_artifacts (task_id, created_at DESC);
  `)
}
