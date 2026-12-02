/**
 * The scripted demo call room for ?demo. It plays the interpreter's side of a call into the same
 * CaptionStore the real room uses (lib/callRoom.real.ts), as the same wire messages, so the
 * workspace cannot tell the two apart:
 *   - a Spanish caller talking about doses, translations both ways, interim slots for both speakers,
 *     per-direction stage timings, guard counts, and playback for spoken sentences,
 *   - one held sentence (numbers: heard [850], translated [500]) that lands in attention,
 *   - one already-heard flag on an operator sentence,
 *   - a second voice (voice 2) on the caller's line,
 *   - a degraded moment: the interpreter is lost, a replacement is requested and joins,
 *   - one sentence with no translation, then a planned handover to a fresh interpreter.
 * An English call (brief language 'en') runs in passthrough: no captions, no dose checks.
 *
 * Extra room states for checking the screen, as `&room=` next to ?demo:
 *   stopped       the interpreter is lost at attempt 20 and recovery stops
 *   disconnected  the operator's room connection drops 20 s in
 *   blocked       the browser blocked call audio (Enable audio)
 *   micdenied     no microphone permission
 *   error         the room connection fails to start (Rejoin)
 *   s2s           a speech-to-speech interpreter: every flag is already heard
 *
 * The call's state comes from the desk stream; the demo transport moves claimed, bridging, live,
 * and this script patches it (patchDemoCall) for the degraded moment and the handover.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CallJoin, CallRoom, UseCallRoomOptions } from './callRoom.ts';
import { IDLE_CALL_ROOM } from './callRoom.ts';
import { CaptionStore, composeRoom, type ConnectionState, INITIAL_CONNECTION, TOPICS, useAcks, type WireCaption, type WireGuard, type WireMetric } from './callRoom.real.ts';
import { getDemoCall, patchDemoCall } from './demo/transport.ts';
import { MAX_BRIDGE_ATTEMPTS } from './derive.ts';
import type { SessionMessage, Speaker } from './types.ts';

type RoomVariant = 'normal' | 'stopped' | 'disconnected' | 'blocked' | 'micdenied' | 'error' | 's2s';

const ROOM_VARIANT: RoomVariant = (() => {
  try {
    const v = new URLSearchParams(window.location.search).get('room');
    return v === 'stopped' || v === 'disconnected' || v === 'blocked' || v === 'micdenied' || v === 'error' || v === 's2s' ? v : 'normal';
  } catch {
    return 'normal';
  }
})();

const HELD_TEXT = 'Not spoken: numbers: heard [850], translated [500]. Ask them to repeat it, or read it back.';
const NO_TRANSLATION_TEXT = 'Not spoken: no translation came back. Ask them to repeat it.';

interface Line {
  speaker: Speaker;
  source: string;
  /** What the interim slot shows first. */
  partial: string;
  translation?: string;
  voice?: number;
  /** Not spoken: the guard held it. */
  held?: boolean;
  /** No translation came back. */
  empty?: boolean;
  /** The guard checked it before speaking (numbers or a medication). */
  guarded?: boolean;
  retried?: boolean;
  /** Spoken, then flagged. */
  flag?: string;
  stages: [number, number, number, number, number];
}

const SPANISH: Array<[number, Line]> = [
  [6_000, { speaker: 'caller', partial: '¿Me puede decir', source: '¿Me puede decir si tomo la pastilla con comida?', translation: 'Can you tell me if I take the pill with food?', stages: [310, 120, 420, 260, 40] }],
  [12_500, { speaker: 'operator', partial: 'Yes, take', source: 'Yes, take metformin with your evening meal.', translation: 'Sí, tome la metformina con la cena.', guarded: true, stages: [280, 110, 690, 240, 30] }],
  [19_000, { speaker: 'caller', partial: 'Tomo 500', source: 'Tomo 500 miligramos dos veces al día.', translation: 'I take 500 milligrams twice a day.', guarded: true, retried: true, stages: [330, 130, 1180, 250, 60] }],
  [25_500, { speaker: 'caller', voice: 2, partial: 'No, son ochocientos', source: 'No, son ochocientos cincuenta miligramos.', held: true, guarded: true, stages: [300, 140, 1020, 0, 0] }],
  [31_500, { speaker: 'operator', partial: 'Please read me', source: 'Please read me the number on the bottle.', translation: 'Por favor, léame dos veces el número de la botella.', flag: 'the translation added "dos veces" (twice)', stages: [260, 100, 520, 230, 20] }],
  [37_000, { speaker: 'caller', voice: 1, partial: 'Ella lo sabe', source: 'Ella lo sabe mejor.', translation: 'She knows better.', stages: [290, 120, 400, 250, 30] }],
  // 42 s: the interpreter is lost; 48 s: the replacement joins.
  [52_000, { speaker: 'caller', voice: 2, partial: '¿Y la de la noche', source: '¿Y la de la noche también?', empty: true, stages: [310, 120, 2900, 0, 0] }],
  [58_000, { speaker: 'operator', partial: 'Could you repeat', source: 'Could you repeat that, please?', translation: '¿Puede repetirlo, por favor?', stages: [250, 100, 380, 220, 20] }],
  [63_500, { speaker: 'caller', voice: 2, partial: 'Sí, la de la noche', source: 'Sí, la de la noche también son ochocientos cincuenta.', translation: 'Yes, the evening one is also eight hundred fifty.', guarded: true, stages: [320, 130, 1240, 260, 50] }],
];

const DEGRADE_AT = 42_000;
const RECOVER_AT = 48_000;
const HANDOVER_AT = 72_000;
const HANDOVER_DONE_AT = 78_000;

export function useDemoCallRoom(join: CallJoin | null, options: UseCallRoomOptions): CallRoom {
  const callId = join?.callId ?? null;
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);
  const attempt = useRef(options.bridgeAttempt);
  attempt.current = options.bridgeAttempt;
  const store = useRef<{ callId: string; store: CaptionStore } | null>(null);
  if (callId && store.current?.callId !== callId) store.current = { callId, store: new CaptionStore(() => Math.max(1, attempt.current)) };
  const conn = useRef<ConnectionState>(INITIAL_CONNECTION);
  const [acks, acknowledge] = useAcks(callId);
  const [nonce, setNonce] = useState(0);
  const speaking = useRef(false);

  const patch = useCallback(
    (p: Partial<ConnectionState>) => {
      conn.current = { ...conn.current, ...p };
      bump();
    },
    [bump],
  );

  useEffect(() => {
    if (!callId || !store.current) return;
    const s = store.current.store;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const at = (ms: number, run: () => void) => timers.push(setTimeout(run, ms));
    const feed = (topic: string, msg: object) => {
      if (s.receive(topic, msg)) bump();
    };
    const call = () => getDemoCall(callId);
    const current = () => Math.max(1, call()?.bridgeAttempt ?? attempt.current);
    const english = (() => {
      const c = call();
      return (c?.brief?.language ?? c?.outbound?.language) === 'en';
    })();
    const s2s = ROOM_VARIANT === 's2s';
    const session = (a: number, language: string | null): SessionMessage => ({
      engine: s2s ? 's2s' : 'cascade',
      mode: english ? 'passthrough' : 'translating',
      attempt: a,
      callerLanguage: english ? 'en' : language,
      guard: !english && !s2s,
      diarize: !english && !s2s,
    });
    let interpreterOn = false;
    const present = (on: boolean, standby = false) => {
      interpreterOn = on;
      patch({ interpreter: { present: on, attempt: on ? current() : null, standbyPresent: standby } });
    };

    if (ROOM_VARIANT === 'error') return () => timers.forEach(clearTimeout);

    // The interpreter joins once the call is live (the demo transport moves it at 4.5 s). A call this
    // operator already held and rejoined does not move on its own: move it.
    at(4_700, () => {
      const c = call();
      if (c && (c.state === 'claimed' || c.state === 'bridging')) patchDemoCall(callId, { state: 'live', bridgeAttempt: Math.max(1, c.bridgeAttempt), lastAttempt: Math.max(1, c.lastAttempt ?? c.bridgeAttempt) });
      present(true);
      feed(TOPICS.session, session(current(), call()?.brief?.language === 'und' ? null : 'es'));
    });

    if (!english) {
      let n = 0;
      const ids = new Map<Line, string>();
      for (const [t, line] of SPANISH) {
        at(t, () => {
          if (!interpreterOn) return;
          const id = `${current()}:${++n}`;
          ids.set(line, id);
          if (line.speaker === 'operator') speaking.current = true;
          feed(TOPICS.captions, { id: `${current()}:0`, speaker: line.speaker, kind: 'interim', language: line.speaker === 'caller' ? 'es' : 'en', text: line.partial } satisfies WireCaption);
        });
        at(t + 1_100, () => {
          const id = ids.get(line);
          if (!id) return;
          speaking.current = false;
          feed(TOPICS.captions, { id, speaker: line.speaker, kind: 'source', language: line.speaker === 'caller' ? 'es' : 'en', text: line.source, ...(line.voice ? { voice: line.voice } : {}) } satisfies WireCaption);
          if (n === 1 && call()?.brief?.language === 'und') feed(TOPICS.session, session(current(), 'es'));
        });
        at(t + 1_100 + line.stages.slice(0, 3).reduce((a, b) => a + b, 0), () => {
          const id = ids.get(line);
          if (!id) return;
          const to = line.speaker === 'caller' ? 'en' : 'es';
          const [stt, commit, llm, tts, queue] = line.stages;
          if (line.held) {
            feed(TOPICS.guard, { captionId: id, attempt: current(), direction: line.speaker, outcome: 'held', kind: 'before', reasons: [{ kind: 'numbers', heard: ['850'], translated: ['500'] }] } satisfies WireGuard);
            feed(TOPICS.metrics, { type: 'guard', direction: line.speaker, voiced: false, retried: false } satisfies WireMetric);
            feed(TOPICS.captions, { id, speaker: line.speaker, kind: 'blocked', language: to, text: HELD_TEXT } satisfies WireCaption);
            return;
          }
          if (line.empty) {
            feed(TOPICS.captions, { id, speaker: line.speaker, kind: 'blocked', language: to, text: NO_TRANSLATION_TEXT } satisfies WireCaption);
            feed(TOPICS.guard, { captionId: id, attempt: current(), direction: line.speaker, outcome: 'empty', kind: null, reasons: [] } satisfies WireGuard);
            return;
          }
          if (line.guarded) {
            feed(TOPICS.guard, { captionId: id, attempt: current(), direction: line.speaker, outcome: line.retried ? 'retried' : 'voiced', kind: s2s ? 's2s' : 'before', reasons: [] } satisfies WireGuard);
            feed(TOPICS.metrics, { type: 'guard', direction: line.speaker, voiced: true, retried: !!line.retried } satisfies WireMetric);
          }
          feed(TOPICS.captions, { id, speaker: line.speaker, kind: 'translation', language: to, text: line.translation ?? '' } satisfies WireCaption);
          feed(TOPICS.metrics, { type: 'stages', direction: line.speaker, stt, commit, llm, tts, queue, total: stt + commit + llm + tts + queue } satisfies WireMetric);
          if (line.flag) {
            feed(TOPICS.captions, { id, speaker: line.speaker, kind: 'flag', language: to, text: line.flag } satisfies WireCaption);
            feed(TOPICS.guard, { captionId: id, attempt: current(), direction: line.speaker, outcome: 'voiced', kind: s2s ? 's2s' : 'after', reasons: [{ kind: 'numbers', heard: [], translated: ['2'] }] } satisfies WireGuard);
          }
          if (!s2s) {
            at(200, () => feed(TOPICS.playback, { captionId: id, phase: 'playing' }));
            at(1_800, () => feed(TOPICS.playback, { captionId: id, phase: 'played' }));
          }
        });
      }
    }

    // The interpreter is lost; a replacement is requested (bridgeAttempt + 1) and joins.
    at(DEGRADE_AT, () => {
      const c = call();
      if (!c || c.state !== 'live') return;
      const next = ROOM_VARIANT === 'stopped' ? MAX_BRIDGE_ATTEMPTS : c.bridgeAttempt + 1;
      patchDemoCall(callId, { state: 'degraded', bridgeAttempt: next, lastAttempt: next, pendingAttempt: null });
      present(false);
      feed(TOPICS.captions, { id: `${c.bridgeAttempt}:0`, speaker: 'caller', kind: 'interim', text: '' } satisfies WireCaption);
    });
    if (ROOM_VARIANT !== 'stopped')
      at(RECOVER_AT, () => {
        const c = call();
        if (!c || c.state !== 'degraded') return;
        patchDemoCall(callId, { state: 'live' });
        present(true);
        feed(TOPICS.session, session(current(), 'es'));
      });

    // A planned handover: a standby joins, takes over at the next pause.
    at(HANDOVER_AT, () => {
      const c = call();
      if (!c || c.state !== 'live') return;
      patchDemoCall(callId, { pendingAttempt: c.bridgeAttempt + 1, lastAttempt: c.bridgeAttempt + 1 });
      patch({ interpreter: { ...conn.current.interpreter, standbyPresent: true } });
    });
    at(HANDOVER_DONE_AT, () => {
      const c = call();
      if (!c || c.state !== 'live' || c.pendingAttempt === null) return;
      patchDemoCall(callId, { bridgeAttempt: c.pendingAttempt, pendingAttempt: null });
      present(true);
      feed(TOPICS.session, session(current(), 'es'));
    });

    // A mic level that moves while the operator speaks.
    const meter = setInterval(() => {
      if (!conn.current.mic.on) return;
      const level = speaking.current ? Math.round((0.35 + Math.random() * 0.4) * 20) / 20 : 0.05;
      if (level !== conn.current.mic.level) patch({ mic: { ...conn.current.mic, level } });
    }, 200);

    return () => {
      timers.forEach(clearTimeout);
      clearInterval(meter);
    };
  }, [callId, bump, patch]);

  // The connection: once per join (a Rejoin claims again and gets a new join) or reconnect().
  // A reconnect keeps the session's captions and the interpreter; the script above is not replayed.
  const first = useRef<{ join: CallJoin; nonce: number } | null>(null);
  useEffect(() => {
    if (!join) {
      first.current = null;
      return;
    }
    // The first join of this call (StrictMode runs this effect twice with the same join object).
    if (first.current?.join.callId !== join.callId) first.current = { join, nonce };
    const fresh = first.current.join === join && first.current.nonce === nonce;
    const failFirst = ROOM_VARIANT === 'error' && fresh;
    const deviceId = options.micDeviceId ?? '';
    conn.current = fresh ? { ...INITIAL_CONNECTION, mic: { ...INITIAL_CONNECTION.mic, deviceId } } : { ...conn.current, connection: 'connecting', error: null };
    bump();
    const timers: ReturnType<typeof setTimeout>[] = [];
    if (failFirst) timers.push(setTimeout(() => patch({ connection: 'disconnected', error: 'could not establish signal connection: the demo room refused the token' }), 900));
    else {
      timers.push(
        setTimeout(
          () =>
            patch({
              connection: 'connected',
              joinedAt: conn.current.joinedAt ?? Date.now(),
              error: null,
              callerPresent: true,
              audioBlocked: ROOM_VARIANT === 'blocked' && fresh,
              mic: ROOM_VARIANT === 'micdenied' ? { on: false, permission: 'denied', level: 0, deviceId } : { on: !options.startMuted, permission: 'granted', level: options.startMuted ? 0 : 0.05, deviceId },
            }),
          600,
        ),
      );
      if (ROOM_VARIANT === 'disconnected' && fresh) timers.push(setTimeout(() => patch({ connection: 'disconnected', mic: { ...conn.current.mic, on: false, level: 0 } }), 20_000));
    }
    return () => timers.forEach(clearTimeout);
    // options.micDeviceId is read once per join, like the real room.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [join, nonce, bump, patch]);

  const setMic = useCallback(
    async (on: boolean) => {
      if (conn.current.mic.permission === 'denied' || conn.current.connection !== 'connected') return;
      patch({ mic: { ...conn.current.mic, on, level: on ? 0.05 : 0 } });
    },
    [patch],
  );
  const startAudio = useCallback(async () => patch({ audioBlocked: false }), [patch]);
  const reconnect = useCallback(() => setNonce((n) => n + 1), []);

  const tickKey = conn.current;
  const storeState = store.current?.store.state;
  return useMemo(() => {
    if (!join || !store.current || !storeState) return IDLE_CALL_ROOM;
    return composeRoom({ callId: join.callId, conn: tickKey, store: storeState, acks, acknowledge, setMic, startAudio, reconnect });
  }, [join, tickKey, storeState, acks, acknowledge, setMic, startAudio, reconnect]);
}
