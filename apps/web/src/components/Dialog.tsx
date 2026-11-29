/**
 * Modal dialogs on the native <dialog> (focus trap and Esc for free). The safe button gets initial
 * focus (mark it autoFocus). ConfirmDialog shows pending and errors inline; Esc cancels.
 * Shadow only here and in Drawer; dark mode uses a 1 px border instead (tokens).
 */
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button, type ButtonVariant } from './Button.tsx';
import { HoldToConfirm } from './HoldToConfirm.tsx';
import { IconButton } from './Button.tsx';
import { InlineError } from './states.tsx';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  /** 'destructive' adds the danger strip at the top. */
  variant?: 'neutral' | 'destructive';
  /** Esc and the close button do nothing while true (a request is in flight). */
  busy?: boolean;
  width?: number;
  className?: string;
}

export function Dialog({ open, onClose, title, children, footer, variant = 'neutral', busy = false, width = 520, className }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const returnTo = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      returnTo.current = document.activeElement as HTMLElement | null;
      d.showModal();
      // showModal() focuses the first focusable element (the header Close button). React applied
      // autoFocus earlier, while the dialog was still closed, so move focus to the marked safe button.
      d.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && d.open) {
      d.close();
      returnTo.current?.focus?.();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={['dialog', `dialog-${variant}`, className].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      style={{ width }}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      {open && (
        <>
          {variant === 'destructive' && <div className="dialog-strip" aria-hidden="true" />}
          <header className="dialog-head">
            <h2 id={titleId} className="dialog-title">
              {title}
            </h2>
            <IconButton icon="close" label="Close" onClick={onClose} disabled={busy} />
          </header>
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-foot">{footer}</footer>}
        </>
      )}
    </dialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onCancel: () => void;
  title: ReactNode;
  children?: ReactNode;
  cancelLabel?: string;
  confirmLabel: string;
  /** 'Returning…', 'Ending call…'. */
  pendingLabel?: string;
  /**
   * Resolve with null on success (the dialog closes through your state), or an error message to show
   * inline ('You no longer hold this call.').
   */
  onConfirm: () => Promise<string | null> | string | null;
  variant?: 'neutral' | 'destructive';
  confirmVariant?: ButtonVariant;
  /** Confirm by press-and-hold (hang up). */
  hold?: boolean;
  /** For hold: start armed (opened from Shift+H). */
  armed?: boolean;
  /** Extra condition, e.g. a required tick box ('I understand'). */
  confirmDisabled?: boolean;
  confirmDisabledReason?: string;
}

export function ConfirmDialog({ open, onCancel, title, children, cancelLabel = 'Cancel', confirmLabel, pendingLabel, onConfirm, variant = 'neutral', confirmVariant, hold = false, armed = false, confirmDisabled = false, confirmDisabledReason }: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setError(null);
      setPending(false);
    }
  }, [open]);
  const run = async () => {
    setPending(true);
    setError(null);
    try {
      const err = await onConfirm();
      setError(err);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      variant={variant}
      busy={pending}
      footer={
        <>
          <Button variant="secondary" size="large" onClick={onCancel} disabled={pending} autoFocus>
            {cancelLabel}
          </Button>
          {hold ? (
            <HoldToConfirm label={confirmLabel} onConfirm={run} pending={pending} pendingLabel={pendingLabel ?? 'Ending call…'} disabled={confirmDisabled} initiallyArmed={armed} />
          ) : (
            <Button
              variant={confirmVariant ?? (variant === 'destructive' ? 'danger' : 'outline')}
              size="large"
              onClick={() => void run()}
              pending={pending}
              {...(pendingLabel ? { pendingLabel } : {})}
              disabled={confirmDisabled}
              disabledReason={confirmDisabled ? (confirmDisabledReason ?? null) : null}
            >
              {confirmLabel}
            </Button>
          )}
        </>
      }
    >
      {children}
      {error && <InlineError>{error}</InlineError>}
    </Dialog>
  );
}
