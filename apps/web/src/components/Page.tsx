/** Page frame: title (20/28/700), optional subtitle and actions, then content with panel padding. */
import type { ReactNode } from 'react';
import type { MatchedRoute } from '../lib/routes.ts';
import { Icon } from './icons.tsx';

export function PageHeader({ title, subtitle, actions, back }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; back?: { href: string; label: string } }) {
  return (
    <header className="page-header">
      <div>
        {back && (
          <a className="page-back" href={back.href}>
            <Icon name="back" size={16} /> {back.label}
          </a>
        )}
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function Page({ children, className, width }: { children: ReactNode; className?: string; width?: 'full' | 'narrow' }) {
  return <div className={['page', width === 'narrow' && 'page-narrow', className].filter(Boolean).join(' ')}>{children}</div>;
}

/** A panel (surface, hairline border, 6 px radius, 16 px padding). */
export function Panel({ title, children, actions, className }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <section className={['panel', className].filter(Boolean).join(' ')}>
      {(title || actions) && (
        <header className="panel-head">
          {title && <h2 className="section-label">{title}</h2>}
          {actions}
        </header>
      )}
      {children}
    </section>
  );
}

/** Temporary content for an area whose page agent has not landed yet. */
export function PagePlaceholder({ area, route, screens }: { area: string; route: MatchedRoute | null; screens: string }) {
  return (
    <Page>
      <PageHeader title={area} subtitle={`Being rebuilt (${screens}).`} />
      <div className="state state-missing" role="status">
        <Icon name="tools" size={20} />
        <div>
          <p className="state-title">This page is being rebuilt.</p>
          <p className="state-body">
            Route <code className="mono">{route?.name ?? 'unknown'}</code>
            {route && Object.keys(route.params).length > 0 && (
              <>
                {' '}
                with <code className="mono">{JSON.stringify(route.params)}</code>
              </>
            )}
            .
          </p>
        </div>
      </div>
    </Page>
  );
}
