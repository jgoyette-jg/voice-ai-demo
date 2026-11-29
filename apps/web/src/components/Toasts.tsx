/**
 * Toasts (role=status, polite) and a separate assertive live region for held and no-translation
 * items, which must interrupt ('Not spoken, your sentence to the caller: numbers differ, 15 versus 50.').
 * A toast is never the only report of an error: show the reason inline too.
 */
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './icons.tsx';

export interface Toast {
  id: number;
  text: string;
  tone: 'neutral' | 'live' | 'check' | 'error';
  action?: { label: string; href?: string; onClick?: () => void };
}

interface ToastApi {
  /** Polite notice, auto-dismissed after `ms` (default 6 s). */
  show(text: string, opts?: { tone?: Toast['tone']; action?: Toast['action']; ms?: number }): void;
  dismiss(id: number): void;
}

/** How long an announcement stays in the assertive region before it is removed. */
const ANNOUNCE_KEEP_MS = 8_000;

const ToastContext = createContext<ToastApi | null>(null);
const AnnounceContext = createContext<((text: string) => void) | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Each announcement is its own node in the assertive region, removed after a while: several in one
  // render (both directions held at once, or several after a rejoin) are all read, none overwritten.
  const [assertive, setAssertive] = useState<{ id: number; text: string }[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const show = useCallback<ToastApi['show']>(
    (text, opts = {}) => {
      const id = ++seq.current;
      setToasts((t) => [...t.slice(-3), { id, text, tone: opts.tone ?? 'neutral', ...(opts.action ? { action: opts.action } : {}) }]);
      setTimeout(() => dismiss(id), opts.ms ?? 6000);
    },
    [dismiss],
  );
  const announce = useCallback((text: string) => {
    // A new node per call, so the same sentence twice is announced twice.
    const id = ++seq.current;
    setAssertive((a) => [...a.slice(-9), { id, text }]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setAssertive((a) => a.filter((x) => x.id !== id));
    }, ANNOUNCE_KEEP_MS);
    timers.current.add(timer);
  }, []);

  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);
  return (
    <ToastContext.Provider value={api}>
      <AnnounceContext.Provider value={announce}>
        {children}
        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast tone-${t.tone}`}>
              {t.tone === 'error' && <Icon name="error" />}
              {t.tone === 'live' && <Icon name="ok" />}
              {t.tone === 'check' && <Icon name="alert" />}
              <span>{t.text}</span>
              {t.action &&
                (t.action.href ? (
                  <a className="toast-action" href={t.action.href} onClick={() => dismiss(t.id)}>
                    {t.action.label}
                  </a>
                ) : (
                  <button type="button" className="toast-action" onClick={() => (t.action?.onClick?.(), dismiss(t.id))}>
                    {t.action.label}
                  </button>
                ))}
              <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
                <Icon name="close" size={16} />
              </button>
            </div>
          ))}
        </div>
        <div className="visually-hidden" aria-live="assertive" aria-atomic="false" aria-relevant="additions">
          {assertive.map((a) => (
            <p key={a.id}>{a.text}</p>
          ))}
        </div>
      </AnnounceContext.Provider>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const v = useContext(ToastContext);
  if (!v) throw new Error('useToast needs ToastProvider');
  return v;
}

/** Announce through the assertive live region (held items, transitions to degraded). */
export function useAnnouncer(): (text: string) => void {
  const v = useContext(AnnounceContext);
  if (!v) throw new Error('useAnnouncer needs ToastProvider');
  return v;
}
