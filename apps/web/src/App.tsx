import { useEffect, useState } from 'react';
import { type Call, claim, hangUp, release, useCalls } from './api.ts';
import { useCallRoom, type GuardCounts, type SentenceTiming } from './useCallRoom.ts';
import { PacksPage } from './Packs.tsx';

const STATE_LABEL: Record<Call['state'], string> = {
  queued: 'Queued',
  dialing: 'Dialing',
  ai_active: 'With AI',
  offered: 'Waiting for a person',
  claimed: 'Claimed',
  bridging: 'Connecting interpreter',
  live: 'Live',
  degraded: 'Interpreter lost: replacing',
  ended: 'Ended',
};
const WITH_OPERATOR: Call['state'][] = ['claimed', 'bridging', 'live', 'degraded'];

function useOperatorId(): [string, (v: string) => void] {
  const [id, setId] = useState(() => localStorage.getItem('operatorId') ?? '');
  return [id, (v) => (localStorage.setItem('operatorId', v), setId(v))];
}

export function App() {
  const { calls, connected } = useCalls();
  const [operatorId, setOperatorId] = useOperatorId();
  const [joined, setJoined] = useState<{ callId: string; url: string; token: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<'calls' | 'packs'>(() => (location.hash === '#packs' ? 'packs' : 'calls'));
  const show = (v: 'calls' | 'packs') => ((location.hash = v === 'packs' ? 'packs' : ''), setView(v));
  const active = joined ? calls.find((c) => c.id === joined.callId) : undefined;

  // The call ended or went back to the queue without us: leave the room.
  useEffect(() => {
    if (joined && active && !WITH_OPERATOR.includes(active.state)) {
      setJoined(null);
      setNotice(active.state === 'ended' ? 'The call ended.' : 'The call went back to the queue.');
    }
  }, [joined, active?.state]);

  const take = async (call: Call) => {
    setNotice(null);
    const result = await claim(call.id, operatorId);
    if (result.status === 'ok') setJoined({ callId: call.id, url: result.url, token: result.token });
    else setNotice(`Someone else has that call (${STATE_LABEL[result.call.state].toLowerCase()}).`);
  };

  if (!operatorId) return <SignIn onDone={setOperatorId} />;

  return (
    <div className="desk">
      <header>
        <h1>Call desk</h1>
        <span className={connected ? 'dot ok' : 'dot'} title={connected ? 'Live updates' : 'Reconnecting to the API'} />
        <nav>
          <button className={view === 'calls' ? 'tab on' : 'tab'} onClick={() => show('calls')}>Calls</button>
          <button className={view === 'packs' ? 'tab on' : 'tab'} onClick={() => show('packs')} disabled={!!joined}>Packs</button>
        </nav>
        <span className="who">
          {operatorId} <button className="link" onClick={() => setOperatorId('')} disabled={!!joined}>switch</button>
        </span>
      </header>
      {notice && <p className="notice">{notice}</p>}
      {view === 'packs' ? <PacksPage /> : (
      <main>
        <section className="queue">
          <h2>Calls</h2>
          {calls.length === 0 && <p className="empty">No calls right now.</p>}
          {calls.map((c) => (
            <CallRow
              key={c.id}
              call={c}
              mine={c.operatorId === operatorId}
              busy={!!joined}
              onClaim={() => void take(c)}
            />
          ))}
        </section>
        <section className="panel">
          {joined && active ? (
            <ActiveCall call={active} join={joined} operatorId={operatorId} onLeave={() => setJoined(null)} />
          ) : (
            <p className="empty">Claim a call to talk to the caller through the interpreter.</p>
          )}
        </section>
      </main>
      )}
    </div>
  );
}

/** Re-renders once a second, for durations shown on screen. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const duration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

function CallRow({ call, mine, busy, onClaim }: { call: Call; mine: boolean; busy: boolean; onClaim: () => void }) {
  const waiting = duration(useNow() - Date.parse(call.createdAt));
  const rejoin = mine && WITH_OPERATOR.includes(call.state);
  return (
    <article className={`call ${call.state}`}>
      <div className="row">
        <span className={`badge ${call.state}`}>{STATE_LABEL[call.state]}</span>
        <span className="muted">{call.direction} · {waiting}{call.pack ? ` · ${call.pack.id} v${call.pack.version}` : ''}</span>
      </div>
      {call.brief && (
        <div className="brief">
          <p>{call.brief.reason}</p>
          <p className="muted">Language: {call.brief.language === 'und' ? 'unknown' : call.brief.language}</p>
          {call.brief.facts.length > 0 && <ul>{call.brief.facts.map((f) => <li key={f}>{f}</li>)}</ul>}
        </div>
      )}
      {(call.state === 'offered' || call.state === 'ai_active' || rejoin) && !busy && (
        <button onClick={onClaim} className={call.state === 'ai_active' ? 'secondary' : undefined}>
          {rejoin ? 'Rejoin' : call.state === 'ai_active' ? 'Take over' : 'Claim'}
        </button>
      )}
      {call.operatorId && !mine && <p className="muted">With {call.operatorId}</p>}
    </article>
  );
}

const STAGES = [
  { key: 'stt', label: 'speech to text' },
  { key: 'commit', label: 'waiting for the sentence to end' },
  { key: 'llm', label: 'translation' },
  { key: 'tts', label: 'voice' },
  { key: 'queue', label: 'waiting behind earlier sentences' },
] as const;
const SCALE_MS = 3000;
const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const ms = (x: number | undefined) => (x === undefined ? '–' : x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${Math.round(x)} ms`);

/**
 * Measured on this call: for each sentence, the time from the end of the speaker's speech until the
 * listener hears the translation, split into stages. The same numbers go to Postgres and the traces.
 */
function LatencyPanel(props: { timings: SentenceTiming[]; guard: GuardCounts }) {
  const { timings, guard } = props;
  const recent = timings.slice(-8).reverse();
  const med = (d: 'caller' | 'operator') => median(timings.filter((t) => t.direction === d).map((t) => t.total));
  const checked = guard.voiced + guard.retried + guard.held;
  return (
    <section className="latency" aria-label="Latency on this call">
      <div className="latency-head">
        <h3>Delay on this call</h3>
        <dl className="latency-sum">
          <div><dt>Caller to you</dt><dd>{ms(med('caller'))}</dd></div>
          <div><dt>You to caller</dt><dd>{ms(med('operator'))}</dd></div>
          <div><dt>Doses checked</dt><dd>{checked ? `${guard.voiced + guard.retried} spoken${guard.retried ? ` (${guard.retried} after a retry)` : ''}${guard.held ? `, ${guard.held} held back` : ''}` : '–'}</dd></div>
        </dl>
      </div>
      {recent.length === 0 ? (
        <p className="muted">Timings appear after the first translated sentence. Median of the sentences so far; each bar runs from the end of the speech to the first translated audio, on a 3 s scale.</p>
      ) : (
        <ul className="bars">
          {recent.map((t) => (
            <li key={t.at}>
              <span className="who">{t.direction === 'caller' ? 'Caller' : 'You'}</span>
              <span className="bar" title={STAGES.map((s) => `${s.label}: ${ms(t[s.key])}`).join(' · ')}>
                {STAGES.map((s) => (
                  <i key={s.key} className={`seg ${s.key}`} style={{ width: `${Math.min(100, (Math.max(0, t[s.key]) / SCALE_MS) * 100)}%` }} />
                ))}
              </span>
              <span className="total">{ms(t.total)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="legend">
        {STAGES.map((s) => (
          <span key={s.key}><i className={`seg ${s.key}`} /> {s.label}</span>
        ))}
      </p>
    </section>
  );
}

function ActiveCall(props: { call: Call; join: { url: string; token: string }; operatorId: string; onLeave: () => void }) {
  const { call, join, operatorId, onLeave } = props;
  const { status, setMic, startAudio, captions, interim, voices, timings, guard } = useCallRoom(join);
  const callerLabel = (voice?: number) => (voices > 1 && voice ? `Caller · voice ${voice}` : 'Caller');
  return (
    <div className="active">
      <div className="row">
        <span className={`badge ${call.state}`}>{STATE_LABEL[call.state]}</span>
        {call.bridgeAttempt > 1 && <span className="muted">interpreter #{call.bridgeAttempt}</span>}
      </div>
      <dl>
        <dt>Room</dt>
        <dd>{status.connection}</dd>
        <dt>Caller</dt>
        <dd>{status.callerPresent ? 'on the line (original voice, quieter)' : 'not connected'}</dd>
        <dt>Interpreter</dt>
        <dd>{status.interpreterPresent ? 'connected' : 'waiting…'}</dd>
        <dt>Your mic</dt>
        <dd>{status.micOn ? 'on, heard only by the interpreter' : 'off'}</dd>
      </dl>
      {voices > 1 && (
        <p className="warn">Another voice is on the caller's line. Confirm who is speaking, and read doses back before acting on them.</p>
      )}
      <div className="captions" aria-live="polite">
        {captions.length === 0 && !interim && <p className="muted">Captions appear here as people speak.</p>}
        {captions.map((l) => (
          <p key={l.id} className={l.speaker}>
            <span className="who">{l.speaker === 'caller' ? callerLabel(l.voice) : 'You'}</span> {l.source}
            {l.translation && <span className="translation">{l.translation}</span>}
            {l.blocked && <span className="blocked">{l.blocked}</span>}
            {l.flag && <span className="flag">Check: {l.flag}</span>}
          </p>
        ))}
        {interim && (
          <p className={`${interim.speaker} interim`}>
            <span className="who">{interim.speaker === 'caller' ? 'Caller' : 'You'}</span> {interim.text}
          </p>
        )}
      </div>
      <LatencyPanel timings={timings} guard={guard} />
      {call.state === 'degraded' && (
        <p className="warn">The interpreter dropped. You can still hear the caller; a new interpreter is on its way.</p>
      )}
      {status.error && <p className="warn">{status.error}</p>}
      {status.needsClick && <button onClick={() => void startAudio()}>Enable audio</button>}
      <div className="actions">
        <button onClick={() => void setMic(!status.micOn)}>{status.micOn ? 'Mute' : 'Unmute'}</button>
        <button onClick={() => void release(call.id, operatorId).then(onLeave)}>Return to queue</button>
        <button className="danger" onClick={() => void hangUp(call.id, operatorId).then(onLeave)}>Hang up</button>
      </div>
    </div>
  );
}

function SignIn({ onDone }: { onDone: (id: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <form className="signin" onSubmit={(e) => (e.preventDefault(), /^[\w.-]{1,64}$/.test(value) && onDone(value))}>
      <h1>Call desk</h1>
      <label>
        Operator name <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="e.g. ana" />
      </label>
      <button type="submit">Start</button>
      <p className="muted">Demo only: no sign-in, synthetic data.</p>
    </form>
  );
}
