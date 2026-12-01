/**
 * Header (56 px): product name and clinic name, ConnectionChip, the CallDock while joined on a
 * non-call route, and the name chip menu (Change name, Settings, Theme).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useCallSession } from '../../lib/callSession.tsx';
import { usePackInfo } from '../../lib/packInfo.ts';
import { navigate } from '../../lib/router.ts';
import { href } from '../../lib/routes.ts';
import { type ThemeChoice, useSettings } from '../../lib/settings.tsx';
import { useDeskStream } from '../../lib/stream.tsx';
import { FreshnessLine, useStreamFreshness } from '../StaleOverlay.tsx';
import { useOperator } from '../../lib/operator.tsx';
import { Icon } from '../icons.tsx';
import { CallDock } from './CallDock.tsx';
import { NAV_ID } from './Nav.tsx';

/**
 * Live (filled dot) / Reconnecting: updated 12 s ago / Not live: updated 2 min ago. Only the state word
 * is in the live region: the age ticks every second and would be announced every second.
 */
export function ConnectionChip() {
  const s = useDeskStream();
  const f = useStreamFreshness();
  const tone = s.status === 'live' ? 'live' : s.status === 'stale' ? 'stale' : 'check';
  const word = s.status === 'live' ? 'Live' : s.status === 'connecting' ? 'Connecting' : (f?.word ?? 'Not live');
  return (
    <span className={`conn-chip tone-${tone}`}>
      <Icon name={s.status === 'live' ? 'live' : s.status === 'stale' ? 'disconnected' : 'pending'} size={14} className={s.status === 'live' ? 'icon-filled' : s.status === 'stale' ? undefined : 'spin'} />
      <FreshnessLine word={word} detail={s.status === 'live' || s.status === 'connecting' ? '' : (f?.detail ?? '')} />
    </span>
  );
}

/**
 * The name chip's panel: a disclosure (a button with aria-expanded and a plain list of buttons and
 * links), not an ARIA menu, so Tab and the screen reader's own keys work as on the rest of the page.
 * Escape closes it and returns focus to the chip; it closes when focus or a click leaves it.
 */
function NameMenu() {
  const { operatorId, me, signOut } = useOperator();
  const { isJoined } = useCallSession();
  const { theme, setTheme } = useSettings();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const themes: Array<{ v: ThemeChoice; label: string; icon: 'themeSystem' | 'themeLight' | 'themeDark' }> = [
    { v: 'system', label: 'System', icon: 'themeSystem' },
    { v: 'light', label: 'Light', icon: 'themeLight' },
    { v: 'dark', label: 'Dark', icon: 'themeDark' },
  ];
  return (
    <div
      className="name-menu"
      ref={ref}
      onBlur={(e) => {
        // Tabbing out of the chip and its panel closes the panel.
        if (open && !e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button ref={trigger} type="button" className="name-chip" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}>
        <Icon name="person" />
        <span className="name-chip-label">Signed in as</span> {me ? <span title={operatorId}>{me.name}</span> : <span className="mono">{operatorId || 'nobody'}</span>}
        {me && <span className="muted"> · {me.orgId}{me.role === 'admin' ? ', admin' : ''}</span>}
        <Icon name="chevronDown" size={16} />
      </button>
      <div className="menu" id={panelId} hidden={!open}>
        <button
          type="button"
          className="menu-item"
          disabled={isJoined}
          aria-describedby={isJoined ? 'change-name-reason' : undefined}
          onClick={() => {
            setOpen(false);
            void signOut().then(() => navigate(href.signIn()));
          }}
        >
          Sign out
        </button>
        {isJoined && (
          <p id="change-name-reason" className="menu-note">
            <Icon name="lock" size={14} /> You are on a call. Finish it to change your name.
          </p>
        )}
        <a className="menu-item" href={href.settings()} onClick={() => setOpen(false)}>
          Settings
        </a>
        <div className="menu-group" role="group" aria-labelledby={`${panelId}-theme`}>
          <span className="menu-label" id={`${panelId}-theme`}>
            Theme
          </span>
          {themes.map((t) => (
            <button key={t.v} type="button" aria-pressed={theme === t.v} className={['menu-item', theme === t.v && 'is-on'].filter(Boolean).join(' ')} onClick={() => setTheme(t.v)}>
              <Icon name={t.icon} /> {t.label}
              {theme === t.v && <Icon name="check" size={16} className="menu-check" />}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function Header({ onCallRoute, navOpen = false, onToggleNav }: { onCallRoute: boolean; navOpen?: boolean; onToggleNav?: () => void }) {
  const clinic = usePackInfo().clinicName;
  const { isJoined } = useCallSession();
  return (
    <header className="app-header">
      {onToggleNav && (
        // Shown below 768 px only (base.css), where the nav is hidden until opened.
        <button type="button" className="btn btn-ghost nav-toggle" aria-expanded={navOpen} aria-controls={NAV_ID} onClick={onToggleNav}>
          <Icon name={navOpen ? 'close' : 'menu'} />
          <span>Menu</span>
        </button>
      )}
      <a className="brand" href={href.desk()}>
        <span className="brand-name">Call desk</span>
        {clinic && <span className="brand-clinic">{clinic}</span>}
      </a>
      <div className="header-centre">{isJoined && !onCallRoute ? <CallDock /> : null}</div>
      <div className="header-right">
        <ConnectionChip />
        <NameMenu />
      </div>
    </header>
  );
}
