/**
 * Full-width structural bands (radius 0, flat): degraded, recovery stopped, credits used up, dev
 * switch on, plus the voice / handover / neutral notices of StateBand. The flat square shape is what
 * keeps a degraded band distinct from a held card (6 px radius, 4 px left rule).
 */
import type { ReactNode } from 'react';
import type { Band as BandModel } from '../lib/derive.ts';
import { useDeskAlerts } from '../lib/alerts.tsx';
import { Icon, type GlyphName } from './icons.tsx';

export type BandTone = BandModel['tone'];

const TONE_ICON: Record<BandTone, GlyphName> = {
  alarm: 'interpreterLost',
  voice: 'anotherVoice',
  handover: 'handover',
  held: 'alert',
  neutral: 'advisory',
};

/** `live` defaults from the tone: an alarm is assertive (an explicit aria-live would override role=alert's). */
export function Band({ tone, icon, title, detail, actions, live, className }: { tone: BandTone; icon?: GlyphName; title: ReactNode; detail?: ReactNode; actions?: ReactNode; live?: 'polite' | 'assertive' | 'off'; className?: string }) {
  live ??= tone === 'alarm' ? 'assertive' : 'polite';
  return (
    <div className={['band', `band-${tone}`, className].filter(Boolean).join(' ')} role={tone === 'alarm' ? 'alert' : 'status'} aria-live={live === 'off' ? undefined : live}>
      <Icon name={icon ?? TONE_ICON[tone]} size={20} />
      <div className="band-text">
        <p className="band-title">{title}</p>
        {detail && <p className="band-detail">{detail}</p>}
      </div>
      {actions && <div className="band-actions">{actions}</div>}
    </div>
  );
}

const ALERT_ICON = { credits: 'alert', translation_failing: 'noTranslation', dev_switch: 'alert' } as const;

/** Desk-wide alerts on every route, including above the workspace band. Renders nothing without a signal. */
export function DeskAlertBanner() {
  const { alerts } = useDeskAlerts();
  if (!alerts.length) return null;
  return (
    <div className="desk-alerts">
      {alerts.map((a) => (
        <Band
          key={a.kind}
          tone="alarm"
          live="assertive"
          icon={ALERT_ICON[a.kind]}
          title={a.text}
          actions={
            a.href ? (
              <a className="btn btn-on-alarm btn-large" href={a.href}>
                {a.linkText ?? 'Open'}
              </a>
            ) : undefined
          }
        />
      ))}
    </div>
  );
}
