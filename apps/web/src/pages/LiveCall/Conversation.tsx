/**
 * The conversation: role=log, polite. Caption pairs for the whole session in arrival order, caller on
 * the left on surface, 'You' on the right on operator-line, then the two interim slots. When the
 * operator has scrolled up the list does not follow; a 'Jump to latest (3 new)' pill appears.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../components/index.ts';
import type { AttentionItem, Caption, InterimLine } from '../../lib/callRoom.ts';
import { timeOfDay } from '../../lib/format.ts';
import type { Speaker } from '../../lib/types.ts';
import { CaptionPair, InterimSlots, TurnBar } from './Captions.tsx';
import type { FlagAcks } from './model.ts';

export interface ConversationHandle {
  jumpToLatest(): void;
}

export interface ConversationProps {
  captions: Caption[];
  interim: Record<Speaker, InterimLine | null>;
  voices: number;
  callerLanguage: string | null;
  attention: AttentionItem[];
  flagAcks: FlagAcks;
  onAck: (key: string, how: 'read_back' | 'asked_repeat') => void;
  onFlagAck: (key: string, how: 'read_back' | 'asked_repeat') => void;
  listening: boolean;
  /** English passthrough: no captions or dose checks. */
  passthrough: boolean;
  /** Browser ms of a rejoin after a reload: earlier captions were not kept. */
  rejoinedAt: number | null;
  connected: boolean;
}

const NEAR_BOTTOM_PX = 48;

export const Conversation = forwardRef<ConversationHandle, ConversationProps>(function Conversation(p, ref) {
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [unseen, setUnseen] = useState(0);
  const lastCount = useRef(p.captions.length);

  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
    atBottom.current = true;
    setUnseen(0);
  }, []);

  useImperativeHandle(ref, () => ({ jumpToLatest: () => toBottom(true) }), [toBottom]);

  // Follow new lines only while the operator is at the bottom.
  useLayoutEffect(() => {
    const added = p.captions.length - lastCount.current;
    lastCount.current = p.captions.length;
    if (atBottom.current) toBottom();
    else if (added > 0) setUnseen((n) => n + added);
  }, [p.captions, p.interim, toBottom]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      atBottom.current = near;
      if (near) setUnseen(0);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const ackOf = (key: string) => p.attention.find((a) => a.captionKey === key)?.ack ?? null;

  return (
    <section className="lc-conversation" aria-label="Conversation">
      <div className="lc-scroll" ref={scroller}>
        {p.rejoinedAt !== null && (
          <p className="lc-note">
            <Icon name="advisory" size={16} />
            <span>
              Captions from before <span className="mono">{timeOfDay(p.rejoinedAt)}</span> were not kept.
            </span>
          </p>
        )}
        {p.passthrough && (
          <div className="lc-card lc-passthrough" role="note">
            <Icon name="calls" size={20} />
            <p>English call: you talk to the caller directly. No captions or dose checks.</p>
          </div>
        )}
        <div className="lc-log" role="log" aria-live="polite" aria-relevant="additions" aria-label="Captions">
          {p.captions.map((c) => (
            <CaptionPair key={c.key} c={c} voices={p.voices} callerLanguage={p.callerLanguage} ack={ackOf(c.key)} flagAck={p.flagAcks[c.key] ?? null} onAck={p.onAck} onFlagAck={p.onFlagAck} />
          ))}
        </div>
        {!p.captions.length && !p.passthrough && (
          <p className="lc-empty muted">{p.connected ? (p.listening ? 'Captions appear here as each side speaks.' : 'Captions start once the interpreter joins.') : 'Connecting you to the call…'}</p>
        )}
      </div>
      {!p.passthrough && p.listening && <TurnBar captions={p.captions} interim={p.interim} />}
      {!p.passthrough && <InterimSlots interim={p.interim} listening={p.listening} />}
      {unseen > 0 && (
        <button type="button" className="lc-jump btn btn-primary" onClick={() => toBottom(true)}>
          <Icon name="chevronDown" size={16} />
          <span>
            Jump to latest (<span className="mono">{unseen}</span> new)
          </span>
        </button>
      )}
    </section>
  );
});

