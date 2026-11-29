/**
 * CallDock (48 px): the joined call on every non-call route. State glyph and word, 'ES to EN',
 * elapsed, held count, compact MicButton, 'Back to call'. Alarm-tinted when degraded or recovery
 * stopped. It never carries Return to queue or Hang up.
 *
 * GoToCallStrip: under the dock, a non-dismissible strip for a new held or no-translation item, or a
 * transition to degraded or recovery stopped, with 'Go to call'. It clears once the call route is seen.
 */
import { useEffect, useRef, useState } from 'react';
import { useCallSession } from '../../lib/callSession.tsx';
import { deriveAudibility, heldAnnouncement, languagePairShort, recoveryStopped, stateWords } from '../../lib/derive.ts';
import { clock2 } from '../../lib/format.ts';
import { href } from '../../lib/routes.ts';
import { Elapsed } from '../Mono.tsx';
import { MicButton } from '../MicButton.tsx';
import { Icon } from '../icons.tsx';

export function CallDock() {
  const { call, room, joined } = useCallSession();
  if (!joined) return null;
  const state = call?.state ?? 'claimed';
  const stopped = call ? recoveryStopped(call.state, call.lastAttempt) : false;
  const alarm = state === 'degraded' || stopped;
  const aud = deriveAudibility(room.connection === 'connected' ? state : 'joining', room.interpreter.present, room.session?.mode ?? null, { callerLanguage: call?.brief?.language ?? null });
  return (
    <div className={['call-dock', alarm && 'is-alarm'].filter(Boolean).join(' ')} role="region" aria-label="Your call">
      <span className="dock-state">
        <Icon name={alarm ? 'interpreterLost' : state === 'live' ? 'live' : 'pending'} size={18} className={state === 'live' && !alarm ? 'icon-filled' : undefined} />
        <span>{stopped ? stateWords('recovery_stopped') : stateWords(state)}</span>
      </span>
      <span className="dock-lang mono">{languagePairShort(call?.brief?.language ?? room.session?.callerLanguage)}</span>
      <span className="dock-elapsed">{room.joinedAt ? <Elapsed since={room.joinedAt} format={clock2} /> : call ? <Elapsed since={call.createdAt} format={clock2} /> : null}</span>
      <span className={['dock-held', room.unreadHeld > 0 && 'has-held'].filter(Boolean).join(' ')} aria-label={`${room.unreadHeld} held sentences not read back`}>
        <Icon name="held" size={18} />
        <span className="mono tick" key={room.unreadHeld}>
          {room.unreadHeld}
        </span>
      </span>
      <MicButton compact micOn={room.mic.on} audience={aud.micAudience} onToggle={room.setMic} />
      <a className={['btn', alarm ? 'btn-on-alarm' : 'btn-primary', 'dock-back'].join(' ')} href={href.liveCall(joined.callId)}>
        Back to call
      </a>
    </div>
  );
}

export function GoToCallStrip({ onCallRoute }: { onCallRoute: boolean }) {
  const { call, room, joined } = useCallSession();
  const seen = useRef(new Set<string>());
  const seenAlarm = useRef<string | null>(null);
  const [, force] = useState(0);
  const stopped = call ? recoveryStopped(call.state, call.lastAttempt) : false;
  const alarmKey = call && (call.state === 'degraded' || stopped) ? `${call.id}:${stopped ? 'stopped' : 'degraded'}:${call.bridgeAttempt}` : null;

  useEffect(() => {
    if (!onCallRoute) return;
    for (const a of room.attention) seen.current.add(a.key);
    seenAlarm.current = alarmKey;
    force((n) => n + 1);
  }, [onCallRoute, room.attention, alarmKey]);

  if (!joined || onCallRoute) return null;
  const fresh = room.attention.filter((a) => !a.ack && !seen.current.has(a.key));
  const alarmFresh = alarmKey !== null && seenAlarm.current !== alarmKey;
  if (!fresh.length && !alarmFresh) return null;
  const text = alarmFresh
    ? stopped
      ? 'Interpreter lost. Automatic replacement has stopped. You decide.'
      : 'Interpreter lost. The caller cannot hear you.'
    : heldAnnouncement(fresh[0]!.speaker, fresh[0]!.held) + (fresh.length > 1 ? ` (${fresh.length} new)` : '');
  return (
    <div className={['go-to-call', alarmFresh && 'is-alarm'].filter(Boolean).join(' ')} role="alert">
      <Icon name={alarmFresh ? 'interpreterLost' : fresh[0]?.kind === 'no_translation' ? 'noTranslation' : 'held'} size={20} />
      <span>{text}</span>
      <a className={['btn', 'btn-large', alarmFresh ? 'btn-on-alarm' : 'btn-primary'].join(' ')} href={href.liveCall(joined.callId)}>
        Go to call
      </a>
    </div>
  );
}
