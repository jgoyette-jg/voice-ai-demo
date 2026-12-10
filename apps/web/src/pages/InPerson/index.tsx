/**
 * In person (docs/in-person.md): one tablet on the counter between a staff member and a patient. The
 * staff member picks the patient's language and starts a session; then each person holds their own
 * button to speak, and hears the other in their language from the tablet's speaker.
 *
 * Full screen, outside the desk's header and nav (App.tsx). The patient's half is turned to face across
 * the counter; "Side by side" turns it back for two people on the same side.
 */
import type { Lang } from '@desk/domain';
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/Button.tsx';
import { HoldToConfirm } from '../../components/HoldToConfirm.tsx';
import { claimCall, hangUpCall, startInPerson } from '../../lib/api.ts';
import type { CallJoin, Caption, InterimLine } from '../../lib/callRoom.ts';
import { useOperator } from '../../lib/operator.tsx';
import { usePackInfo } from '../../lib/packInfo.ts';
import { href } from '../../lib/routes.ts';
import { readJson, STORAGE_KEYS, writeJson } from '../../lib/storage.ts';
import { type Tablet, useTablet } from '../../lib/tablet.ts';
import type { Side } from '../../lib/talkGate.ts';
import { STRINGS } from './strings.ts';
import './inperson.css';

interface Session {
  callId: string;
  /** Null after a reload, until the tablet has asked for a token again. */
  join: CallJoin | null;
  staff: Lang;
  patient: Lang;
}

export default function InPersonPage() {
  const [session, setSession] = useState<Session | null>(() => {
    const kept = readJson<Omit<Session, 'join'> | null>(STORAGE_KEYS.inPerson, null, 'session');
    return kept?.callId ? { ...kept, join: null } : null;
  });
  const [notice, setNotice] = useState<string | null>(null);
  const change = (s: Session | null, why: string | null = null) => {
    // Never the token: a tablet that comes back asks for a new one.
    writeJson(STORAGE_KEYS.inPerson, s ? { callId: s.callId, staff: s.staff, patient: s.patient } : undefined, 'session');
    setNotice(why);
    setSession(s);
  };
  return session ? <SessionView key={session.callId} session={session} onEnded={(why) => change(null, why)} /> : <Start notice={notice} onStarted={(s) => change(s)} />;
}

/** How long to wait before asking to come back. */
const REJOIN_MS = 2000;

function Start({ notice, onStarted }: { notice: string | null; onStarted: (s: Session) => void }) {
  const { operatorId } = useOperator();
  const { languages } = usePackInfo();
  const [pending, setPending] = useState<Lang | null>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async (patient: Lang) => {
    if (!operatorId || !languages) return;
    setPending(patient);
    setError(null);
    const r = await startInPerson(patient, operatorId);
    setPending(null);
    if (r.ok) onStarted({ callId: r.data.call.id, join: { callId: r.data.call.id, url: r.data.url, token: r.data.token }, staff: languages.staff, patient });
    else setError(r.error);
  };

  const choices = languages?.callers.filter((l) => l !== languages.staff) ?? [];
  return (
    <div className="tablet-start">
      <h1>In-person interpreting</h1>
      {notice && <p role="status">{notice}</p>}
      <p className="tablet-start-lede">
        Tell the patient that a machine interprets, that it checks numbers and medicines before saying them, and that a human interpreter is available if they would rather. Then choose their language.
      </p>
      <div className="tablet-langs" role="group" aria-label="Patient's language">
        {choices.map((l) => (
          <Button key={l} variant="primary" size="large" lang={l} pending={pending === l} pendingLabel={STRINGS[l].starting} disabled={pending !== null} onClick={() => void start(l)}>
            {STRINGS[l].endonym}
          </Button>
        ))}
        {languages && choices.length === 0 && <p>This desk's pack interprets no other language.</p>}
        {!languages && <p>Loading the desk's languages…</p>}
      </div>
      {error && (
        <p className="tablet-error" role="alert">
          The session could not start: {error}
        </p>
      )}
      <a className="tablet-back" href={href.desk()}>
        Back to the desk
      </a>
    </div>
  );
}

function SessionView({ session, onEnded }: { session: Session; onEnded: (why: string | null) => void }) {
  const { operatorId } = useOperator();
  const [join, setJoin] = useState(session.join);
  const tablet = useTablet(join);
  const [faceToFace, setFaceToFace] = useState(true);
  const [ending, setEnding] = useState(false);

  // Come back after a reload, or a connection that LiveKit could not restore, while the session lasts:
  // the API keeps it for a grace (reconcile.ts), then ends it.
  const lost = !ending && !tablet.replaced && (join === null || tablet.connection === 'disconnected');
  const ended = useRef(onEnded);
  ended.current = onEnded;
  useEffect(() => {
    if (!lost || !operatorId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const comeBack = async () => {
      const r = await claimCall(session.callId, operatorId);
      if (!live) return;
      if (r.ok) setJoin({ callId: session.callId, url: r.data.url, token: r.data.token });
      else if (r.status >= 400 && r.status < 500) ended.current('The session has ended.');
      else timer = setTimeout(() => void comeBack(), REJOIN_MS);
    };
    timer = setTimeout(() => void comeBack(), join === null ? 0 : REJOIN_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [lost, operatorId, session.callId, join]);

  const end = async () => {
    setEnding(true);
    if (operatorId) await hangUpCall(session.callId, operatorId);
    onEnded(null);
  };

  const status =
    tablet.replaced
      ? 'This session is open on another tablet or tab.'
      : lost
        ? `Reconnecting…${tablet.error ? ` (${tablet.error})` : ''}`
        : tablet.mic === 'denied'
          ? 'The microphone is blocked. Allow it in the browser, then start again.'
          : tablet.mic === 'error'
            ? `The microphone could not start${tablet.error ? `: ${tablet.error}` : ''}`
            : tablet.connection !== 'connected'
              ? 'Connecting…'
              : !tablet.interpreterPresent
                ? 'Starting the interpreter…'
                : tablet.mic === 'starting'
                  ? 'Starting the microphone…'
                  : null;

  return (
    <div className={['tablet', faceToFace && 'is-face-to-face'].filter(Boolean).join(' ')}>
      <Half side="patient" lang={session.patient} tablet={tablet} />
      <div className="tablet-bar">
        <span className="tablet-status" role="status">
          {status ?? 'Ready'}
        </span>
        <Button variant="ghost" size="small" aria-pressed={faceToFace} onClick={() => setFaceToFace((f) => !f)}>
          {faceToFace ? 'Side by side' : 'Face to face'}
        </Button>
        <HoldToConfirm label="Hold to end session" variant="danger" onConfirm={end} pending={ending} pendingLabel="Ending…" />
      </div>
      <Half side="staff" lang={session.staff} tablet={tablet} />
    </div>
  );
}

/** One person's half: what they said, the other person's words in their language, and their button. */
function Half({ side, lang, tablet }: { side: Side; lang: Lang; tablet: Tablet }) {
  const t = STRINGS[lang];
  const mine = side === 'patient' ? 'caller' : 'operator';
  const lines = tablet.captions.captions.slice(-6);
  const interim: InterimLine | null = tablet.captions.interim[mine];
  const list = useRef<HTMLOListElement | null>(null);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const toNewest = () => el.scrollTo({ top: el.scrollHeight });
    toNewest();
    const resized = new ResizeObserver(toNewest); // the tablet was turned
    resized.observe(el);
    return () => resized.disconnect();
  }, [tablet.captions.captions, interim]);

  const ready = tablet.connection === 'connected' && tablet.mic === 'ok' && tablet.interpreterPresent;
  const held = tablet.holding === side;
  const otherHeld = tablet.holding !== null && !held;

  const down = (e: PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    tablet.press(side);
  };
  const up = () => tablet.release(side);
  const key = (e: KeyboardEvent<HTMLButtonElement>, pressed: boolean) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (pressed && !e.repeat) tablet.press(side);
    else if (!pressed) tablet.release(side);
  };

  return (
    <section className={`tablet-half is-${side}`} lang={lang} aria-label={side === 'patient' ? 'Patient' : 'Staff'}>
      <ol className="tablet-lines" ref={list} aria-live="polite">
        {lines.map((c) => (
          <Line key={c.key} caption={c} mine={c.speaker === mine} side={side} lang={lang} />
        ))}
        {interim && <li className="tablet-line is-mine is-interim">{interim.text}</li>}
      </ol>
      <button
        type="button"
        className={['tablet-talk', held && 'is-held'].filter(Boolean).join(' ')}
        disabled={!ready || otherHeld}
        aria-pressed={held}
        onPointerDown={down}
        onPointerUp={up}
        onPointerCancel={up}
        onLostPointerCapture={up}
        onKeyDown={(e) => key(e, true)}
        onKeyUp={(e) => key(e, false)}
        onContextMenu={(e) => e.preventDefault()}
      >
        {!ready ? t.starting : held ? t.speaking : otherHeld ? t.otherSpeaking : t.holdToSpeak}
      </button>
    </section>
  );
}

/**
 * One sentence, as this half sees it. Your own words, as heard; the other person's, translated into
 * your language. A sentence held by the guard: the staff member sees what changed and says it again;
 * the patient is told it is being checked, and hears nothing of it.
 */
function Line({ caption: c, mine, side, lang }: { caption: Caption; mine: boolean; side: Side; lang: Lang }) {
  const t = STRINGS[lang];
  const held = c.outcome === 'held' || c.outcome === 'no_translation';
  if (mine) {
    return (
      <li className={['tablet-line', 'is-mine', held && 'is-held'].filter(Boolean).join(' ')}>
        <span className="tablet-who">{t.you}</span> {c.source}
        {held && side === 'staff' && (
          <p className="tablet-held" role="alert">
            Not spoken{c.held?.heard ? `: heard ${c.held.heard}, translated ${c.held.translated ?? 'differently'}` : ''}. Say it again, or offer a human interpreter.
          </p>
        )}
        {held && side === 'patient' && <p className="tablet-held">{t.checking}</p>}
      </li>
    );
  }
  if (held) return <li className="tablet-line is-theirs is-pending">{t.heldForYou}</li>;
  if (!c.translation) return <li className="tablet-line is-theirs is-pending">…</li>;
  return (
    <li className="tablet-line is-theirs">
      <span className="tablet-who">{t.them}</span> {c.translation}
    </li>
  );
}
