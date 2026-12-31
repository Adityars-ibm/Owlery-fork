import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import {
  attachTaskWorkflow,
  createTask,
  postMessage,
  type Agent,
  type Message,
  type Task,
  type TaskWorkflow,
  type Workflow,
  type WorkflowStepGate,
} from '../../api';
import { BobcoinIcon, ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import { SelectDropdown } from '../../ui/SelectDropdown';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import {
  makeDraftStep,
  type DraftWorkflowStep,
  type NewTaskWorkflowMode,
} from '../../utils/appHelpers';
import { findMissingWorkflowAgents } from '../workflows/workflowTemplates';

export interface NewTaskModalProps {
  open: boolean;
  projectId: string | null;
  agents: Agent[];
  workflows: Workflow[];
  onClose: () => void;
  onTaskCreated: (task: Task) => void;
  onTaskWorkflowAttached: (
    projectId: string,
    taskId: string,
    workflow: TaskWorkflow,
    shouldRefreshWorkflows: boolean
  ) => void;
  onInitialPromptPosted: (projectId: string, message: Message) => void;
  reportError: (err: unknown) => void;
}

export function NewTaskModal({
  open,
  projectId,
  agents,
  workflows,
  onClose,
  onTaskCreated,
  onTaskWorkflowAttached,
  onInitialPromptPosted,
  reportError,
}: NewTaskModalProps) {
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [showTaskScope, setShowTaskScope] = useState(false);
  const [taskScope, setTaskScope] = useState('');
  const [taskInitialPrompt, setTaskInitialPrompt] = useState('');
  const [taskCreateWorktree, setTaskCreateWorktree] = useState(false);
  const [taskWorkflowMode, setTaskWorkflowMode] = useState<NewTaskWorkflowMode>('none');
  const [taskAutoStartWorkflow, setTaskAutoStartWorkflow] = useState(false);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState('');
  const [customWfSteps, setCustomWfSteps] = useState<DraftWorkflowStep[]>([]);
  const [customWfMaxLoops, setCustomWfMaxLoops] = useState('2');
  const [customWfMaxCost, setCustomWfMaxCost] = useState('');
  const [customWfSaveAsTemplate, setCustomWfSaveAsTemplate] = useState(false);
  const [customWfName, setCustomWfName] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);

  const resetNewTaskWorkflowFields = useCallback(() => {
    setShowTaskScope(false);
    setTaskScope('');
    setTaskWorkflowMode('none');
    setTaskAutoStartWorkflow(false);
    setSelectedWorkflowId('');
    setCustomWfSteps([]);
    setCustomWfMaxLoops('2');
    setCustomWfMaxCost('');
    setCustomWfSaveAsTemplate(false);
    setCustomWfName('');
  }, []);

  const resetAllFields = useCallback(() => {
    setTaskTitle('');
    setTaskDesc('');
    setTaskInitialPrompt('');
    setTaskCreateWorktree(false);
    resetNewTaskWorkflowFields();
  }, [resetNewTaskWorkflowFields]);

  useEffect(() => {
    if (open) {
      resetAllFields();
    }
  }, [open, resetAllFields]);

  const handleClose = useCallback(() => {
    resetAllFields();
    onClose();
  }, [resetAllFields, onClose]);

  const handleTaskWorkflowModeChange = (mode: NewTaskWorkflowMode) => {
    setTaskWorkflowMode(mode);
    if (mode === 'saved' && !selectedWorkflowId && workflows.length > 0) {
      setSelectedWorkflowId(workflows[0].id);
    }
    if (mode === 'custom' && customWfSteps.length === 0) {
      const defaultAgent = agents[0]?.name ?? '';
      setCustomWfSteps([makeDraftStep(defaultAgent, 'auto', '')]);
    }
  };

  const handleAddCustomStep = () => {
    const defaultAgent = agents[0]?.name ?? '';
    setCustomWfSteps((prev) => [...prev, makeDraftStep(defaultAgent, 'auto', '')]);
  };

  const handleRemoveCustomStep = (stepId: string) => {
    setCustomWfSteps((prev) => prev.filter((s) => s.id !== stepId));
  };

  const handleMoveCustomStep = (idx: number, dir: -1 | 1) => {
    setCustomWfSteps((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = prev.slice();
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const handleUpdateCustomStep = (
    stepId: string,
    patch: Partial<Pick<DraftWorkflowStep, 'agent' | 'gate' | 'instruction'>>
  ) => {
    setCustomWfSteps((prev) =>
      prev.map((s) => (s.id === stepId ? { ...s, ...patch } : s))
    );
  };

  const newTaskModalRef = useModalFocusTrap<HTMLFormElement>({
    active: open && Boolean(projectId),
    onClose: () => {
      if (!creatingTask) handleClose();
    },
    closeOnEscape: !creatingTask,
  });

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!projectId) return;
    const title = taskTitle.trim();
    if (!title || creatingTask) return;

    const wfMode = taskWorkflowMode;
    const chosenWorkflowId = selectedWorkflowId;
    const trimmedPrompt = taskInitialPrompt.trim();
    const trimmedScope = taskScope.trim();
    const validCustomSteps = customWfSteps
      .map((s) => ({
        agent: s.agent.trim(),
        gate: s.gate,
        instruction: s.instruction.trim() || undefined,
      }))
      .filter((s) => s.agent.length > 0);
    const parsedMaxLoops = Number.parseInt(customWfMaxLoops, 10);
    const maxLoops = Number.isFinite(parsedMaxLoops) && parsedMaxLoops >= 0 ? parsedMaxLoops : 2;
    const trimmedMaxCost = customWfMaxCost.trim();
    const parsedMaxCost = trimmedMaxCost ? Number.parseFloat(trimmedMaxCost) : NaN;
    const maxCostUsd =
      trimmedMaxCost && Number.isFinite(parsedMaxCost) && parsedMaxCost > 0
        ? parsedMaxCost
        : null;
    const saveAsTemplate = customWfSaveAsTemplate;
    const wfName = customWfName.trim() || `${title} workflow`;

    if (wfMode === 'saved' && !chosenWorkflowId) {
      reportError('Please select a saved workflow or switch to None / Custom.');
      return;
    }
    if (wfMode === 'custom') {
      if (validCustomSteps.length === 0) {
        reportError('Add at least one workflow step with an agent.');
        return;
      }
      if (saveAsTemplate && !customWfName.trim()) {
        reportError('Enter a name to save this workflow as a shared project workflow.');
        return;
      }
    }

    const targetProjectId = projectId;
    const autoStart = taskAutoStartWorkflow;

    setCreatingTask(true);
    try {
      const created = await createTask(targetProjectId, {
        title,
        description: taskDesc.trim() || undefined,
        scope: trimmedScope,
        createWorktree: taskCreateWorktree,
      });
      onTaskCreated(created);
      handleClose();

      if (wfMode === 'saved') {
        try {
          const wf = await attachTaskWorkflow(created.id, {
            workflow_id: chosenWorkflowId,
            auto_start: autoStart,
            initial_prompt: autoStart && trimmedPrompt ? trimmedPrompt : undefined,
          });
          onTaskWorkflowAttached(targetProjectId, created.id, wf, false);
        } catch (wfErr) {
          reportError(wfErr);
        }
      } else if (wfMode === 'custom') {
        try {
          const wf = await attachTaskWorkflow(created.id, {
            name: wfName,
            max_loops: maxLoops,
            max_cost_usd: maxCostUsd,
            steps: validCustomSteps,
            save_as_template: saveAsTemplate,
            auto_start: autoStart,
            initial_prompt: autoStart && trimmedPrompt ? trimmedPrompt : undefined,
          });
          onTaskWorkflowAttached(targetProjectId, created.id, wf, saveAsTemplate);
        } catch (wfErr) {
          reportError(wfErr);
        }
      } else if (trimmedPrompt) {
        try {
          const posted = await postMessage(targetProjectId, {
            task_id: created.id,
            body: trimmedPrompt,
          });
          onInitialPromptPosted(targetProjectId, posted);
        } catch (promptErr) {
          reportError(promptErr);
        }
      }
    } catch (err) {
      reportError(err);
    } finally {
      setCreatingTask(false);
    }
  };

  const selectedSavedWorkflow = useMemo(
    () => workflows.find((w) => w.id === selectedWorkflowId) ?? null,
    [workflows, selectedWorkflowId]
  );

  const selectedSavedWorkflowMissingAgents = useMemo(() => {
    if (!selectedSavedWorkflow) return [];
    return findMissingWorkflowAgents(selectedSavedWorkflow.steps, agents);
  }, [selectedSavedWorkflow, agents]);

  const customWorkflowValidStepCount = useMemo(
    () => customWfSteps.filter((s) => s.agent.trim().length > 0).length,
    [customWfSteps]
  );

  const canSubmitNewTask =
    Boolean(taskTitle.trim()) &&
    !creatingTask &&
    (taskWorkflowMode === 'none' ||
      (taskWorkflowMode === 'saved' && Boolean(selectedSavedWorkflow)) ||
      (taskWorkflowMode === 'custom' &&
        customWorkflowValidStepCount > 0 &&
        (!customWfSaveAsTemplate || Boolean(customWfName.trim()))));

  if (!open || !projectId) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-task-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !creatingTask) {
          handleClose();
        }
      }}
    >
      <form
        ref={newTaskModalRef}
        className={`modal-card${taskWorkflowMode === 'custom' ? ' wide' : ''}`}
        onSubmit={(e) => void handleCreateTask(e)}
      >
        <div className="modal-header">
          <h2 className="modal-title" id="new-task-title">
            New Task Room
          </h2>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close modal"
            disabled={creatingTask}
            onClick={handleClose}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>
        <div className="modal-body">
          <div className="field">
            <label className="field-label" htmlFor="new-task-name">
              Title
            </label>
            <input
              id="new-task-name"
              className="input"
              placeholder="e.g. Add webhook retry backoff"
              value={taskTitle}
              onChange={(e) => setTaskTitle(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="new-task-desc">
              Description <span className="field-hint">(optional)</span>
            </label>
            <textarea
              id="new-task-desc"
              className="textarea"
              placeholder="Acceptance criteria, context, or links..."
              value={taskDesc}
              onChange={(e) => setTaskDesc(e.target.value)}
            />
          </div>

          {/* Collapsible Task Scope */}
          <div className="field">
            <button
              type="button"
              className="btn btn-sm btn-ghost new-task-scope-toggle"
              aria-expanded={showTaskScope}
              onClick={() => setShowTaskScope((v) => !v)}
            >
              {showTaskScope ? (
                <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              ) : (
                <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Task Scope (optional)
              {taskScope.trim() && !showTaskScope && (
                <span className="badge badge-info new-task-scope-badge">
                  Set
                </span>
              )}
            </button>
            {showTaskScope && (
              <>
                <textarea
                  id="new-task-scope"
                  className="textarea"
                  placeholder="Boundaries, target files, non-goals, or acceptance constraints injected into every agent prompt..."
                  value={taskScope}
                  onChange={(e) => setTaskScope(e.target.value)}
                />
                <span className="field-hint">
                  Injected into agent prompts under &ldquo;Task Scope&rdquo; for this room.
                </span>
              </>
            )}
          </div>

          {/* Workflow Selector */}
          <div className="field">
            <span className="field-label">
              Workflow <span className="field-hint">(optional)</span>
            </span>
            <div className="new-task-wf-modes">
              {(
                [
                  ['none', 'None (Free-form)'],
                  ['saved', 'Saved Workflow'],
                  ['custom', 'Custom Row'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`btn btn-sm${taskWorkflowMode === mode ? ' btn-active-toggle' : ''}`}
                  onClick={() => handleTaskWorkflowModeChange(mode)}
                >
                  {label}
                </button>
              ))}
            </div>

            {taskWorkflowMode === 'saved' && (
              <div className="new-task-wf-saved">
                {workflows.length === 0 ? (
                  <div className="field-hint">
                    No saved workflows yet. Create one in the Workflows view or pick Custom Row.
                  </div>
                ) : (
                  <>
                    <SelectDropdown
                      ariaLabel="Select saved workflow"
                      value={selectedWorkflowId}
                      options={workflows.map((wf) => ({
                        value: wf.id,
                        label: wf.name,
                        hint: `${wf.steps.length} ${wf.steps.length === 1 ? 'step' : 'steps'}`,
                      }))}
                      onChange={(nextId) => setSelectedWorkflowId(nextId)}
                    />
                    {selectedSavedWorkflow && (
                      <div className="new-task-wf-preview">
                        <div className="new-task-wf-preview-steps">
                          {selectedSavedWorkflow.steps.map((step, idx) => (
                            <span
                              key={`${step.agent}-${idx}`}
                              className="new-task-wf-preview-step"
                            >
                              <span className="mention-chip">
                                @{step.agent}
                                {step.gate === 'approval' ? ' · Needs You' : ''}
                              </span>
                              {idx < selectedSavedWorkflow.steps.length - 1 && (
                                <ArrowRight
                                  size={ICON_SIZE.xs}
                                  strokeWidth={ICON_STROKE}
                                  className="new-task-wf-arrow"
                                />
                              )}
                            </span>
                          ))}
                        </div>
                        <div className="field-hint">
                          {`Max loops: ${selectedSavedWorkflow.max_loops}`}
                          {selectedSavedWorkflow.max_cost_usd !== null ? (
                            <>
                              {' · Budget: '}
                              <span className="bobcoin-amount">
                                <BobcoinIcon size={ICON_SIZE.xs} />
                                {selectedSavedWorkflow.max_cost_usd.toFixed(2)}
                              </span>
                            </>
                          ) : null}
                        </div>
                        {selectedSavedWorkflowMissingAgents.length > 0 && (
                          <div className="new-task-wf-warning">
                            <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                            <span>
                              Missing agents:{' '}
                              {selectedSavedWorkflowMissingAgents.map((n) => `@${n}`).join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {taskWorkflowMode === 'custom' && (
              <div className="new-task-wf-custom">
                <div className="new-task-wf-steps">
                  {customWfSteps.map((step, idx) => (
                    <div key={step.id} className="new-task-wf-step-row">
                      <span className="badge badge-mono new-task-wf-step-num">
                        {idx + 1}
                      </span>
                      <SelectDropdown
                        ariaLabel={`Step ${idx + 1} agent`}
                        value={step.agent}
                        placeholder="Select agent…"
                        options={[
                          { value: '', label: 'Select agent…' },
                          ...agents.map((a) => ({ value: a.name, label: `@${a.name}` })),
                        ]}
                        onChange={(nextAgent) =>
                          handleUpdateCustomStep(step.id, { agent: nextAgent })
                        }
                      />
                      <SelectDropdown
                        ariaLabel={`Step ${idx + 1} gate`}
                        value={step.gate}
                        options={[
                          { value: 'auto', label: 'Auto' },
                          { value: 'approval', label: 'Needs You' },
                        ]}
                        onChange={(nextGate) =>
                          handleUpdateCustomStep(step.id, {
                            gate: nextGate as WorkflowStepGate,
                          })
                        }
                      />
                      <div className="new-task-wf-step-actions">
                        <button
                          type="button"
                          className="btn-icon"
                          title="Move step up"
                          aria-label={`Move step ${idx + 1} up`}
                          disabled={idx === 0}
                          onClick={() => handleMoveCustomStep(idx, -1)}
                        >
                          <ArrowUp size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon"
                          title="Move step down"
                          aria-label={`Move step ${idx + 1} down`}
                          disabled={idx === customWfSteps.length - 1}
                          onClick={() => handleMoveCustomStep(idx, 1)}
                        >
                          <ArrowDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                        <button
                          type="button"
                          className="btn-icon danger"
                          title="Remove step"
                          aria-label={`Remove step ${idx + 1}`}
                          disabled={customWfSteps.length <= 1}
                          onClick={() => handleRemoveCustomStep(step.id)}
                        >
                          <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                        </button>
                      </div>
                      <input
                        type="text"
                        className="input new-task-wf-step-instruction"
                        placeholder="Optional step instruction..."
                        aria-label={`Step ${idx + 1} instruction`}
                        value={step.instruction}
                        onChange={(e) =>
                          handleUpdateCustomStep(step.id, { instruction: e.target.value })
                        }
                      />
                    </div>
                  ))}
                </div>

                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={handleAddCustomStep}
                  >
                    <Plus size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    Add step
                  </button>
                </div>

                <div className="new-task-wf-custom-footer">
                  <div className="field">
                    <label className="field-label" htmlFor="custom-wf-loops">
                      Max loops
                    </label>
                    <input
                      id="custom-wf-loops"
                      type="number"
                      min={0}
                      step={1}
                      className="input"
                      value={customWfMaxLoops}
                      onChange={(e) => setCustomWfMaxLoops(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor="custom-wf-cost">
                      Max cost (Bobcoins)
                    </label>
                    <input
                      id="custom-wf-cost"
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="None"
                      className="input"
                      value={customWfMaxCost}
                      onChange={(e) => setCustomWfMaxCost(e.target.value)}
                    />
                  </div>
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={customWfSaveAsTemplate}
                    onChange={(e) => setCustomWfSaveAsTemplate(e.target.checked)}
                  />
                  <span>Save as shared project workflow</span>
                </label>
                {customWfSaveAsTemplate && (
                  <input
                    type="text"
                    className="input"
                    placeholder="Shared workflow name (e.g. Docs Review Pipeline)"
                    aria-label="Shared workflow name"
                    value={customWfName}
                    onChange={(e) => setCustomWfName(e.target.value)}
                    required
                  />
                )}
              </div>
            )}
          </div>

          <div className="field">
            <label className="field-label" htmlFor="new-task-prompt">
              Initial prompt <span className="field-hint">(optional)</span>
            </label>
            <textarea
              id="new-task-prompt"
              className="textarea new-task-prompt-textarea"
              placeholder={
                taskWorkflowMode === 'none'
                  ? 'e.g. Implement retry backoff with tests...'
                  : 'Optional kickoff prompt passed directly to the workflow start...'
              }
              value={taskInitialPrompt}
              onChange={(e) => setTaskInitialPrompt(e.target.value)}
            />
            <span className="field-hint">
              {taskWorkflowMode === 'none'
                ? "Posted straight to the new task's Chat after creation."
                : taskAutoStartWorkflow
                  ? 'Passed directly into the workflow start.'
                  : 'Saved as a kickoff note only when "Start workflow immediately" is checked.'}
            </span>
          </div>
          {taskWorkflowMode !== 'none' && (
            <div className="field">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={taskAutoStartWorkflow}
                  onChange={(e) => setTaskAutoStartWorkflow(e.target.checked)}
                />
                <span>Start workflow immediately</span>
              </label>
              {!taskAutoStartWorkflow && (
                <span className="field-hint">
                  Workflow attaches in idle state so you can add details or scope in the Task Room, then click Start when ready.
                </span>
              )}
              {taskAutoStartWorkflow &&
                !taskDesc.trim() &&
                !taskScope.trim() &&
                !taskInitialPrompt.trim() && (
                  <div className="wf-missing-warning">
                    No description, scope, or kickoff prompt provided — the first agent will only see the task title.
                  </div>
                )}
            </div>
          )}
          <div className="field">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={taskCreateWorktree}
                onChange={(e) => setTaskCreateWorktree(e.target.checked)}
              />
              <span>Create isolated git worktree</span>
            </label>
            <span className="field-hint">
              Engineer lazily creates a worktree when coding.
            </span>
          </div>
        </div>
        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleClose}
            disabled={creatingTask}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!canSubmitNewTask}
          >
            {creatingTask ? (
              <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            )}
            {creatingTask
              ? 'Creating...'
              : taskWorkflowMode !== 'none' && taskAutoStartWorkflow
                ? 'Create & Start'
                : 'Create Task'}
          </button>
        </div>
      </form>
    </div>
  );
}
