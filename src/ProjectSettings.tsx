import { useEffect, useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { updateProject, type Project } from './api';
import { ICON_SIZE, ICON_STROKE } from './icons';

interface ProjectSettingsProps {
  project: Project;
  onProjectUpdated: (project: Project) => void;
  onError: (err: unknown) => void;
}

type IssuesRepoMode = 'same' | 'custom';

export function ProjectSettings({
  project,
  onProjectUpdated,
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
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setName(project.name);
    setDescription(project.description);
    setIssuesRepoMode(project.github_issues_repo ? 'custom' : 'same');
    setCustomIssuesRepo(project.github_issues_repo ?? '');
    setValidationError(null);
    setSaved(false);
  }, [project.id, project.name, project.description, project.github_issues_repo]);

  const isDirty =
    name.trim() !== project.name ||
    description.trim() !== project.description ||
    (issuesRepoMode === 'same'
      ? Boolean(project.github_issues_repo)
      : customIssuesRepo.trim() !== (project.github_issues_repo ?? ''));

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

    setSaving(true);
    try {
      const updated = await updateProject(project.id, {
        name: trimmedName,
        description: description.trim(),
        github_issues_repo: nextIssuesRepo,
      });
      setCustomIssuesRepo(updated.github_issues_repo ?? '');
      setIssuesRepoMode(updated.github_issues_repo ? 'custom' : 'same');
      setSaved(true);
      onProjectUpdated(updated);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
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
  );
}
