/**
 * CallHeader (64 px): direction and 'Caller', the language pair, StateBadge, elapsed; the
 * InterpreterChip, the pack pin and the room connection chip. AudibilityLine directly under it.
 */
import { Chip, Elapsed, Icon, StateBadge } from '../../components/index.ts';
import type { CallRoom } from '../../lib/callRoom.ts';
import type { Audibility, BadgeState } from '../../lib/derive.ts';
import { languagePair } from '../../lib/derive.ts';
import { clock2, packPin } from '../../lib/format.ts';
import { useDeskAlerts } from '../../lib/alerts.tsx';
import { useNow } from '../../lib/time.ts';
import type { CallSummary } from '../../lib/types.ts';

export function InterpreterChip({ call, room }: { call: CallSummary | undefined; room: CallRoom }) {
  const s = room.session;
  const n = call?.bridgeAttempt ?? room.interpreter.attempt ?? 0;
  const chips = [];
  if (s?.mode === 'passthrough')
    chips.push(
      <Chip key="mode" icon="calls">
        English call: no interpretation
      </Chip>,
    );
  else if (n > 0)
    chips.push(
      <Chip key="n" tone={room.interpreter.present ? 'neutral' : 'stale'}>
        Interpreter <span className="mono">#{n}</span>
        {!room.interpreter.present && (call?.state === 'bridging' || call?.state === 'degraded') ? ' requested' : null}
      </Chip>,
    );
  else chips.push(<Chip key="n" tone="stale">No interpreter yet</Chip>);
  if (call?.pendingAttempt != null)
    chips.push(
      <Chip key="handover" tone="handover" icon="handover">
        <span className="mono">
          #{call.bridgeAttempt} to #{call.pendingAttempt}
        </span>{' '}
        at next pause
      </Chip>,
    );
  if (!s)
    chips.push(
      <Chip key="engine" tone="stale">
        engine not reported
      </Chip>,
    );
  else if (s.engine === 's2s')
    chips.push(
      <Chip key="engine" tone="held" icon="alreadyHeard">
        Speech-to-speech: not checked before speaking
      </Chip>,
    );
  return <span className="lc-interp">{chips}</span>;
}

function RoomChip({ room }: { room: CallRoom }) {
  useNow();
  switch (room.connection) {
    case 'connected':
      return (
        <Chip tone="live" icon="live" className="lc-room-chip">
          Room connected
        </Chip>
      );
    case 'reconnecting':
      return (
        <Chip tone="check" icon="pending" className="lc-room-chip">
          Room reconnecting{room.reconnectingSince !== null ? <span className="mono"> {Math.max(0, Math.round((Date.now() - room.reconnectingSince) / 1000))} s</span> : null}
        </Chip>
      );
    case 'disconnected':
      return (
        <Chip tone="alarm" icon="disconnected" className="lc-room-chip">
          Room disconnected
        </Chip>
      );
    default:
      return (
        <Chip tone="stale" icon="pending" className="lc-room-chip">
          Room connecting
        </Chip>
      );
  }
}

export function CallHeader({ call, room, badge, stale, callerLanguage, aud }: { call: CallSummary | undefined; room: CallRoom; badge: BadgeState; stale: boolean; callerLanguage: string | null; aud: Audibility }) {
  const outbound = call?.direction === 'outbound';
  return (
    <>
      <header className="lc-header">
        <div className="lc-header-main">
          <span className="lc-dir">
            <Icon name={outbound ? 'outbound' : 'inbound'} size={20} />
            <span>{outbound ? 'Outbound' : 'Inbound'}</span>
          </span>
          <h1 className="lc-title">Caller</h1>
          <span className="lc-pair-lang">{languagePair(callerLanguage)}</span>
          <StateBadge state={badge} stale={stale} />
          <span className="lc-elapsed" title={room.joinedAt ? 'Time since you joined' : 'Time since the call began'}>
            <Icon name="clock" size={16} />
            {room.joinedAt ? <Elapsed since={room.joinedAt} format={clock2} /> : call ? <Elapsed since={call.createdAt} format={clock2} /> : <span className="mono">--:--</span>}
          </span>
        </div>
        <div className="lc-header-side">
          <InterpreterChip call={call} room={room} />
          <Chip mono title="The pack this call uses, start to finish">
            {packPin(call?.pack)}
          </Chip>
          <RoomChip room={room} />
          {room.mic.fellBack && (
            <Chip tone="check" icon="advisory" className="lc-room-chip" title="The chosen microphone stopped (unplugged or turned off). Pick another in Settings.">
              Microphone unplugged: using the browser default
            </Chip>
          )}
        </div>
      </header>
      <AudibilityLine aud={aud} />
    </>
  );
}

/**
 * The one sentence an operator trusts most. When models are refused for credits, the interpreter
 * cannot turn their words into Spanish, so "the caller hears you through the interpreter" would be false.
 */
function AudibilityLine({ aud }: { aud: Audibility }) {
  const refused = useDeskAlerts().alerts.some((a) => a.kind === 'credits');
  const cut = refused && aud.micAudience !== 'nobody' && /through the interpreter/.test(aud.sentence);
  return (
    <p className={['lc-audibility', cut && 'is-refused'].filter(Boolean).join(' ')} aria-live="polite">
      <Icon name={aud.micAudience === 'nobody' || cut ? 'micNobody' : 'micOn'} size={20} />
      <span>{cut ? 'The caller cannot hear you: the interpreter’s models are refusing requests (out of credits or quota), so nothing is translated.' : aud.sentence}</span>
    </p>
  );
}
