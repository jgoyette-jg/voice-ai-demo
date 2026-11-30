/**
 * The Attention rail (and, under 1024 px, the 'Needs read-back (N)' strip plus a tab row):
 *   (1) Needs read-back, newest first, uncapped: held and no-translation items from the room's
 *       attention store (acknowledging here or inline clears both), plus already-heard flags. Done (N).
 *   (2) Voices  (3) Audio path  (4) Dose checks per direction  (5) Latency, collapsed.
 */
import { forwardRef, useId, useImperativeHandle, useMemo, useRef } from 'react';
import { Icon } from '../../components/index.ts';
import type { AttentionItem, Caption, CallRoom, SentenceTiming } from '../../lib/callRoom.ts';
import { ACK_NOTE, ALREADY_HEARD_TITLE, type Audibility, directionLabel, DOSE_CHECK_DISCLAIMER, voicesSummary, VOICES_HINT } from '../../lib/derive.ts';
import { formatMs, plural, timeOfDay } from '../../lib/format.ts';
import { useSettings } from '../../lib/settings.tsx';
import { type StageName, STAGES, type Speaker } from '../../lib/types.ts';
import { type Ack, AckControls, ReasonChips, ReadBack, flagSentence } from './Captions.tsx';
import { ackWords, type FlagAcks, scrollToCaption } from './model.ts';

export interface NeedItem {
  key: string;
  captionKey: string;
  kind: 'held' | 'no_translation' | 'heard';
  speaker: Speaker;
  at: number;
  ack: Ack;
  caption: Caption | undefined;
  attention?: AttentionItem;
}

/** Held, no-translation and already-heard items, newest first. */
export function needItems(room: Pick<CallRoom, 'attention' | 'captions'>, flagAcks: FlagAcks): NeedItem[] {
  const byKey = new Map(room.captions.map((c) => [c.key, c]));
  const items: NeedItem[] = room.attention.map((a) => ({ key: a.key, captionKey: a.captionKey, kind: a.kind, speaker: a.speaker, at: a.at, ack: a.ack, caption: byKey.get(a.captionKey), attention: a }));
  for (const c of room.captions)
    if (c.flag && c.flag.kind !== 'before') items.push({ key: `flag:${c.key}`, captionKey: c.key, kind: 'heard', speaker: c.speaker, at: c.receivedAt, ack: flagAcks[c.key] ?? null, caption: c });
  return items.sort((a, b) => b.at - a.at);
}

const KIND_WORDS: Record<NeedItem['kind'], string> = { held: 'Not spoken', no_translation: 'No translation', heard: ALREADY_HEARD_TITLE };
const KIND_ICON = { held: 'held', no_translation: 'noTranslation', heard: 'alreadyHeard' } as const;

export interface NeedsHandle {
  /** Focus the first item that needs read-back (A), or the heading when none does. */
  focusFirst(): void;
}

export const NeedsReadBack = forwardRef<NeedsHandle, { items: NeedItem[]; callerLanguage: string | null; onAck: (item: NeedItem, how: 'read_back' | 'asked_repeat') => void; headingLevel?: 'h2' | 'h3' }>(function NeedsReadBack({ items, callerLanguage, onAck, headingLevel = 'h2' }, ref) {
  const open = items.filter((i) => !i.ack);
  const done = items.filter((i) => i.ack);
  const list = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  useImperativeHandle(ref, () => ({
    focusFirst: () => {
      const first = list.current?.querySelector<HTMLElement>('.lc-att-jump');
      (first ?? heading.current)?.focus();
    },
  }));
  const H = headingLevel;
  return (
    <section className="lc-rail-section lc-needs" aria-labelledby={headingId}>
      <H className="section-label lc-needs-heading" id={headingId} ref={heading} tabIndex={-1}>
        Needs read-back {open.length > 0 && <span className="count tone-held">{open.length}</span>}
      </H>
      {open.length === 0 ? (
        <p className="muted">Nothing to read back</p>
      ) : (
        <ul className="lc-att-list" ref={list}>
          {open.map((i) => (
            <NeedRow key={i.key} item={i} callerLanguage={callerLanguage} onAck={onAck} />
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <details className="lc-done">
          <summary>
            Done (<span className="mono">{done.length}</span>)
          </summary>
          <ul className="lc-done-list">
            {done.map((i) => (
              <li key={i.key}>
                <button type="button" className="lc-done-row" onClick={() => scrollToCaption(i.captionKey)}>
                  <Icon name={KIND_ICON[i.kind]} size={16} />
                  <span>
                    {KIND_WORDS[i.kind]} · {directionLabel(i.speaker, callerLanguage)}
                  </span>
                  <span className="muted">
                    {ackWords(i.ack!.how)} <span className="mono">{timeOfDay(i.ack!.at, { seconds: true })}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <p className="lc-ack-note">{ACK_NOTE}</p>
        </details>
      )}
    </section>
  );
});

function NeedRow({ item, callerLanguage, onAck }: { item: NeedItem; callerLanguage: string | null; onAck: (item: NeedItem, how: 'read_back' | 'asked_repeat') => void }) {
  const held = item.attention?.held;
  const flag = item.caption?.flag;
  const quote = item.caption?.source;
  return (
    <li className={['lc-att-item', `kind-${item.kind}`].join(' ')}>
      <button type="button" className="lc-att-jump" onClick={() => scrollToCaption(item.captionKey)}>
        <Icon name={KIND_ICON[item.kind]} size={18} />
        <span className="lc-att-kind">{KIND_WORDS[item.kind]}</span>{' '}
        <time className="mono lc-att-time">{timeOfDay(item.at, { seconds: true })}</time>
        {/* Visible words first, then the rest: voice control matches what is on screen. */}
        <span className="visually-hidden">, {directionLabel(item.speaker, callerLanguage)}. Show in the conversation.</span>
      </button>
      <p className="lc-att-dir">{directionLabel(item.speaker, callerLanguage)}</p>
      {quote && <p className="lc-att-quote">“{quote}”</p>}
      {held && held.kind === 'dose' && (
        <>
          <ReasonChips reasons={held.reasons} />
          <ReadBack held={held} />
        </>
      )}
      {item.kind === 'heard' && flag && <p className="lc-att-flag">{flagSentence(flag)}</p>}
      <AckControls ack={item.ack} onAck={(how) => onAck(item, how)} label={`${KIND_WORDS[item.kind]}: what you did`} />
    </li>
  );
}

export function VoicesSection({ voices }: { voices: number }) {
  return (
    <section className="lc-rail-section">
      <h2 className="section-label">Voices</h2>
      <p className={voices > 1 ? 'lc-voices is-many' : 'lc-voices'}>
        <Icon name="anotherVoice" size={18} />
        <span>{voicesSummary(voices)}</span>
      </p>
      {voices > 1 && <p className="muted lc-small">{VOICES_HINT}</p>}
    </section>
  );
}

/** Under the interpretation, when it is on. With nothing translating it plays at full volume anyway. */
const UNDER_LEVEL = 0.3;

export function AudioPathSection({ aud }: { aud: Audibility }) {
  const { settings, update } = useSettings();
  const id = useId();
  const translating = aud.micAudience === 'interpreter';
  return (
    <section className="lc-rail-section">
      <h2 className="section-label">Audio path</h2>
      <p>{aud.youHear}</p>
      <p>{aud.callerHears}</p>
      {translating && (
        <p className="lc-under">
          <input id={id} type="checkbox" checked={settings.originalVolume > 0} onChange={(e) => update({ originalVolume: e.target.checked ? UNDER_LEVEL : 0 })} />
          <label htmlFor={id}>Hear the caller’s own voice under the interpretation</label>
        </p>
      )}
    </section>
  );
}

export function DoseChecksSection({ room, callerLanguage }: { room: Pick<CallRoom, 'guard' | 'session'>; callerLanguage: string | null }) {
  const s = room.session;
  return (
    <section className="lc-rail-section">
      <h2 className="section-label">Dose checks</h2>
      {s?.mode === 'passthrough' ? (
        <p>English call: no interpretation, so no dose checks.</p>
      ) : s?.engine === 's2s' ? (
        <p className="lc-s2s-note">
          <Icon name="alreadyHeard" size={16} /> Speech-to-speech: not checked before speaking. Every flag means the caller already heard it.
        </p>
      ) : (
        <ul className="lc-dose-list">
          {(['caller', 'operator'] as const).map((d) => {
            const g = room.guard[d];
            const spoken = g.voiced + g.retried;
            const none = spoken + g.held === 0;
            return (
              <li key={d}>
                <span className="lc-dose-dir">{directionLabel(d, callerLanguage)}:</span>{' '}
                {none ? (
                  <span className="muted">no sentences with doses yet</span>
                ) : (
                  <span>
                    <span className="mono">{spoken}</span> spoken{g.retried ? <>, <span className="mono">{g.retried}</span> after a retry</> : null}
                    {g.held ? (
                      <>
                        , <span className="mono lc-dose-held">{g.held}</span> held
                      </>
                    ) : null}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="muted lc-small">{DOSE_CHECK_DISCLAIMER} Read doses back.</p>
    </section>
  );
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const STAGE_WORDS: Record<StageName, string> = { stt: 'Speech to text', commit: 'End of speech', llm: 'Translation', tts: 'Voice', queue: 'Queue' };

export function LatencySection({ timings, callerLanguage }: { timings: SentenceTiming[]; callerLanguage: string | null }) {
  const medians = useMemo(
    () =>
      (['caller', 'operator'] as const).map((d) => {
        const rows = timings.filter((t) => t.direction === d);
        return { d, n: rows.length, total: median(rows.map((r) => r.total)), stages: STAGES.map((s) => [s, median(rows.map((r) => r[s]))] as const) };
      }),
    [timings],
  );
  const last = timings.slice(-8);
  const max = Math.max(1, ...last.map((t) => t.total));
  return (
    <details className="lc-rail-section lc-latency">
      <summary>
        <Icon name="latency" size={18} />
        <span className="section-label">Latency</span>
        <span className="muted lc-small">
          {medians.map((m) => (m.total === null ? null : <span key={m.d}> {m.d === 'caller' ? 'Caller' : 'You'} <span className="mono">{formatMs(m.total)}</span></span>))}
          {!timings.length && ' no sentences yet'}
        </span>
      </summary>
      {!timings.length ? (
        <p className="muted">No interpreted sentences yet. Timings arrive with each translated sentence.</p>
      ) : (
        <>
          <dl className="lc-medians">
            {medians.map((m) => (
              <div key={m.d}>
                <dt>{directionLabel(m.d, callerLanguage)}</dt>
                <dd>
                  {m.total === null ? (
                    <span className="muted">no sentences</span>
                  ) : (
                    <>
                      median <span className="mono">{formatMs(m.total)}</span> over {plural(m.n, 'sentence')}
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          <p className="section-label">Last {plural(last.length, 'sentence')}</p>
          <ol className="lc-bars">
            {last.map((t, i) => (
              <li key={`${t.at}-${i}`} className="lc-bar-row">
                <span className="lc-bar-who">{t.direction === 'caller' ? 'Caller' : 'You'}</span>
                <span className="lc-bar" style={{ width: `${Math.max(6, (t.total / max) * 100)}%` }} aria-hidden="true">
                  {STAGES.map((s) => (
                    <span key={s} className={`lc-seg seg-${s}`} style={{ flexGrow: Math.max(0, t[s]) }} title={`${STAGE_WORDS[s]} ${formatMs(t[s])}`} />
                  ))}
                </span>
                <span className="mono lc-bar-total">{formatMs(t.total)}</span>
                <span className="visually-hidden">{STAGES.map((s) => `${STAGE_WORDS[s]} ${formatMs(t[s])}`).join(', ')}</span>
              </li>
            ))}
          </ol>
          <ul className="lc-legend" aria-label="Stages">
            {STAGES.map((s) => (
              <li key={s}>
                <span className={`lc-seg seg-${s}`} aria-hidden="true" /> {STAGE_WORDS[s]}
              </li>
            ))}
          </ul>
          <p className="muted lc-small">Each stage is measured from the end of the speaker’s speech.</p>
        </>
      )}
    </details>
  );
}
