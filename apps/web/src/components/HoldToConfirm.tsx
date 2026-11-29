/**
 * Press and hold 1000 ms with a filling ring; releasing early cancels. Used for every hang-up entry
 * point. Keyboard: holding Space or Enter on the focused button works the same, and with
 * `hotkey` the global Shift+H arms it, then holding H for 1 s confirms.
 * A click with no pointer behind it (detail 0: a screen reader's browse-mode activation, VoiceOver's
 * VO+Space) cannot hold, so it asks for an explicit second press within PRESS_AGAIN_MS instead. The hold's
 * progress and the second-press request are announced in a polite status region.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { characterShortcutBlocked } from '../lib/keyboard.ts';
import { Icon } from './icons.tsx';

export const HOLD_MS = 1000;
/** How long the 'Press again to confirm' request stays open after an assistive-technology click. */
export const PRESS_AGAIN_MS = 5000;

export interface HoldToConfirmProps {
  /** 'Hold to hang up'. */
  label: string;
  /** Called once the hold completes. May be async; the button shows `pendingLabel` meanwhile. */
  onConfirm: () => void | Promise<void>;
  pending?: boolean;
  /** 'Ending call…' */
  pendingLabel?: string;
  disabled?: boolean;
  /** Registers Shift+H (arm) then hold H. Only one mounted HoldToConfirm should set this. */
  hotkey?: boolean;
  /** Start armed (the hang-up dialog opened from Shift+H): holding H confirms straight away. */
  initiallyArmed?: boolean;
  variant?: 'danger' | 'outline';
  size?: 'normal' | 'large';
  className?: string;
}

export function HoldToConfirm({ label, onConfirm, pending = false, pendingLabel = 'Ending call…', disabled = false, hotkey = false, initiallyArmed = false, variant = 'danger', size = 'large', className }: HoldToConfirmProps) {
  const [progress, setProgress] = useState(0);
  const [armed, setArmed] = useState(initiallyArmed);
  const start = useRef<number | null>(null);
  const frame = useRef<number | null>(null);
  const done = useRef(false);
  const helpId = useId();
  // An assistive-technology click asked for a second press: until when it counts.
  const [pressAgainUntil, setPressAgainUntil] = useState<number | null>(null);
  useEffect(() => {
    if (pressAgainUntil === null) return;
    const t = setTimeout(() => setPressAgainUntil(null), Math.max(0, pressAgainUntil - Date.now()));
    return () => clearTimeout(t);
  }, [pressAgainUntil]);

  const cancel = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    start.current = null;
    if (!done.current) setProgress(0);
  }, []);

  const begin = useCallback(() => {
    if (disabled || pending || start.current !== null) return;
    done.current = false;
    start.current = performance.now();
    const tick = () => {
      if (start.current === null) return;
      const p = Math.min(1, (performance.now() - start.current) / HOLD_MS);
      setProgress(p);
      if (p >= 1) {
        done.current = true;
        start.current = null;
        frame.current = null;
        setArmed(false);
        void onConfirm();
        return;
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [disabled, pending, onConfirm]);

  useEffect(() => () => cancel(), [cancel]);
  useEffect(() => {
    if (!pending) {
      done.current = false;
      setProgress(0);
    }
  }, [pending]);
  useEffect(() => {
    if (disabled || pending) setPressAgainUntil(null);
  }, [disabled, pending]);

  // Global Shift+H then hold H.
  useEffect(() => {
    if (!hotkey && !armed) return;
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (armed && e.key === 'Escape') setArmed(false);
      if (characterShortcutBlocked(e)) return;
      if (hotkey && e.shiftKey && (e.key === 'H' || e.key === 'h')) {
        e.preventDefault();
        setArmed(true);
        return;
      }
      if (armed && !e.shiftKey && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        if (!e.repeat) begin();
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'h') cancel();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [hotkey, armed, begin, cancel]);

  const deg = Math.round(progress * 360);
  return (
    <span className={['hold', className].filter(Boolean).join(' ')}>
      <button
        type="button"
        className={['btn', variant === 'danger' ? 'btn-danger' : 'btn-outline', size === 'large' && 'btn-large', 'hold-btn', armed && 'is-armed', pending && 'is-pending'].filter(Boolean).join(' ')}
        disabled={disabled || pending}
        aria-describedby={helpId}
        aria-busy={pending || undefined}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          begin();
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onPointerLeave={cancel}
        onKeyDown={(e) => {
          if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
            e.preventDefault();
            begin();
          } else if (e.key === ' ' || e.key === 'Enter') e.preventDefault();
        }}
        onKeyUp={(e) => {
          if (e.key !== ' ' && e.key !== 'Enter') return;
          // No synthesized click after a keyboard hold: that would ask for a second press.
          e.preventDefault();
          cancel();
        }}
        onClick={(e) => {
          e.preventDefault();
          // A pointer click ends a hold (handled above). A click with no pointer cannot hold: confirm by a second press.
          if (e.detail !== 0 || disabled || pending) return;
          if (pressAgainUntil !== null && pressAgainUntil > Date.now()) {
            setPressAgainUntil(null);
            setArmed(false);
            void onConfirm();
          } else setPressAgainUntil(Date.now() + PRESS_AGAIN_MS);
        }}
      >
        <span className="hold-ring" style={{ background: `conic-gradient(currentColor ${deg}deg, transparent ${deg}deg)` }} aria-hidden="true" />
        {pending ? <Icon name="pending" className="spin" /> : null}
        <span>{pending ? pendingLabel : pressAgainUntil !== null ? `Press again to confirm: ${label.replace(/^Hold to /, '')}` : label}</span>
      </button>
      <span id={helpId} className={armed ? 'hold-help' : 'visually-hidden'}>
        {armed ? 'Armed: hold H for 1 second to confirm. Esc cancels.' : 'Press and hold for 1 second. Releasing early cancels. Keyboard: hold Space or Enter, or Shift+H then hold H. A screen reader activation asks you to press again to confirm.'}
      </span>
      <span className="visually-hidden" role="status">
        {pending ? '' : progress > 0 && progress < 1 ? 'Keep holding' : pressAgainUntil !== null ? `Press again within ${PRESS_AGAIN_MS / 1000} seconds to confirm.` : ''}
      </span>
    </span>
  );
}
