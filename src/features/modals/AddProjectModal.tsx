import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import {
  browseFolders,
  createAgent,
  createProject,
  createWorkflow,
  pickFolder,
  type BrowseFolderEntry,
  type Project,
} from '../../api';
import { AGENT_TEMPLATES } from '../workspace/agentTemplates';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import { folderBasename } from '../../utils/appHelpers';
import { WORKFLOW_TEMPLATES } from '../workflows/workflowTemplates';

export interface AddProjectModalProps {
  open: boolean;
  nativeFolderPickerEnabled: boolean;
  onClose: () => void;
  onProjectCreated: (project: Project) => void;
  onRefreshAgents: (projectId: string) => void;
  onRefreshWorkflows: (projectId: string) => void;
  reportError: (err: unknown) => void;
}

export function AddProjectModal({
  open,
  nativeFolderPickerEnabled,
  onClose,
  onProjectCreated,
  onRefreshAgents,
  onRefreshWorkflows,
  reportError,
}: AddProjectModalProps) {
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [includeStarterTeam, setIncludeStarterTeam] = useState(true);
  const [creatingProject, setCreatingProject] = useState(false);

  const [pickingFolder, setPickingFolder] = useState(false);
  const [showFolderFinder, setShowFolderFinder] = useState(false);
  const [finderPath, setFinderPath] = useState('');
  const [finderParent, setFinderParent] = useState<string | null>(null);
  const [finderQuery, setFinderQuery] = useState('');
  const [finderDirs, setFinderDirs] = useState<BrowseFolderEntry[]>([]);
  const [finderLoading, setFinderLoading] = useState(false);
  const [finderError, setFinderError] = useState<string | null>(null);

  const browseReqIdRef = useRef(0);
  const finderQueryDirtyRef = useRef(false);

  const resetFolderFinder = useCallback(() => {
    browseReqIdRef.current += 1;
    finderQueryDirtyRef.current = false;
    setShowFolderFinder(false);
    setPickingFolder(false);
    setFinderPath('');
    setFinderParent(null);
    setFinderQuery('');
    setFinderDirs([]);
    setFinderLoading(false);
    setFinderError(null);
  }, []);

  const handleClose = useCallback(() => {
    resetFolderFinder();
    onClose();
  }, [resetFolderFinder, onClose]);

  const applyPickedFolder = useCallback((selectedPath: string) => {
    setProjPath(selectedPath);
    setProjName((prev) => (prev.trim() ? prev : folderBasename(selectedPath)));
  }, []);

  const loadFolderBrowse = useCallback(async (targetPath?: string, query?: string) => {
    const reqId = ++browseReqIdRef.current;
    setFinderLoading(true);
    setFinderError(null);
    try {
      const result = await browseFolders(targetPath, query);
      if (browseReqIdRef.current !== reqId) return;
      setFinderPath(result.path);
      setFinderParent(result.parent);
      setFinderDirs(result.dirs);
    } catch (err) {
      if (browseReqIdRef.current !== reqId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setFinderError(msg);
    } finally {
      if (browseReqIdRef.current === reqId) {
        setFinderLoading(false);
      }
    }
  }, []);

  const handleToggleFolderFinder = () => {
    if (showFolderFinder) {
      setShowFolderFinder(false);
      return;
    }
    finderQueryDirtyRef.current = false;
    setShowFolderFinder(true);
    setFinderQuery('');
    void loadFolderBrowse(projPath.trim() || undefined, '');
  };

  const handlePickNativeFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    setFinderError(null);
    try {
      const result = await pickFolder();
      if (!result.cancelled && result.path) {
        applyPickedFolder(result.path);
        setShowFolderFinder(false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (showFolderFinder) {
        setFinderError(msg);
      } else {
        reportError(err);
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleFinderQueryChange = (value: string) => {
    finderQueryDirtyRef.current = true;
    setFinderQuery(value);
  };

  useEffect(() => {
    if (!showFolderFinder || !finderPath || !finderQueryDirtyRef.current) return;
    const id = window.setTimeout(() => {
      void loadFolderBrowse(finderPath, finderQuery);
    }, 150);
    return () => window.clearTimeout(id);
  }, [showFolderFinder, finderPath, finderQuery, loadFolderBrowse]);

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    const name = projName.trim();
    const path = projPath.trim();
    if (!name || !path) return;

    const shouldCreateStarters = includeStarterTeam;
    setCreatingProject(true);
    try {
      const created = await createProject({
        name,
        path,
        description: projDesc.trim() || undefined,
      });
      onProjectCreated(created);
      setProjName('');
      setProjPath('');
      setProjDesc('');
      setIncludeStarterTeam(true);
      handleClose();

      if (shouldCreateStarters) {
        try {
          for (const tpl of AGENT_TEMPLATES) {
            await createAgent(created.id, {
              name: tpl.name,
              role_prompt: tpl.role_prompt,
              subscriptions: [...tpl.subscriptions],
              max_turns: tpl.max_turns,
              max_cost_usd: tpl.max_cost_usd,
              allow_mcp: tpl.allow_mcp,
            });
          }
          onRefreshAgents(created.id);
        } catch (starterErr) {
          onRefreshAgents(created.id);
          reportError(starterErr);
        }
        try {
          for (const wfTpl of WORKFLOW_TEMPLATES) {
            await createWorkflow(created.id, {
              name: wfTpl.name,
              description: wfTpl.description,
              max_loops: wfTpl.max_loops,
              max_cost_usd: wfTpl.max_cost_usd,
              steps: wfTpl.steps.map((s) => ({ ...s })),
            });
          }
          onRefreshWorkflows(created.id);
        } catch (wfStarterErr) {
          onRefreshWorkflows(created.id);
          reportError(wfStarterErr);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingProject(false);
    }
  };

  const addProjectModalRef = useModalFocusTrap<HTMLFormElement>({
    active: open,
    onClose: () => {
      if (!creatingProject) handleClose();
    },
    closeOnEscape: !creatingProject,
  });

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-project-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !creatingProject) {
          handleClose();
        }
      }}
    >
      <form
        ref={addProjectModalRef}
        className={`modal-card${showFolderFinder ? ' wide' : ''}`}
        onSubmit={(e) => void handleCreateProject(e)}
      >
        <div className="modal-header">
          <h2 className="modal-title" id="add-project-title">
            Add Project
          </h2>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close modal"
            disabled={creatingProject}
            onClick={handleClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>
        <div className="modal-body">
          <div className="field">
            <label className="field-label" htmlFor="project-name">
              Project Name
            </label>
            <input
              id="project-name"
              className="input"
              placeholder="e.g. Acme API"
              value={projName}
              onChange={(e) => setProjName(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="project-path">
              Local Folder Path
            </label>
            <div className="path-input-row">
              <input
                id="project-path"
                className="input input-mono"
                placeholder="/Users/you/projects/acme-api"
                value={projPath}
                onChange={(e) => setProjPath(e.target.value)}
                required
              />
              {nativeFolderPickerEnabled && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handlePickNativeFolder()}
                  disabled={pickingFolder || creatingProject}
                  title="Choose folder with native Finder dialog"
                >
                  {pickingFolder ? (
                    <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <FolderOpen size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                  )}
                  Finder
                </button>
              )}
              <button
                type="button"
                className={`btn${showFolderFinder ? ' btn-active-toggle' : ''}`}
                onClick={handleToggleFolderFinder}
                disabled={creatingProject}
                aria-expanded={showFolderFinder}
                title="Browse local folders inline"
              >
                <FolderSearch size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                Browse
              </button>
            </div>

            {showFolderFinder && (
              <div className="folder-finder">
                <div className="folder-finder-bar">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={finderParent === null || finderLoading}
                    onClick={() => {
                      if (finderParent !== null) {
                        finderQueryDirtyRef.current = false;
                        setFinderQuery('');
                        void loadFolderBrowse(finderParent, '');
                      }
                    }}
                    title="Go to parent directory"
                  >
                    <ArrowUp size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Up
                  </button>
                  <span className="folder-finder-path" title={finderPath}>
                    {finderPath || 'Loading...'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!finderPath || finderLoading}
                    onClick={() => {
                      applyPickedFolder(finderPath);
                      setShowFolderFinder(false);
                    }}
                  >
                    <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Use this folder
                  </button>
                </div>

                <div className="folder-finder-filter">
                  <Search
                    size={ICON_SIZE.sm}
                    strokeWidth={ICON_STROKE}
                    className="folder-finder-filter-icon"
                  />
                  <input
                    type="text"
                    className="input input-mono folder-finder-filter-input"
                    placeholder="Filter subfolders..."
                    aria-label="Filter subfolders"
                    value={finderQuery}
                    onChange={(e) => handleFinderQueryChange(e.target.value)}
                  />
                </div>

                {finderError && (
                  <div className="folder-finder-error" role="alert">
                    <AlertCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                    <span>{finderError}</span>
                  </div>
                )}

                <div className="folder-finder-list">
                  {finderLoading && finderDirs.length === 0 ? (
                    <div className="folder-finder-empty">
                      <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
                      Loading folders...
                    </div>
                  ) : finderDirs.length === 0 ? (
                    <div className="folder-finder-empty">
                      {finderQuery.trim()
                        ? 'No matching subfolders.'
                        : 'No subfolders in this directory.'}
                    </div>
                  ) : (
                    finderDirs.map((dir) => (
                      <div key={dir.path} className="folder-row">
                        <button
                          type="button"
                          className="folder-row-nav"
                          onClick={() => {
                            finderQueryDirtyRef.current = false;
                            setFinderQuery('');
                            void loadFolderBrowse(dir.path, '');
                          }}
                          title={`Open ${dir.path}`}
                        >
                          <Folder
                            size={ICON_SIZE.sm}
                            strokeWidth={ICON_STROKE}
                            className="folder-row-icon"
                          />
                          <span className="folder-row-name">{dir.name}</span>
                          {dir.isGitRepo && <span className="folder-git-badge">git</span>}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm folder-select-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            applyPickedFolder(dir.path);
                            setShowFolderFinder(false);
                          }}
                        >
                          Select
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            <span className="field-hint">Absolute path passed to Bob CLI as --workspace.</span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="project-desc">
              Description <span className="field-hint">(optional)</span>
            </label>
            <textarea
              id="project-desc"
              className="textarea"
              placeholder="Short summary of the repository and goals"
              value={projDesc}
              onChange={(e) => setProjDesc(e.target.value)}
            />
          </div>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={includeStarterTeam}
              onChange={(e) => setIncludeStarterTeam(e.target.checked)}
            />
            <span>Include starter team (Engineer, Reviewer)</span>
          </label>
        </div>
        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleClose}
            disabled={creatingProject}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={creatingProject || !projName.trim() || !projPath.trim()}
          >
            {creatingProject ? (
              <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <FolderPlus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            )}
            {creatingProject ? 'Creating...' : 'Create Project'}
          </button>
        </div>
      </form>
    </div>
  );
}
