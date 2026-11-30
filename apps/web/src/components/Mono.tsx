/**
 * Numbers, ids, timers, versions, hosts and ms values render in IBM Plex Mono with tabular numbers.
 * DoseText marks doses inside free text; PiiMask is the only way a phone appears.
 */
import { fold, LANGUAGES } from '@desk/domain';
import { Fragment, type ReactNode } from 'react';
import { clock, maskPhone, shortId } from '../lib/format.ts';
import { useNow } from '../lib/time.ts';
import { Icon } from './icons.tsx';

export function Mono({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span className={['mono', className].filter(Boolean).join(' ')} title={title}>
      {children}
    </span>
  );
}

/** The first 8 characters of a call uuid, in mono. Never a raw event id. */
export function ShortId({ id }: { id: string }) {
  return <Mono title="Call id (first 8 characters)">{shortId(id)}</Mono>;
}

/** 'ending 0142' with eye-off. There is no reveal control, by design. */
export function PiiMask({ phone }: { phone: string | null | undefined }) {
  return (
    <span className="pii-mask">
      <Icon name="piiMasked" size={14} label="Number masked" />
      <span>
        ending <Mono>{maskPhone(phone).replace(/^ending /, '')}</Mono>
      </span>
    </span>
  );
}

/** Spoken numbers in every language the desk supports: they are numbers to the guard too. */
const SPELLED = new Set(Object.values(LANGUAGES).flatMap((l) => [...l.numbers.keys(), ...Object.keys(l.fused)]));

/**
 * Free text with what the guard checks marked: digits, spoken numbers, and `guardWords`, the terms and
 * units of the call's pack (packInfo.ts). Each is held back from speech if a translation changes it.
 */
export function DoseText({ text, guardWords = [] }: { text: string; guardWords?: string[] }) {
  const words = new Set(guardWords.flatMap((w) => fold(w).split(" ")));
  const parts = text.split(/(\d+(?:[.,]\d+)*|[\p{L}’']+)/u);
  return (
    <>
      {parts.map((p, i) => {
        if (!p) return null;
        const f = fold(p);
        if (/^\d/.test(p) || SPELLED.has(f) || words.has(f))
          return (
            <span key={i} className="dose-mark">
              {p}
            </span>
          );
        return <Fragment key={i}>{p}</Fragment>;
      })}
    </>
  );
}

/**
 * 'open 4:12' counted from createdAt on the API clock (tooltip: includes time with the AI), or
 * 'waiting 0:42' once offeredAt exists (Phase 2). Mono.
 */
export function OpenTimer({ createdAt, offeredAt }: { createdAt: string; offeredAt?: string | null | undefined }) {
  const now = useNow();
  if (offeredAt)
    return (
      <span className="timer" title="Since the AI asked for a person">
        waiting <Mono>{clock(now - Date.parse(offeredAt))}</Mono>
      </span>
    );
  return (
    <span className="timer" title="Total time open; includes time with the AI">
      open <Mono>{clock(now - Date.parse(createdAt))}</Mono>
    </span>
  );
}

/**
 * Elapsed since a time, mono, ticking each second ('03:41'). An ISO string is API time (compared with
 * the API clock); a number is browser ms (compared with Date.now()).
 */
export function Elapsed({ since, format = clock }: { since: string | number; format?: (ms: number) => string }) {
  const now = useNow();
  const ms = typeof since === 'number' ? Date.now() - since : now - Date.parse(since);
  return <Mono>{format(ms)}</Mono>;
}
