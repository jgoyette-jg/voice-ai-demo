/**
 * StateBand: one primary full-width band (radius 0) and a compact chip row for the rest, in the
 * priority order of derive.deriveBand. Band actions are 48 px; any hang-up here uses HoldToConfirm.
 */
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Band, Button, Chip, HoldToConfirm, InlineError, type GlyphName, type Tone } from '../../components/index.ts';
import { type Band as BandModel, OPERATOR_GRACE_MS } from '../../lib/derive.ts';
import { clock } from '../../lib/format.ts';
import { useNow } from '../../lib/time.ts';

/** 'Connecting you to the call…': the room itself is still joining (not a derive.ts band). */
export const JOINING_BAND: BandModel = { kind: 'claimed', tone: 'neutral', title: 'Connecting you to the call…', chip: 'Joining' };

const CHIP: Record<BandModel['kind'], { tone: Tone; icon: GlyphName }> = {
  recovery_stopped: { tone: 'alarm', icon: 'interpreterLost' },
  degraded: { tone: 'alarm', icon: 'interpreterLost' },
  room_disconnected: { tone: 'alarm', icon: 'disconnected' },
  audio_blocked: { tone: 'check', icon: 'alert' },
  mic_denied: { tone: 'check', icon: 'micMuted' },
  another_voice: { tone: 'voice', icon: 'anotherVoice' },
  handover: { tone: 'handover', icon: 'handover' },
  s2s: { tone: 'held', icon: 'alreadyHeard' },
  passthrough: { tone: 'neutral', icon: 'calls' },
  claimed: { tone: 'neutral', icon: 'pending' },
  bridging: { tone: 'neutral', icon: 'pending' },
};

const ICON: Partial<Record<BandModel['kind'], GlyphName>> = {
  room_disconnected: 'disconnected',
  audio_blocked: 'alert',
  mic_denied: 'micMuted',
  s2s: 'alreadyHeard',
  passthrough: 'calls',
  claimed: 'pending',
  bridging: 'pending',
};

export interface StateBandProps {
  primary: BandModel | null;
  secondary: BandModel[];
  joining: boolean;
  /** Browser ms when each timed state began. */
  degradedSince: number | null;
  bridgingSince: number | null;
  disconnectedSince: number | null;
  roomError: string | null;
  onRejoin: () => Promise<string | null>;
  onEnableAudio: () => Promise<void>;
  onReturnToAi: () => Promise<string | null>;
  onHangUp: () => Promise<string | null>;
}

export function StateBand(p: StateBandProps) {
  const primary = p.joining ? JOINING_BAND : p.primary;
  const secondary = p.joining && p.primary && p.primary.kind !== 'claimed' && p.primary.kind !== 'bridging' ? [p.primary, ...p.secondary] : p.secondary;
  return (
    <div className="lc-band">
      {primary && <PrimaryBand key={primary.kind + primary.title} band={primary} {...p} />}
      {secondary.length > 0 && (
        <ul className="lc-band-chips" aria-label="Also true now">
          {secondary.map((b) => (
            <li key={b.kind}>
              <Chip tone={CHIP[b.kind].tone} icon={CHIP[b.kind].icon} title={b.title}>
                {b.chip}
              </Chip>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PrimaryBand({ band, degradedSince, bridgingSince, disconnectedSince, roomError, onRejoin, onEnableAudio, onReturnToAi, onHangUp }: StateBandProps & { band: BandModel }) {
  useNow(); // ticks the countdowns once a second
  const browserNow = Date.now();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<null | 'rejoin' | 'return' | 'hangup' | 'audio'>(null);
  const enableRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (band.kind === 'audio_blocked') enableRef.current?.focus();
  }, [band.kind]);

  const run = async (what: 'rejoin' | 'return' | 'hangup', fn: () => Promise<string | null>) => {
    setPending(what);
    setError(null);
    const err = await fn();
    setPending(null);
    setError(err);
  };

  const onAlarm = band.tone === 'alarm';
  const rejoin = (
    <Button size="large" className={onAlarm ? 'btn-on-alarm' : undefined} variant={onAlarm ? 'secondary' : 'primary'} icon="retry" pending={pending === 'rejoin'} pendingLabel="Rejoining…" onClick={() => void run('rejoin', onRejoin)}>
      Rejoin
    </Button>
  );

  let title: ReactNode = band.title;
  let detail: ReactNode = band.detail;
  let actions: ReactNode = null;

  switch (band.kind) {
    case 'recovery_stopped':
      actions = (
        <>
          <HoldToConfirm label="Hold to return to the AI" variant="outline" className="lc-on-alarm" onConfirm={() => run('return', onReturnToAi)} pending={pending === 'return'} pendingLabel="Returning…" disabled={pending !== null} />
          <Button size="large" disabled disabledReason="Planned: the desk cannot schedule a callback yet">
            Schedule callback
          </Button>
          <HoldToConfirm label="Hold to hang up" onConfirm={() => run('hangup', onHangUp)} pending={pending === 'hangup'} pendingLabel="Ending call…" disabled={pending !== null} />
        </>
      );
      break;
    case 'degraded':
      detail = (
        <>
          {band.detail}
          {degradedSince !== null && (
            <span className="lc-band-time" aria-hidden="true">
              {' '}
              Lost <span className="mono">{clock(browserNow - degradedSince)}</span> ago.
            </span>
          )}
        </>
      );
      break;
    case 'room_disconnected': {
      const left = disconnectedSince === null ? null : OPERATOR_GRACE_MS - (browserNow - disconnectedSince);
      title =
        left !== null && left > 0 ? (
          <>
            You left the call room. The call returns to the queue in <span className="mono" aria-hidden="true">{clock(left + 999)}</span>
            <span className="visually-hidden">{Math.round(OPERATOR_GRACE_MS / 1000)} seconds</span> unless you rejoin.
          </>
        ) : (
          <>You left the call room. The call may already be back in the queue. Rejoin to take it again if it is still yours.</>
        );
      detail = roomError ? <>Could not connect: {roomError}</> : undefined;
      actions = rejoin;
      break;
    }
    case 'audio_blocked':
      actions = (
        <Button
          ref={enableRef}
          size="large"
          variant="primary"
          icon="micOn"
          pending={pending === 'audio'}
          pendingLabel="Enabling…"
          onClick={async () => {
            setPending('audio');
            await onEnableAudio().catch(() => {});
            setPending(null);
          }}
        >
          Enable audio
        </Button>
      );
      break;
    case 'mic_denied':
      detail = (
        <ol className="lc-steps">
          <li>Select the site icon at the left of the address bar.</li>
          <li>Set Microphone to Allow.</li>
          <li>Press Rejoin.</li>
        </ol>
      );
      actions = rejoin;
      break;
    case 'bridging':
      if (bridgingSince !== null) {
        const ms = browserNow - bridgingSince;
        title = (
          <>
            {band.title}
            <span aria-hidden="true">
              {' '}
              · <span className="mono">{clock(ms)}</span>
            </span>
          </>
        );
        if (ms > 20_000) detail = 'Taking longer than usual.';
      }
      break;
    default:
      break;
  }

  return (
    <>
      <Band tone={band.tone} icon={ICON[band.kind]} title={title} detail={detail} actions={actions} live={band.tone === 'alarm' ? 'assertive' : 'polite'} className={`lc-band-${band.kind}`} />
      {error && (
        <div className="lc-band-error">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </>
  );
}

