/**
 * A 480 px right drawer (DrillDrawer base): opens over the page with a shadow (a border in dark mode),
 * moves focus in, Esc closes, focus returns. `[` and `]` step through rows when onPrev/onNext are given.
 */
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { IconButton } from './Button.tsx';
import { characterShortcutBlocked, isTypingTarget } from '../lib/keyboard.ts';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onPrev?: () => void;
  onNext?: () => void;
  width?: number;
}

/** Open drawers, newest last: only the top one answers Esc, [ and ] (a DrillDrawer over a job drawer). */
const openDrawers: symbol[] = [];

export function Drawer({ open, onClose, title, children, footer, onPrev, onNext, width = 480 }: DrawerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const returnTo = useRef<HTMLElement | null>(null);
  const handlers = useRef({ onClose, onPrev, onNext });
  handlers.current = { onClose, onPrev, onNext };

  useEffect(() => {
    if (!open) return;
    const me = Symbol('drawer');
    openDrawers.push(me);
    returnTo.current = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (openDrawers.at(-1) !== me || e.defaultPrevented) return;
      const h = handlers.current;
      if (e.key === 'Escape') {
        e.preventDefault();
        h.onClose();
      } else if (isTypingTarget(e.target) || characterShortcutBlocked(e)) return;
      else if (e.key === '[' && h.onPrev) h.onPrev();
      else if (e.key === ']' && h.onNext) h.onNext();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      const i = openDrawers.indexOf(me);
      if (i >= 0) openDrawers.splice(i, 1);
      window.removeEventListener('keydown', onKey);
      returnTo.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div ref={ref} className="drawer" role="dialog" aria-modal="false" aria-labelledby={titleId} tabIndex={-1} style={{ width }}>
      <header className="drawer-head">
        <h2 id={titleId} className="drawer-title">
          {title}
        </h2>
        <span className="drawer-nav">
          {onPrev && <IconButton icon="chevronLeft" label="Previous row ([)" onClick={onPrev} />}
          {onNext && <IconButton icon="chevronRight" label="Next row (])" onClick={onNext} />}
          <IconButton icon="close" label="Close (Esc)" onClick={onClose} />
        </span>
      </header>
      <div className="drawer-body">{children}</div>
      {footer && <footer className="drawer-foot">{footer}</footer>}
    </div>
  );
}
