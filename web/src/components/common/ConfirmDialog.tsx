import { useEffect } from 'react';
import { createPortal } from 'react-dom';

/**
 * One-question confirmation dialog.
 *
 * Used where an action needs an explicit second step. ESC and a backdrop click
 * both cancel; `busy` keeps the dialog on screen while the action runs and
 * blocks a double submit.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  cancelLabel = '取消',
  busy = false,
  error = null,
  onCancel,
  onConfirm,
  testId = 'confirm-dialog',
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  testId?: string;
}) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return createPortal(
    <div className="confirm" role="dialog" aria-modal="true" aria-label={title} data-testid={testId}>
      <button
        type="button"
        className="confirm__backdrop"
        aria-label={cancelLabel}
        onClick={onCancel}
        data-testid={`${testId}-backdrop`}
      />
      <div className="confirm__panel">
        <h2 className="confirm__title">{title}</h2>
        <p className="confirm__body">{body}</p>
        {error && (
          <p className="confirm__error" data-testid={`${testId}-error`}>
            {error}
          </p>
        )}
        <div className="confirm__actions">
          <button
            type="button"
            className="btn btn--ghost"
            onClick={onCancel}
            disabled={busy}
            data-testid={`${testId}-cancel`}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={onConfirm}
            disabled={busy}
            data-testid={`${testId}-confirm`}
          >
            {busy ? '处理中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>, document.body
  );
}
