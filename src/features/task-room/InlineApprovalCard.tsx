import { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Loader2,
  SkipForward,
  XCircle,
} from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from '../../ui/icons';
import type { Approval, Task } from '../../api';
import { Markdown } from '../../ui/Markdown';
import { getBudgetGuardrailStats, validateBudgetCeiling } from './guardrailUtils';
import { formatTimestamp } from './boardUtils';

export interface InlineApprovalCardProps {
  approval: Approval;
  taskCostUsd?: number;
  taskMaxCostUsd?: Task['max_cost_usd'];
  knownAgentNames: Set<string>;
  projectPath?: string;
  onDecideApproval?: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    note?: string,
    opts?: { new_max_cost_usd?: number; unlimited?: boolean },
    action?: 'skip' | 'dismiss'
  ) => Promise<void>;
  onError: (err: unknown) => void;
}

export function InlineApprovalCard({
  approval,
  taskCostUsd,
  taskMaxCostUsd,
  knownAgentNames,
  projectPath,
  onDecideApproval,
  onError,
}: InlineApprovalCardProps) {
  const [note, setNote] = useState('');
  const [ceiling, setCeiling] = useState<string | undefined>(undefined);
  const [isUnlimited, setIsUnlimited] = useState(false);
  const [decidingAction, setDecidingAction] = useState<
    'approved' | 'rejected' | 'skip' | 'dismiss' | null
  >(null);

  const isDeciding = decidingAction !== null;
  const hasNote = note.trim().length > 0;
  const requesterName = approval.agent_name.replace(/^@+/, '').trim();
  const isWorkflowProposal = approval.kind === 'workflow_proposal';
  const isWorkflowApproval = !isWorkflowProposal && approval.workflow_step_index != null;
  const isBudgetGuardrail = approval.kind === 'guardrail_budget';
  const isGuardrail = isBudgetGuardrail;
  const isStandardApproval = !isWorkflowApproval && !isWorkflowProposal && !isGuardrail;
  const isGitHubRequester = requesterName.toLowerCase() === 'github';
  const budgetStats = isBudgetGuardrail
    ? getBudgetGuardrailStats(
        approval.title,
        approval.brief,
        taskCostUsd,
        taskMaxCostUsd
      )
    : null;
  const ceilingValue = budgetStats ? (ceiling ?? budgetStats.defaultCeiling) : '';
  const budgetValidation = budgetStats
    ? validateBudgetCeiling(ceilingValue, isUnlimited, budgetStats.currentSpend)
    : { valid: true, parsed: undefined, error: null };

  const handleDecide = async (
    decision: 'approved' | 'rejected',
    action?: 'skip' | 'dismiss'
  ) => {
    if (!onDecideApproval || isDeciding) return;
    const isBudgetApprove = isBudgetGuardrail && decision === 'approved';
    if (isBudgetApprove && !budgetValidation.valid) {
      return;
    }

    const trimmedNote = note.trim();
    const opts = isBudgetApprove
      ? isUnlimited
        ? { unlimited: true }
        : budgetValidation.parsed !== undefined
          ? { new_max_cost_usd: budgetValidation.parsed }
          : undefined
      : undefined;
    setDecidingAction(action ?? decision);
    try {
      await onDecideApproval(approval.id, decision, trimmedNote || undefined, opts, action);
      setNote('');
    } catch (err) {
      onError(err);
    } finally {
      setDecidingAction(null);
    }
  };

  return (
    <div className="inline-approval-card">
      <div className="inline-approval-header">
        <div className="inline-approval-title-group">
          <span className="inline-approval-title">{approval.title}</span>
          <span className="mention-chip">@{requesterName}</span>
          {approval.next_agent && (
            <span className="inline-approval-meta">
              <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              <span>@{approval.next_agent.replace(/^@+/, '').trim()}</span>
            </span>
          )}
        </div>
        <span className="message-time">{formatTimestamp(approval.created_at)}</span>
      </div>

      {approval.brief && (
        <div className="inline-approval-brief">
          <Markdown
            content={approval.brief}
            knownAgentNames={knownAgentNames}
            projectPath={projectPath}
          />
        </div>
      )}

      {isBudgetGuardrail && budgetStats && (
        <div className="approval-guardrail-controls">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={isUnlimited}
              onChange={(e) => setIsUnlimited(e.target.checked)}
            />
            <span>Switch task budget to unlimited</span>
          </label>
          {!isUnlimited && (
            <div className="guardrail-ceiling-field">
              <input
                type="number"
                min={Math.max(0.01, budgetStats.currentSpend + 0.01).toFixed(2)}
                step="1"
                className={`input input-sm${!budgetValidation.valid ? ' is-invalid' : ''}`}
                placeholder={`Above ${budgetStats.currentSpend.toFixed(2)} Bobcoins`}
                aria-label={`New budget ceiling (Bobcoins) for ${approval.title}`}
                aria-invalid={!budgetValidation.valid}
                value={ceilingValue}
                onChange={(e) => setCeiling(e.target.value)}
              />
              {!budgetValidation.valid && budgetValidation.error && (
                <span className="guardrail-validation-error" role="alert">
                  {budgetValidation.error}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {isWorkflowProposal && (
        <div className="approval-handoff-inline">
          <span className="approval-handoff-label">
            On approve <ArrowRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
          </span>
          <span className="approval-handoff-prompt">
            Starts the proposed workflow immediately on this task.
          </span>
        </div>
      )}

      <div className="inline-approval-actions">
        <input
          type="text"
          className="input input-sm inline-approval-note"
          placeholder="Optional note or requested changes..."
          aria-label={`Decision note for ${approval.title}`}
          value={note}
          disabled={isDeciding || !onDecideApproval}
          onChange={(e) => setNote(e.target.value)}
        />
        <div className="inline-approval-btns">
          {isWorkflowApproval ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={isDeciding || !onDecideApproval}
                onClick={() => void handleDecide('rejected', 'dismiss')}
              >
                {isDeciding && decidingAction === 'dismiss' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Dismiss
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={isDeciding || !onDecideApproval}
                onClick={() => void handleDecide('rejected', 'skip')}
              >
                {isDeciding && decidingAction === 'skip' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <SkipForward size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Skip Step
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={isDeciding || !onDecideApproval || !hasNote}
                title="Enter revision feedback above to re-run this step"
                onClick={() => void handleDecide('rejected')}
              >
                {isDeciding && decidingAction === 'rejected' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Send Back to Revise
              </button>
            </>
          ) : isStandardApproval ? (
            <>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={isDeciding || !onDecideApproval}
                onClick={() => void handleDecide('rejected', 'dismiss')}
              >
                {isDeciding && decidingAction === 'dismiss' ? (
                  <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                ) : (
                  <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                )}
                Dismiss
              </button>
              {hasNote && !isGitHubRequester && (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={isDeciding || !onDecideApproval}
                  onClick={() => void handleDecide('rejected')}
                >
                  {isDeciding && decidingAction === 'rejected' ? (
                    <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
                  ) : (
                    <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  )}
                  Request Changes
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={isDeciding || !onDecideApproval}
              onClick={() => void handleDecide('rejected')}
            >
              {isDeciding && decidingAction === 'rejected' ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
              ) : (
                <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
              )}
              Reject
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={
              isDeciding ||
              !onDecideApproval ||
              (isBudgetGuardrail && !budgetValidation.valid)
            }
            onClick={() => void handleDecide('approved')}
          >
            {isDeciding && decidingAction === 'approved' ? (
              <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className="spin" />
            ) : (
              <CheckCircle2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
            )}
            {isWorkflowProposal ? 'Approve & Start Workflow' : <>Approve &amp; Continue</>}
          </button>
        </div>
      </div>
    </div>
  );
}
