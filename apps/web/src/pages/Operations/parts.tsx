/**
 * Pieces shared by the Operations pages: the admin access states (not signed in, not an admin, route not
 * reachable), status marks (glyph + word + shape), tiles, and the hatched 'Unknown' that is never green.
 */
import { type ReactNode, useId } from 'react';
import { ApiMissingState, ErrorState, Icon, type GlyphName, LinkButton } from '../../components/index.ts';
import { href, type RouteName } from '../../lib/routes.ts';
import type { CheckStatus } from '../../lib/types.ts';
import { CHECK_WORDS, GRAFANA_URL } from './ops.ts';
import type { AdminFailure } from './useAdmin.ts';

// ---- Access ----

/**
 * Why an admin route cannot be read, and the next step:
 *   - missing: the route does not reach the API (in dev, Vite forwards /api and /admin)
 *   - 401: not signed in
 *   - 403: signed in, but not an admin of this org
 */
export function AdminAccessState({ failure, route, onRetry }: { failure: AdminFailure; route: string; onRetry: () => Promise<void> | void }) {
  if (failure.missing)
    return (
      <ApiMissingState
        route={route}
        what="The web app cannot reach the API's admin routes, so readiness, services and workers are unknown here."
        who={
          <>
            The API serves <code className="mono">/admin/*</code> to org admins, and the web dev server forwards it (
            <code className="mono">apps/web/vite.config.ts</code>). If this route is missing, the API or the web dev server is running older code: restart it. Meanwhile,{' '}
            <code className="mono">pnpm preflight</code> in a terminal runs the same checks.
          </>
        }
      />
    );
  if (failure.status === 401) return <ErrorState title="Sign in to see Operations." reason={failure.error} onRetry={() => void onRetry()} />;
  if (failure.status === 403)
    return (
      <div className="state state-missing">
        <Icon name="lock" size={20} />
        <p className="state-title">Operations is for org admins.</p>
        <p className="state-body">Your account has the operator role. An admin gives the admin role in Descope.</p>
      </div>
    );
  return <ErrorState title="Could not reach the admin routes." reason={failure.error} onRetry={() => void onRetry()} />;
}

// ---- Sub-navigation ----

const OPS_LINKS: Array<{ name: RouteName; label: string; icon: GlyphName; href: string }> = [
  { name: 'ops', label: 'Health', icon: 'health', href: href.ops() },
  { name: 'ops.workers', label: 'Workers', icon: 'workers', href: href.opsWorkers() },
  { name: 'ops.quality', label: 'Quality', icon: 'latency', href: href.opsQuality() },
  { name: 'ops.billing', label: 'Billing', icon: 'billing', href: href.opsBilling() },
];

export function OpsNav({ current }: { current: RouteName }) {
  return (
    <nav className="ops-nav" aria-label="Operations">
      {OPS_LINKS.map((l) => (
        <a key={l.name} href={l.href} className={['ops-nav-link', l.name === current && 'is-current'].filter(Boolean).join(' ')} aria-current={l.name === current ? 'page' : undefined}>
          <Icon name={l.icon} />
          <span>{l.label}</span>
        </a>
      ))}
    </nav>
  );
}

export function GrafanaLink({ telemetryOff }: { telemetryOff?: boolean }) {
  return (
    <LinkButton href={GRAFANA_URL} target="_blank" rel="noopener noreferrer" variant="outline" icon="external" title={telemetryOff ? 'Telemetry is off, so the dashboard has no new data' : undefined}>
      Open Grafana<span className="visually-hidden"> (opens in a new tab)</span>
    </LinkButton>
  );
}

// ---- Status marks ----

const CHECK_ICON: Record<CheckStatus, GlyphName> = { ok: 'ok', warn: 'alert', block: 'error', unchecked: 'dot' };
const CHECK_TONE: Record<CheckStatus, string> = { ok: 'live', warn: 'check', block: 'held', unchecked: 'stale' };

/** Glyph + word, in a chip whose shape differs per status: filled (block), outline (warn), plain (ok), hatched (unknown). */
export function CheckMark({ status, children }: { status: CheckStatus; children?: ReactNode }) {
  return (
    <span className={['ops-mark', `ops-mark-${status}`, `tone-${CHECK_TONE[status]}`].join(' ')}>
      <Icon name={CHECK_ICON[status]} size={16} />
      <span>{children ?? CHECK_WORDS[status]}</span>
    </span>
  );
}

/** A tile: label, a big mono value (or hatched Unknown), and a line under it. */
export function Tile({ label, value, unit, detail, tone, unknown, icon, children }: { label: string; value?: ReactNode; unit?: string; detail?: ReactNode; tone?: 'alarm' | 'check' | 'live'; unknown?: string; icon?: GlyphName; children?: ReactNode }) {
  const labelId = useId();
  return (
    <section className={['ops-tile', tone && `ops-tile-${tone}`, unknown && 'is-unknown'].filter(Boolean).join(' ')} aria-labelledby={labelId}>
      <h3 className="ops-tile-label section-label" id={labelId}>
        {icon && <Icon name={icon} size={16} />}
        {label}
      </h3>
      {unknown ? (
        <p className="ops-tile-unknown">
          <Icon name="dot" size={16} />
          <span>Unknown</span>
        </p>
      ) : (
        <p className="ops-tile-value">
          <span className="mono">{value}</span>
          {unit && <span className="ops-tile-unit"> {unit}</span>}
        </p>
      )}
      {(unknown || detail) && <p className="ops-tile-detail">{unknown ?? detail}</p>}
      {children}
    </section>
  );
}

/** A 0..1 meter with its words beside it (the meter alone never carries the value). */
export function LoadMeter({ share, words }: { share: number | null; words: string }) {
  return (
    <span className="ops-load">
      <span className={['ops-load-track', share === null && 'is-unknown'].filter(Boolean).join(' ')} aria-hidden="true">
        {share !== null && <span className={['ops-load-fill', share >= 1 && 'is-full'].filter(Boolean).join(' ')} style={{ width: `${Math.round(share * 100)}%` }} />}
      </span>
      <span className="mono">{words}</span>
    </span>
  );
}
