import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Check, Loader2, RotateCcw, Trash2, X } from 'lucide-react';
import {
  deleteProject,
  refreshGitHubQueue,
  resetProject,
  updateProject,
  type Project,
  type ResetProjectDeletedCounts,
  type ResetProjectResult,
} from '../../api';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';

interface ProjectSettingsProps {
  project: Project;
  onProjectUpdated: (project: Project) => void;
  onProjectReset: (result: ResetProjectResult) => void;
  onProjectDeleted: (projectId: string) => void;
  onError: (err: unknown) => void;
}

type IssuesRepoMode = 'same' | 'custom';
type DangerAction = 'reset' | 'delete' | null;

function formatResetSummary(deleted: ResetProjectDeletedCounts): string {
  const parts: string[] = [];
  if (deleted.tasks > 0) parts.push(`${deleted.tasks} task${deleted.tasks === 1 ? '' : 's'}`);
  if (deleted.messages > 0) parts.push(`${deleted.messages} message${deleted.messages === 1 ? '' : 's'}`);
  if (deleted.runs > 0) parts.push(`${deleted.runs} run${deleted.runs === 1 ? '' : 's'}`);
  if (deleted.approvals > 0) parts.push(`${deleted.approvals} approval${deleted.approvals === 1 ? '' : 's'}`);
  if (deleted.memories > 0) {
    parts.push(`${deleted.memories} memor${deleted.memories === 1 ? 'y' : 'ies'}`);
  }
  if (deleted.agents > 0) parts.push(`${deleted.agents} agent${deleted.agents === 1 ? '' : 's'}`);
  if (deleted.workflows > 0) parts.push(`${deleted.workflows} workflow${deleted.workflows === 1 ? '' : 's'}`);
  if (parts.length === 0) {
    return 'Project database was already clean. Agent sessions and statuses were reset.';
  }
  return `Cleared ${parts.join(', ')}. Workspace files were not touched.`;
}

const DEFAULT_GITHUB_QUEUE_LIMIT = 50;
const MIN_GITHUB_QUEUE_LIMIT = 10;
const MAX_GITHUB_QUEUE_LIMIT = 200;
const MAX_WORKTREE_SETUP_COMMAND_LENGTH = 1000;
const DEFAULT_CI_AUTO_FIX_MAX_ATTEMPTS = 2;
const MIN_CI_AUTO_FIX_MAX_ATTEMPTS = 1;
const MAX_CI_AUTO_FIX_MAX_ATTEMPTS = 5;
const MAX_CI_LOG_COMMAND_LENGTH = 1000;

export function ProjectSettings({
  project,
  onProjectUpdated,
  onProjectReset,
  onProjectDeleted,
  onError,
}: ProjectSettingsProps) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [issuesRepoMode, setIssuesRepoMode] = useState<IssuesRepoMode>(
    project.github_issues_repo ? 'custom' : 'same',
  );
  const [customIssuesRepo, setCustomIssuesRepo] = useState(
    project.github_issues_repo ?? '',
  );
  const [queueLimitInput, setQueueLimitInput] = useState(
    String(project.github_queue_limit ?? DEFAULT_GITHUB_QUEUE_LIMIT),
  );
  const [worktreeSetupCommand, setWorktreeSetupCommand] = useState(
    project.worktree_setup_command ?? '',
  );
  const [ciAutoFixEnabled, setCiAutoFixEnabled] = useState(
    Boolean(project.ci_auto_fix_enabled),
  );
  const [ciAutoFixMaxAttemptsInput, setCiAutoFixMaxAttemptsInput] = useState(
    String(project.ci_auto_fix_max_attempts ?? DEFAULT_CI_AUTO_FIX_MAX_ATTEMPTS),
  );
  const [ciLogCommand, setCiLogCommand] = useState(
    project.ci_log_command ?? '',
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [dangerAction, setDangerAction] = useState<DangerAction>(null);
  const [includeAgentsAndWorkflows, setIncludeAgentsAndWorkflows] = useState(false);
  const [confirmInput, setConfirmInput] = useState('');
  const [dangerSubmitting, setDangerSubmitting] = useState(false);
  const [resetSummary, setResetSummary] = useState<string | null>(null);

  useEffect(() => {
    setName(project.name);
    setDescription(project.description);
    setIssuesRepoMode(project.github_issues_repo ? 'custom' : 'same');
    setCustomIssuesRepo(project.github_issues_repo ?? '');
    setQueueLimitInput(String(project.github_queue_limit ?? DEFAULT_GITHUB_QUEUE_LIMIT));
    setWorktreeSetupCommand(project.worktree_setup_command ?? '');
    setCiAutoFixEnabled(Boolean(project.ci_auto_fix_enabled));
    setCiAutoFixMaxAttemptsInput(
      String(project.ci_auto_fix_max_attempts ?? DEFAULT_CI_AUTO_FIX_MAX_ATTEMPTS),
    );
    setCiLogCommand(project.ci_log_command ?? '');
    setValidationError(null);
    setSaved(false);
    setDangerAction(null);
    setIncludeAgentsAndWorkflows(false);
    setConfirmInput('');
    setResetSummary(null);
  }, [
    project.id,
    project.name,
    project.description,
    project.github_issues_repo,
    project.github_queue_limit,
    project.worktree_setup_command,
    project.ci_auto_fix_enabled,
    project.ci_auto_fix_max_attempts,
    project.ci_log_command,
  ]);

  const dangerModalRef = useModalFocusTrap<HTMLFormElement>({
    active: dangerAction !== null,
    onClose: () => {
      if (!dangerSubmitting) setDangerAction(null);
    },
    closeOnEscape: !dangerSubmitting,
  });

  const currentQueueLimit = project.github_queue_limit ?? DEFAULT_GITHUB_QUEUE_LIMIT;
  const currentCiAutoFixEnabled = Boolean(project.ci_auto_fix_enabled);
  const currentCiAutoFixMaxAttempts =
    project.ci_auto_fix_max_attempts ?? DEFAULT_CI_AUTO_FIX_MAX_ATTEMPTS;

  const isDirty =
    name.trim() !== project.name ||
    description.trim() !== project.description ||
    (issuesRepoMode === 'same'
      ? Boolean(project.github_issues_repo)
      : customIssuesRepo.trim() !== (project.github_issues_repo ?? '')) ||
    queueLimitInput.trim() !== String(currentQueueLimit) ||
    worktreeSetupCommand.trim() !== (project.worktree_setup_command ?? '') ||
    ciAutoFixEnabled !== currentCiAutoFixEnabled ||
    ciAutoFixMaxAttemptsInput.trim() !== String(currentCiAutoFixMaxAttempts) ||
    ciLogCommand.trim() !== (project.ci_log_command ?? '');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setValidationError(null);
    setSaved(false);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError('Project name is required.');
      return;
    }

    let nextIssuesRepo: string | null = null;
    if (issuesRepoMode === 'custom') {
      const trimmedRepo = customIssuesRepo.trim();
      if (!trimmedRepo) {
        setValidationError('Enter a GitHub repository (e.g. owner/repo) or switch to Same repository.');
        return;
      }
      nextIssuesRepo = trimmedRepo;
    }

    const trimmedQueueLimit = queueLimitInput.trim();
    const parsedQueueLimit = Number(trimmedQueueLimit);
    if (
      !trimmedQueueLimit ||
      !Number.isInteger(parsedQueueLimit) ||
      parsedQueueLimit < MIN_GITHUB_QUEUE_LIMIT ||
      parsedQueueLimit > MAX_GITHUB_QUEUE_LIMIT
    ) {
      setValidationError(
        `GitHub Queue Limit must be a whole number between ${MIN_GITHUB_QUEUE_LIMIT} and ${MAX_GITHUB_QUEUE_LIMIT}.`,
      );
      return;
    }

    const trimmedWorktreeSetupCommand = worktreeSetupCommand.trim();
    if (trimmedWorktreeSetupCommand.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH) {
      setValidationError(
        `Worktree setup command must be ${MAX_WORKTREE_SETUP_COMMAND_LENGTH} characters or fewer.`,
      );
      return;
    }

    const trimmedCiMaxAttempts = ciAutoFixMaxAttemptsInput.trim();
    const parsedCiMaxAttempts = Number(trimmedCiMaxAttempts);
    if (
      !trimmedCiMaxAttempts ||
      !Number.isInteger(parsedCiMaxAttempts) ||
      parsedCiMaxAttempts < MIN_CI_AUTO_FIX_MAX_ATTEMPTS ||
      parsedCiMaxAttempts > MAX_CI_AUTO_FIX_MAX_ATTEMPTS
    ) {
      setValidationError(
        `Max auto-fix attempts must be a whole number between ${MIN_CI_AUTO_FIX_MAX_ATTEMPTS} and ${MAX_CI_AUTO_FIX_MAX_ATTEMPTS}.`,
      );
      return;
    }

    const trimmedCiLogCommand = ciLogCommand.trim();
    if (trimmedCiLogCommand.length > MAX_CI_LOG_COMMAND_LENGTH) {
      setValidationError(
        `Custom CI log command must be ${MAX_CI_LOG_COMMAND_LENGTH} characters or fewer.`,
      );
      return;
    }

    const queueLimitChanged = parsedQueueLimit !== currentQueueLimit;

    setSaving(true);
    try {
      const updated = await updateProject(project.id, {
        name: trimmedName,
        description: description.trim(),
        github_issues_repo: nextIssuesRepo,
        github_queue_limit: parsedQueueLimit,
        worktree_setup_command: trimmedWorktreeSetupCommand || null,
        ci_auto_fix_enabled: ciAutoFixEnabled,
        ci_auto_fix_max_attempts: parsedCiMaxAttempts,
        ci_log_command: trimmedCiLogCommand || null,
      });
      setCustomIssuesRepo(updated.github_issues_repo ?? '');
      setIssuesRepoMode(updated.github_issues_repo ? 'custom' : 'same');
      setQueueLimitInput(String(updated.github_queue_limit ?? parsedQueueLimit));
      setWorktreeSetupCommand(updated.worktree_setup_command ?? '');
      setCiAutoFixEnabled(Boolean(updated.ci_auto_fix_enabled));
      setCiAutoFixMaxAttemptsInput(
        String(updated.ci_auto_fix_max_attempts ?? parsedCiMaxAttempts),
      );
      setCiLogCommand(updated.ci_log_command ?? '');
      setSaved(true);
      onProjectUpdated(updated);
      if (queueLimitChanged) {
        void refreshGitHubQueue(project.id).catch(() => {
          // Best-effort background refresh so the queue updates with the new limit.
        });
      }
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const openDangerModal = (action: Exclude<DangerAction, null>) => {
    setConfirmInput('');
    setIncludeAgentsAndWorkflows(false);
    setDangerAction(action);
  };

  const closeDangerModal = () => {
    if (dangerSubmitting) return;
    setDangerAction(null);
    setConfirmInput('');
  };

  const confirmMatches = confirmInput.trim() === project.name;

  const handleDangerConfirm = async (e: FormEvent) => {
    e.preventDefault();
    if (!dangerAction || !confirmMatches || dangerSubmitting) return;

    setDangerSubmitting(true);
    try {
      if (dangerAction === 'reset') {
        const result = await resetProject(project.id, { includeAgentsAndWorkflows });
        setDangerAction(null);
        setConfirmInput('');
        setResetSummary(formatResetSummary(result.deleted));
        onProjectReset(result);
      } else {
        await deleteProject(project.id);
        setDangerAction(null);
        setConfirmInput('');
        onProjectDeleted(project.id);
      }
    } catch (err) {
      onError(err);
    } finally {
      setDangerSubmitting(false);
    }
  };

  return (
    <div className="settings-page">
      <form className="settings-form" onSubmit={(e) => void handleSubmit(e)}>
      <section className="card settings-section">
        <div className="settings-section-header">
          <h2 className="settings-section-title">General</h2>
          <p className="field-hint">
            Basic project metadata shown in the sidebar and task headers.
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="settings-project-name">
            Project Name
          </label>
          <input
            id="settings-project-name"
            type="text"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setSaved(false);
              setValidationError(null);
            }}
            required
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="settings-project-description">
            Description
          </label>
          <textarea
            id="settings-project-description"
            className="textarea"
            rows={2}
            placeholder="Optional short description of this project"
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setSaved(false);
            }}
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="settings-project-path">
            Workspace Path
          </label>
          <input
            id="settings-project-path"
            type="text"
            className="input input-mono settings-path-readonly"
            value={project.path}
            readOnly
            disabled
          />
        </div>
      </section>

      <section className="card settings-section">
        <div className="settings-section-header">
          <h2 className="settings-section-title">Worktree &amp; Environment</h2>
          <p className="field-hint">
            Configure environment initialization for new task git worktrees.
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="settings-worktree-setup-command">
            Worktree Setup Command
          </label>
          <input
            id="settings-worktree-setup-command"
            type="text"
            className="input input-mono"
            placeholder="uv sync"
            value={worktreeSetupCommand}
            onChange={(e) => {
              setWorktreeSetupCommand(e.target.value);
              setSaved(false);
              setValidationError(null);
            }}
          />
          <p className="field-hint">
            Runs automatically in each new task&apos;s git worktree after Owlery fetches{' '}
            <code>origin</code> and checks out the branch.{' '}
            <code>OWLERY_PROJECT_PATH</code> and <code>OWLERY_WORKTREE_PATH</code> are available
            in the environment. Leave blank to skip.
          </p>
        </div>
      </section>

      <section className="card settings-section">
        <div className="settings-section-header">
          <h2 className="settings-section-title">GitHub Issues Repository</h2>
          <p className="field-hint">
            Choose where Owlery looks when importing GitHub Issues into this project.
          </p>
        </div>

        <div className="settings-radio-group" role="radiogroup" aria-label="GitHub Issues Repository">
          <label className={`settings-radio-option${issuesRepoMode === 'same' ? ' selected' : ''}`}>
            <input
              type="radio"
              name="github-issues-repo-mode"
              value="same"
              checked={issuesRepoMode === 'same'}
              onChange={() => {
                setIssuesRepoMode('same');
                setSaved(false);
                setValidationError(null);
              }}
            />
            <div className="settings-radio-content">
              <span className="settings-radio-title">Same repository as project</span>
              <span className="field-hint">
                Default. Uses the GitHub remote configured in <code>{project.path}</code>.
              </span>
            </div>
          </label>

          <label className={`settings-radio-option${issuesRepoMode === 'custom' ? ' selected' : ''}`}>
            <input
              type="radio"
              name="github-issues-repo-mode"
              value="custom"
              checked={issuesRepoMode === 'custom'}
              onChange={() => {
                setIssuesRepoMode('custom');
                setSaved(false);
                setValidationError(null);
              }}
            />
            <div className="settings-radio-content">
              <span className="settings-radio-title">Different repository</span>
              <span className="field-hint">
                Import issues from another GitHub repository (for example, a central issue tracker).
              </span>
            </div>
          </label>
        </div>

        {issuesRepoMode === 'custom' && (
          <div className="field">
            <label className="field-label" htmlFor="settings-github-issues-repo">
              Issues Repository
            </label>
            <input
              id="settings-github-issues-repo"
              type="text"
              className="input input-mono"
              placeholder="owner/repo or https://github.com/owner/repo"
              value={customIssuesRepo}
              onChange={(e) => {
                setCustomIssuesRepo(e.target.value);
                setSaved(false);
                setValidationError(null);
              }}
            />
            <p className="field-hint">
              Accepts <code>owner/repo</code>, <code>host/owner/repo</code> (GitHub Enterprise), or a full GitHub URL. Pull requests still use the project&apos;s own repository.
            </p>
          </div>
        )}

        <div className="field">
          <label className="field-label" htmlFor="settings-github-queue-limit">
            GitHub Queue Limit
          </label>
          <input
            id="settings-github-queue-limit"
            type="number"
            min={MIN_GITHUB_QUEUE_LIMIT}
            max={MAX_GITHUB_QUEUE_LIMIT}
            step={1}
            className="input settings-queue-limit-input"
            value={queueLimitInput}
            onChange={(e) => {
              setQueueLimitInput(e.target.value);
              setSaved(false);
              setValidationError(null);
            }}
          />
          <p className="field-hint">
            Max open issues and PRs fetched per sync (10–200, default 50).
          </p>
        </div>
      </section>

      <section className="card settings-section">
        <div className="settings-section-header">
          <h2 className="settings-section-title">CI Auto-Remediation</h2>
          <p className="field-hint">
            Automatically wake the primary agent on failing PR checks with bounded retries before
            escalating to Needs You.
          </p>
        </div>

        <label className="checkbox-row">
          <input
            id="settings-ci-auto-fix-enabled"
            type="checkbox"
            checked={ciAutoFixEnabled}
            onChange={(e) => {
              setCiAutoFixEnabled(e.target.checked);
              setSaved(false);
              setValidationError(null);
            }}
          />
          <span>
            <strong>Auto-fix failing CI</strong>
            <span className="field-hint" style={{ display: 'block' }}>
              Off by default. Retries are skipped on external PRs, done tasks, active workflows, or
              when the task budget ceiling is reached, and escalate to Needs You once attempts are
              exhausted.
            </span>
          </span>
        </label>

        <div className="field">
          <label className="field-label" htmlFor="settings-ci-auto-fix-max-attempts">
            Max auto-fix attempts
          </label>
          <input
            id="settings-ci-auto-fix-max-attempts"
            type="number"
            min={MIN_CI_AUTO_FIX_MAX_ATTEMPTS}
            max={MAX_CI_AUTO_FIX_MAX_ATTEMPTS}
            step={1}
            className="input settings-queue-limit-input"
            value={ciAutoFixMaxAttemptsInput}
            onChange={(e) => {
              setCiAutoFixMaxAttemptsInput(e.target.value);
              setSaved(false);
              setValidationError(null);
            }}
          />
          <p className="field-hint">
            Bounded retries before escalating to Needs You (1–5, default 2). Resets automatically
            when CI passes.
          </p>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="settings-ci-log-command">
            Custom CI log command <span className="field-hint">(optional)</span>
          </label>
          <input
            id="settings-ci-log-command"
            type="text"
            className="input input-mono"
            placeholder="e.g. ./scripts/fetch-sps-logs.sh"
            value={ciLogCommand}
            onChange={(e) => {
              setCiLogCommand(e.target.value);
              setSaved(false);
              setValidationError(null);
            }}
          />
          <p className="field-hint">
            Optional shell hook for IBM SPS, Tekton, or custom CI providers (30s timeout).
            Receives <code>OWLERY_CI_CHECK_NAME</code>, <code>OWLERY_CI_DETAILS_URL</code>,{' '}
            <code>OWLERY_PR_NUMBER</code>, <code>OWLERY_PR_URL</code>, and{' '}
            <code>OWLERY_HEAD_SHA</code>.
          </p>
        </div>
      </section>

      {validationError && (
        <p className="settings-error" role="alert">
          {validationError}
        </p>
      )}

      <div className="settings-actions">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={saving || (!isDirty && !saved)}
        >
          {saving && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
        {saved && !isDirty && (
          <span className="settings-saved-badge" role="status">
            <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            Saved
          </span>
        )}
      </div>
    </form>

      {resetSummary && (
        <div className="settings-reset-banner" role="status">
          <Check size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
          <span>{resetSummary}</span>
        </div>
      )}

      <section className="settings-danger-zone" aria-labelledby="settings-danger-zone-title">
        <div className="settings-danger-header">
          <h2 id="settings-danger-zone-title" className="settings-danger-title">
            <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Danger Zone
          </h2>
          <p className="field-hint">
            Irreversible SQLite database actions for <strong>{project.name}</strong>. Your
            workspace files at <code>{project.path}</code> are never modified.
          </p>
        </div>

        <div className="settings-danger-row">
          <div className="settings-danger-info">
            <div className="settings-danger-row-title">Reset project data</div>
            <p className="field-hint">
              Cleans up this project&apos;s SQLite records (tasks, chat messages, runs, approvals,
              memories, and agent sessions) so you can start from scratch without removing the
              project or touching files on disk.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => openDangerModal('reset')}
          >
            <RotateCcw size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Reset project…
          </button>
        </div>

        <div className="settings-danger-row">
          <div className="settings-danger-info">
            <div className="settings-danger-row-title">Delete this project</div>
            <p className="field-hint">
              Permanently deletes this project and all of its SQLite database records without
              touching files on disk.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => openDangerModal('delete')}
          >
            <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            Delete project…
          </button>
        </div>
      </section>

      {dangerAction && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              closeDangerModal();
            }
          }}
        >
          <form
            ref={dangerModalRef}
            className="modal-card settings-danger-modal settings-danger-modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-danger-modal-title"
            onSubmit={(e) => void handleDangerConfirm(e)}
          >
            <div className="modal-header">
              <h3 id="settings-danger-modal-title" className="settings-danger-title">
                <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                {dangerAction === 'reset'
                  ? `Reset "${project.name}"?`
                  : `Delete "${project.name}"?`}
              </h3>
              <button
                type="button"
                className="btn-icon"
                onClick={closeDangerModal}
                aria-label="Close confirmation dialog"
                disabled={dangerSubmitting}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
              </button>
            </div>

            <div className="modal-body settings-danger-modal-form">
              <p className="field-hint">
                {dangerAction === 'reset'
                  ? 'This will cancel any active runs, remove task git worktrees, and wipe the following records from owlery.sqlite:'
                  : 'This will cancel any active runs, remove task git worktrees, and permanently remove this project and all its records from owlery.sqlite:'}
              </p>

              <ul className="settings-danger-confirm-list">
                <li>Tasks, task workflows, and task sessions</li>
                <li>Chat messages and run history</li>
                <li>Pending approvals and project memories</li>
                {dangerAction === 'delete' && <li>The project entry, agents, and saved workflows</li>}
              </ul>

              <p className="field-hint">
                Main workspace files at <code>{project.path}</code> will not be deleted or modified.
              </p>

              {dangerAction === 'reset' && (
                <label className="settings-danger-checkbox">
                  <input
                    type="checkbox"
                    checked={includeAgentsAndWorkflows}
                    onChange={(e) => setIncludeAgentsAndWorkflows(e.target.checked)}
                    disabled={dangerSubmitting}
                  />
                  <span>
                    <strong>Also remove configured agents and saved workflows</strong>
                    <span className="field-hint">
                      Leave unchecked to keep your agent team and workflow templates while resetting
                      their sessions and history.
                    </span>
                  </span>
                </label>
              )}

              <div className="field">
                <label className="field-label" htmlFor="settings-danger-confirm-input">
                  Type <code>{project.name}</code> to confirm
                </label>
                <input
                  id="settings-danger-confirm-input"
                  type="text"
                  className="input"
                  autoComplete="off"
                  autoFocus
                  placeholder={project.name}
                  value={confirmInput}
                  onChange={(e) => setConfirmInput(e.target.value)}
                  disabled={dangerSubmitting}
                />
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={closeDangerModal}
                disabled={dangerSubmitting}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-danger"
                disabled={!confirmMatches || dangerSubmitting}
              >
                {dangerSubmitting && (
                  <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                )}
                {dangerSubmitting
                  ? dangerAction === 'reset'
                    ? 'Resetting…'
                    : 'Deleting…'
                  : dangerAction === 'reset'
                    ? 'Reset project data'
                    : 'Delete project'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
