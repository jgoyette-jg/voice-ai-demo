/**
 * The conversation's pieces: CaptionPair, the outcome cards (HeldCard, NoTranslationBlock, FlagCard),
 * the acknowledgement buttons they share with the Attention rail, and the two interim slots.
 * Copy comes from lib/derive.ts.
 */
import { memo, useEffect, useState } from 'react';
import { Button, Chip, DoseText, Icon, LanguageChip } from '../../components/index.ts';
import type { Caption, CaptionFlag, InterimLine } from '../../lib/callRoom.ts';
import { ACK_NOTE, ADVISORY_TITLE, ALREADY_HEARD_TITLE, heldDirectionSentence, NO_TRANSLATION_SENTENCE, type ParsedHeld, reasonWords, SENT_TO_INTERPRETER, speakerLabel } from '../../lib/derive.ts';
import { timeOfDay } from '../../lib/format.ts';
import type { GuardReason, Speaker } from '../../lib/types.ts';
import { usePackInfo } from '../../lib/packInfo.ts';
import { ackWords, captionDomId } from './model.ts';
import { turnOf } from './turn.ts';

export type Ack = null | { how: 'read_back' | 'asked_repeat'; at: number };
export type OnAck = (how: 'read_back' | 'asked_repeat') => void;

/** 'Ask to repeat' and 'Mark read back' (48 px), or what was done and when, local only. */
export function AckControls({ ack, onAck, label }: { ack: Ack; onAck: OnAck; label: string }) {
  if (ack)
    return (
      <div className="lc-ack-done">
        <Icon name="check" size={16} />
        <span>
          {ackWords(ack.how)} at <span className="mono">{timeOfDay(ack.at, { seconds: true })}</span>
        </span>
        <span className="lc-ack-note">{ACK_NOTE}</span>
      </div>
    );
  return (
    <div className="lc-ack" role="group" aria-label={label}>
      <Button size="large" variant="outline" onClick={() => onAck('asked_repeat')}>
        Ask to repeat
      </Button>
      <Button size="large" variant="outline" onClick={() => onAck('read_back')}>
        Mark read back
      </Button>
    </div>
  );
}

export function ReasonChips({ reasons }: { reasons: ParsedHeld['reasons'] | GuardReason[] }) {
  const kinds = [...new Set(reasons.map((r) => r.kind))];
  if (!kinds.length) return null;
  return (
    <ul className="lc-reasons" aria-label="Reasons">
      {kinds.map((k) => (
        <li key={k}>
          <Chip tone="neutral">{reasonWords(k)}</Chip>
        </li>
      ))}
    </ul>
  );
}

/** Heard vs translated, mono 28, when the guard gave values. */
export function ReadBack({ held }: { held: ParsedHeld }) {
  if (!held.heard && !held.translated) return null;
  return (
    <p className="lc-readback">
      <span>
        <span className="lc-readback-label">Heard</span> <span className="mono">{held.heard ?? '–'}</span>
      </span>
      <span aria-hidden="true" className="lc-readback-sep">
        ·
      </span>
      <span>
        <span className="lc-readback-label">Translated</span> <span className="mono">{held.translated ?? '–'}</span>
      </span>
    </p>
  );
}

/** NOT SPOKEN: the guard found a number, dose or medication changed. */
export function HeldCard({ speaker, held, ack, onAck, callerLanguage }: { speaker: Speaker; held: ParsedHeld; ack: Ack; onAck: OnAck; callerLanguage: string | null }) {
  return (
    <div className={['lc-card', 'lc-held', ack && 'is-done'].filter(Boolean).join(' ')} role="group" aria-label="Not spoken">
      <p className="lc-held-head">
        <Icon name="held" size={20} />
        <span>NOT SPOKEN</span>
      </p>
      <p className="lc-card-sentence">{heldDirectionSentence(speaker, callerLanguage)}</p>
      <ReasonChips reasons={held.reasons} />
      <ReadBack held={held} />
      <AckControls ack={ack} onAck={onAck} label="Not spoken: what you did" />
    </div>
  );
}

/** The translation service did not answer: infrastructure, not a dose mismatch. */
export function NoTranslationBlock({ speaker, ack, onAck, callerLanguage }: { speaker: Speaker; ack: Ack; onAck: OnAck; callerLanguage: string | null }) {
  return (
    <div className={['lc-card', 'lc-service', ack && 'is-done'].filter(Boolean).join(' ')} role="group" aria-label="No translation came back">
      <p className="lc-service-head">
        <Icon name="noTranslation" size={20} />
        <span>{NO_TRANSLATION_SENTENCE}</span>
      </p>
      <p className="lc-card-sentence">{heldDirectionSentence(speaker, callerLanguage)}</p>
      <AckControls ack={ack} onAck={onAck} label="No translation: what you did" />
    </div>
  );
}

const sentenceCase = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The flag's own words as a sentence, with 'Read it back.' once. */
export function flagSentence(flag: CaptionFlag): string {
  const t = sentenceCase(flag.text.trim().replace(/[.;\s]+$/, ''));
  return /read it back/i.test(t) ? `${t}.` : `${t}. Read it back.`;
}

/** Already heard (solid border, the default for every flag) or advisory (dashed, only kind 'before'). */
export function FlagCard({ flag, ack, onAck }: { flag: CaptionFlag; ack?: Ack; onAck?: OnAck }) {
  if (flag.kind === 'before')
    return (
      <div className="lc-card lc-advisory" role="group" aria-label={ADVISORY_TITLE}>
        <p className="lc-flag-head">
          <Icon name="advisory" size={20} />
          <span>{ADVISORY_TITLE}</span>
        </p>
        <p className="lc-card-sentence">{sentenceCase(flag.text)}</p>
        <ReasonChips reasons={flag.reasons} />
      </div>
    );
  return (
    <div className={['lc-card', 'lc-heard', ack && 'is-done'].filter(Boolean).join(' ')} role="group" aria-label={ALREADY_HEARD_TITLE}>
      <p className="lc-flag-head">
        <Icon name="alreadyHeard" size={20} />
        <span>{ALREADY_HEARD_TITLE}</span>
      </p>
      <p className="lc-card-sentence">{flagSentence(flag)}</p>
      <ReasonChips reasons={flag.reasons} />
      {onAck && <AckControls ack={ack ?? null} onAck={onAck} label="Already heard: what you did" />}
    </div>
  );
}

function StatusRow({ c }: { c: Caption }) {
  if (c.outcome === 'pending')
    return (
      <p className="lc-status">
        <Icon name="pending" size={16} className="spin" />
        <span>Translating…</span>
      </p>
    );
  if (c.outcome === 'playing')
    return (
      <p className="lc-status is-playing">
        <Icon name="live" size={16} />
        <span>{c.speaker === 'operator' ? 'Playing to the caller now' : 'Playing to you now'}</span>
      </p>
    );
  if (c.outcome === 'played')
    return (
      <p className="lc-status">
        <Icon name="check" size={16} />
        <span>{c.speaker === 'operator' ? 'Spoken to the caller' : 'Spoken to you'}</span>
      </p>
    );
  if (c.outcome === 'sent')
    return (
      <p className="lc-status">
        <Icon name="clock" size={16} />
        <span>{SENT_TO_INTERPRETER}</span>
      </p>
    );
  return null;
}

export interface CaptionPairProps {
  c: Caption;
  voices: number;
  callerLanguage: string | null;
  ack: Ack;
  flagAck: Ack;
  onAck: (key: string, how: 'read_back' | 'asked_repeat') => void;
  onFlagAck: (key: string, how: 'read_back' | 'asked_repeat') => void;
}

export const CaptionPair = memo(function CaptionPair({ c, voices, callerLanguage, ack, flagAck, onAck, onFlagAck }: CaptionPairProps) {
  const label = speakerLabel(c.speaker, c.voice, voices);
  const time = timeOfDay(c.receivedAt, { seconds: true });
  const held = c.outcome === 'held' || c.outcome === 'no_translation';
  // What the guard checks is marked (DoseText).
  const { guardWords } = usePackInfo();
  return (
    <article className={['lc-pair', `is-${c.speaker}`, held && 'has-held'].filter(Boolean).join(' ')} id={captionDomId(c.key)} tabIndex={-1} aria-label={`${label}, ${time}`}>
      <header className="lc-pair-head">
        <span className="lc-speaker">{c.speaker === 'caller' ? 'Caller' : 'You'}</span>
        {c.speaker === 'caller' && voices > 1 && c.voice ? (
          <Chip tone="voice" icon="anotherVoice">
            voice {c.voice}
          </Chip>
        ) : null}
        <time className="lc-time mono">{time}</time>
      </header>
      {c.source && (
        <p className="lc-source" lang={c.sourceLanguage && c.sourceLanguage !== 'und' ? c.sourceLanguage : undefined}>
          {c.sourceLanguage ? <LanguageChip code={c.sourceLanguage} /> : null} <DoseText text={c.source} guardWords={guardWords} />
        </p>
      )}
      {c.translation && !held && (
        <p className="lc-translation" lang={c.translationLanguage ?? undefined}>
          <DoseText text={c.translation} guardWords={guardWords} />
        </p>
      )}
      {c.outcome === 'held' && c.held && <HeldCard speaker={c.speaker} held={c.held} ack={ack} onAck={(how) => onAck(c.key, how)} callerLanguage={callerLanguage} />}
      {c.outcome === 'no_translation' && <NoTranslationBlock speaker={c.speaker} ack={ack} onAck={(how) => onAck(c.key, how)} callerLanguage={callerLanguage} />}
      {!held && <StatusRow c={c} />}
      {c.flag && <FlagCard flag={c.flag} ack={flagAck} {...(c.flag.kind === 'before' ? {} : { onAck: (how: 'read_back' | 'asked_repeat') => onFlagAck(c.key, how) })} />}
    </article>
  );
});

/** Two slots, Caller and You; a final from one speaker clears only that speaker's slot. */
export function InterimSlots({ interim, listening }: { interim: Record<Speaker, InterimLine | null>; listening: boolean }) {
  return (
    <div className="lc-interims" aria-hidden={!interim.caller && !interim.operator ? true : undefined}>
      {(['caller', 'operator'] as const).map((s) => {
        const line = interim[s];
        return (
          <div key={s} className={['lc-interim', `is-${s}`, line && 'has-text'].filter(Boolean).join(' ')}>
            <span className="lc-interim-who">{s === 'caller' ? 'Caller' : 'You'}</span>
            {line ? (
              <span className="lc-interim-text">{line.text}</span>
            ) : (
              <span className="lc-interim-text muted">{listening ? 'listening' : 'not listening'}</span>
            )}
            {listening && (
              <span className={['lc-dots', line && 'is-active'].filter(Boolean).join(' ')} aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Re-reads the browser clock while mounted: partial captions go stale without any new message. */
function useBrowserNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Whose turn it is (turn.ts): the caller speaking, their translation playing to you, your turn, and the
 * same for your words going out. A status region, so a screen reader hears "Your turn" too.
 */
export function TurnBar({ captions, interim }: { captions: Caption[]; interim: Record<Speaker, InterimLine | null> }) {
  const now = useBrowserNow(400);
  const t = turnOf(captions, interim, now);
  return (
    <div className={`lc-turn is-${t.next ?? 'none'} kind-${t.kind}`} role="status" aria-live="polite">
      <span className="lc-turn-dot" aria-hidden="true" />
      <span className="lc-turn-label">{t.label}</span>
      <span className="lc-turn-detail muted">{t.detail}</span>
    </div>
  );
}
