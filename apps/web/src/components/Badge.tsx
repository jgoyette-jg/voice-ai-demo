/**
 * Badges and chips. State is shown by glyph, word and shape; color only reinforces (semanticStates).
 * Radius 4 px. Words come from lib/derive.ts.
 */
import type { ReactNode } from 'react';
import { type BadgeState, languageSentence, languageShort, knownLanguage, stateWords } from '../lib/derive.ts';
import { Icon, type GlyphName } from './icons.tsx';

export type Tone = 'neutral' | 'accent' | 'live' | 'held' | 'heard' | 'check' | 'service' | 'voice' | 'ai' | 'handover' | 'blocked' | 'stale' | 'alarm' | 'new';

export function Badge({ tone = 'neutral', icon, filled = false, outline = false, children, title, className }: { tone?: Tone; icon?: GlyphName; filled?: boolean; outline?: boolean; children: ReactNode; title?: string; className?: string }) {
  return (
    <span className={['badge', `tone-${tone}`, filled && 'is-filled', outline && 'is-outline', className].filter(Boolean).join(' ')} title={title}>
      {icon && <Icon name={icon} size={14} />}
      <span>{children}</span>
    </span>
  );
}

/** A small label chip ('voice 2', 'New', 'clinic v7'). `mono` for ids and versions. */
export function Chip({ tone = 'neutral', icon, mono = false, children, title, className }: { tone?: Tone; icon?: GlyphName; mono?: boolean; children: ReactNode; title?: string; className?: string }) {
  return (
    <span className={['chip', `tone-${tone}`, mono && 'mono', className].filter(Boolean).join(' ')} title={title}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </span>
  );
}

const STATE_STYLE: Record<BadgeState, { tone: Tone; icon: GlyphName; filled?: boolean; outline?: boolean }> = {
  queued: { tone: 'neutral', icon: 'clock', outline: true },
  dialing: { tone: 'neutral', icon: 'outbound', outline: true },
  ai_active: { tone: 'ai', icon: 'ai', outline: true },
  offered: { tone: 'accent', icon: 'person', filled: true },
  claimed: { tone: 'accent', icon: 'person', outline: true },
  bridging: { tone: 'accent', icon: 'pending', outline: true },
  live: { tone: 'live', icon: 'live', filled: true },
  degraded: { tone: 'alarm', icon: 'interpreterLost', filled: true },
  ended: { tone: 'stale', icon: 'dot', outline: true },
  ending: { tone: 'stale', icon: 'pending', outline: true },
  recovery_stopped: { tone: 'alarm', icon: 'interpreterLost', filled: true },
  out_of_date: { tone: 'stale', icon: 'alert', outline: true },
  held_by_other: { tone: 'neutral', icon: 'lock', outline: true },
};

/**
 * All 9 call states plus Ending, Recovery stopped and State may be out of date.
 * `stale` overrides the word with 'State may be out of date' while keeping nothing else.
 * `detail` adds mono text after the word ('Interpreter #3', 'open 4:12').
 */
export function StateBadge({ state, stale = false, detail }: { state: BadgeState; stale?: boolean; detail?: ReactNode }) {
  const s = stale ? 'out_of_date' : state;
  const style = STATE_STYLE[s];
  return (
    <Badge tone={style.tone} icon={style.icon} filled={style.filled ?? false} outline={style.outline ?? false} className={`state-${s}`}>
      {stateWords(s)}
      {detail !== undefined && <span className="badge-detail mono"> {detail}</span>}
    </Badge>
  );
}

/** 'ES', 'EN', or 'Language unknown' in the check color. `long` adds the interpreter sentence. */
export function LanguageChip({ code, long = false }: { code: string | null | undefined; long?: boolean }) {
  const known = knownLanguage(code) !== null;
  return (
    <span className={['lang', long && 'lang-long'].filter(Boolean).join(' ')}>
      <Chip tone={known ? 'neutral' : 'check'} mono={known} {...(known ? {} : { icon: 'advisory' as const })}>
        {languageShort(code)}
      </Chip>
      {long && <span className="lang-sentence">{languageSentence(code)}</span>}
    </span>
  );
}

/** 'With you' (accent outline) / 'With maria.p' (lock, neutral). Nothing when nobody holds it. */
export function HolderChip({ holder, name, me }: { holder: string | null | undefined; name?: string | null | undefined; me: string }) {
  if (!holder) return null;
  if (holder === me)
    return (
      <Chip tone="accent" className="is-outline">
        With you
      </Chip>
    );
  return (
    <Chip tone="neutral" icon="lock">
      With {name ? <span title={holder}>{name}</span> : <span className="mono">{holder}</span>}
    </Chip>
  );
}

/** The 'New' chip on brief facts added after first view: stays until acknowledged, no fading. */
export function NewChip({ count }: { count?: number }) {
  return (
    <Chip tone="new">
      New{count !== undefined ? <span className="mono"> {count}</span> : null}
    </Chip>
  );
}

/** A count badge for nav rows and tabs ('Calls 3'). Hidden at 0 unless `showZero`. */
export function CountBadge({ n, tone = 'accent', label, showZero = false }: { n: number; tone?: Tone; label?: string; showZero?: boolean }) {
  if (!n && !showZero) return null;
  return (
    <span className={`count tone-${tone}`} aria-label={label ? `${n} ${label}` : undefined}>
      {n}
    </span>
  );
}

/** 'Simulated dialing' (flask) / 'Real phone line: only allowlisted numbers can ring' / 'Dialing mode not reported'. */
export function SimModeChip({ simDial }: { simDial: boolean | null | undefined }) {
  if (simDial === true) return <Chip icon="simulated" tone="check">Simulated dialing</Chip>;
  if (simDial === false) return <Chip icon="calls">Real phone line: only allowlisted numbers can ring</Chip>;
  return <Chip tone="stale">Dialing mode not reported</Chip>;
}
