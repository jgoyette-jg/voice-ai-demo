/**
 * Empty, error, loading, API-missing, config-missing, planned and locked states. Copy rule: say what
 * happened, why, and the next step. Missing routes and config are neutral surface-2 cards with a
 * lock, never red, and name the exact route or env var and who fixes it.
 */
import type { ReactNode } from 'react';
import { Button } from './Button.tsx';
import { Icon, type GlyphName } from './icons.tsx';

export function EmptyState({ icon = 'dot', title, children, action }: { icon?: GlyphName; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="state state-empty" role="status">
      <Icon name={icon} size={24} />
      <p className="state-title">{title}</p>
      {children && <div className="state-body">{children}</div>}
      {action && <div className="state-action">{action}</div>}
    </div>
  );
}

/** circle-x with the server reason inline. A toast is never the only report. */
export function ErrorState({ title = 'Could not load this.', reason, onRetry, retryLabel = 'Retry' }: { title?: ReactNode; reason?: string | null; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div className="state state-error" role="alert">
      <Icon name="error" size={24} />
      <p className="state-title">{title}</p>
      {reason && <p className="state-body">{reason}</p>}
      {onRetry && (
        <div className="state-action">
          <Button onClick={onRetry} icon="retry">
            {retryLabel}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Inline error under a control or row: circle-x plus the reason. */
export function InlineError({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p className="inline-error" role="alert" id={id}>
      <Icon name="error" size={16} />
      <span>{children}</span>
    </p>
  );
}

export function LoadingState({ label = 'Loading…', rows = 0 }: { label?: string; rows?: number }) {
  if (rows > 0)
    return (
      <div className="skeleton-list" role="status" aria-label={label}>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="skeleton-row" />
        ))}
      </div>
    );
  return (
    <div className="state state-loading" role="status">
      <Icon name="pending" className="spin" size={20} />
      <span>{label}</span>
    </div>
  );
}

export function Skeleton({ width, height = 14 }: { width?: number | string; height?: number }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

/** A Phase 2 route that does not exist yet: names it, says what is unavailable and who fixes it. */
export function ApiMissingState({ route, what, who = 'The API needs this route (see docs/ui-spec.json newApi).' }: { route: string; what: ReactNode; who?: ReactNode }) {
  return (
    <div className="state state-missing" role="status">
      <Icon name="lock" size={20} />
      <div>
        <p className="state-title">
          Not available yet: <code className="mono">{route}</code>
        </p>
        <p className="state-body">{what}</p>
        <p className="state-who">{who}</p>
      </div>
    </div>
  );
}

/** A setting the API needs: plain cause and who fixes it. Neutral, not red. */
export function ConfigMissingState({ envVar, title, children, who = 'Whoever runs the API sets it and restarts the API.' }: { envVar?: string; title: ReactNode; children?: ReactNode; who?: ReactNode }) {
  return (
    <div className="state state-missing" role="status">
      <Icon name="lock" size={20} />
      <div>
        <p className="state-title">{title}</p>
        {envVar && (
          <p className="state-body">
            Needs <code className="mono">{envVar}</code> on the API.
          </p>
        )}
        {children && <div className="state-body">{children}</div>}
        <p className="state-who">{who}</p>
      </div>
    </div>
  );
}

/** A whole page or feature that is Planned (nav row locked). */
export function PlannedState({ title, route, children }: { title: ReactNode; route: string; children?: ReactNode }) {
  return (
    <div className="state state-missing" role="status">
      <Icon name="lock" size={20} />
      <div>
        <p className="state-title">{title}</p>
        <p className="state-body">
          Planned: needs <code className="mono">{route}</code>
        </p>
        {children && <div className="state-body">{children}</div>}
      </div>
    </div>
  );
}

/** Admin pages while joined: writes disabled, reading allowed. */
export function OnCallLockNote({ reason = 'You are on a call. Finish it to change settings.' }: { reason?: string }) {
  return (
    <p className="lock-note" role="note">
      <Icon name="lock" size={16} />
      <span>{reason}</span>
    </p>
  );
}

/** A short status line ('Saved: Tools pick it up on their next call.'). Polite. */
export function StatusLine({ tone = 'neutral', children }: { tone?: 'neutral' | 'live' | 'check'; children: ReactNode }) {
  return (
    <p className={`status-line tone-${tone}`} role="status">
      {tone === 'live' && <Icon name="ok" size={16} />}
      {tone === 'check' && <Icon name="alert" size={16} />}
      <span>{children}</span>
    </p>
  );
}
