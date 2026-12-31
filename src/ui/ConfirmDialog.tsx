import { useId, useRef } from 'react';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { ICON_SIZE, ICON_STROKE } from './icons';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'default';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'danger',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const modalRef = useModalFocusTrap<HTMLDivElement>({
    active: open,
    onClose: () => {
      if (!busy) onCancel();
    },
    closeOnEscape: !busy,
    initialFocusRef: cancelBtnRef,
  });

  if (!open) return null;

  return (
    <div
      className="modal-backdrop confirm-dialog-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div
        ref={modalRef}
        className="modal-card confirm-dialog-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
      >
        <div className="modal-header">
          <h2 id={titleId} className={`modal-title${variant === 'danger' ? ' confirm-dialog-title-danger' : ''}`}>
            {variant === 'danger' && (
              <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} aria-hidden="true" />
            )}
            <span>{title}</span>
          </h2>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close confirmation dialog"
            disabled={busy}
            onClick={onCancel}
          >
            <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} />
          </button>
        </div>

        <div className="modal-body">
          <p id={descId} className="confirm-dialog-desc">
            {description}
          </p>
        </div>

        <div className="modal-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn${variant === 'danger' ? ' btn-danger' : ' btn-primary'}`}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy && <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="spin" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
