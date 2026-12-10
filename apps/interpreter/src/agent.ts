import { isLang } from '@desk/domain';
import { guardFor, inLang, keyterms, languagesOf, type PackBody } from '@desk/packs';
import { packFor } from './packs.ts';
import * as krisp from '@livekit/agents-plugin-krisp';
import { type JobContext, defineAgent } from '@livekit/agents';
import { context as otelContext } from '@opentelemetry/api';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Activity, type Caption, cascade, Conversation, KeptVoices, type Lang, Voices } from './cascade.ts';
import { initTelemetry, startTelemetry } from './otel.ts';
import { s2s } from './s2s.ts';
import { type AudioFrame, RoomEvent } from '@livekit/rtc-node';
import { Audience } from './audience.ts';
import { Floor } from './floor.ts';
import { OPERATOR, phoneLeg, runLeg, tablet } from './bridge.ts';
import { deskClient } from './deskClient.ts';
import { onHangup } from './hangup.ts';
import { describeModels, makeLLM, makeSTT, makeTTS } from './models.ts';
import { forceResume, toneSwap } from './selfTest.ts';
import { type GuardReport, IN_PERSON, parseTurn, type Playback, sessionInfo, TOPICS, type Turn } from './topics.ts';

type toneSwapType = typeof toneSwap;

/** Sent by the API with each dispatch. Absent when a test harness dispatches directly. */
interface Assignment {
  callId?: string;
  attempt?: number;
  /** The caller's language from the intake's brief; absent when nobody knows it yet. */
  language?: string;
  /** A planned handover: join silent, and start interpreting only when the API says this attempt is active. */
  standby?: boolean;
  /** Which interpreting engine: the cascade (default) or OpenAI's speech-to-speech translation. */
  engine?: 'cascade' | 's2s';
  /** The pack version the call is pinned to. */
  pack?: { id: string; version: number };
  /** An in-person tablet session (docs/in-person.md): two mics on one participant, no phone leg. */
  inPerson?: boolean;
}

type LegProcess = (frames: AsyncIterable<AudioFrame>, signal: AbortSignal) => AsyncIterable<AudioFrame>;


/** Models chosen by measurement: docs/models.md. */
/** Models chosen by measurement; the call's pack supplies the voices and the terms prompted to speech-to-text. */
function models(pack: PackBody) {
  const KEYTERMS = keyterms(pack);
  // Where each comes from (LiveKit Inference or each provider directly) is models.ts's decision.
  return {
    // Medication names prompted to the recognizer: the guard cannot catch a name misheard before translation.
    // Diarization on the caller's leg: a family member on speakerphone shows as another voice
    // (a hint only; decisions.md, 11). It costs about 0.05 s on final transcripts.
    stt: (language: string, diarize = false) => makeSTT({ language, keyterms: KEYTERMS, diarize }),
    llm: makeLLM(),
    tts: (language: Lang) => makeTTS({ language, voice: inLang(pack, pack.voices, language) }).tts,
  };
}

/**
 * Interprets between the phone customer and the operator, both in the call room. Track permissions
 * keep each side to its own audio: the customer hears only `to-customer`, the operator only
 * `to-operator`, and the operator's browser locks its mic to the interpreter.
 */
export default defineAgent({
  // Before any job: the SDK's job span must have a provider to go to (see otel.ts).
  prewarm: async () => {
    initTelemetry('desk-interpreter');
    console.log(`interpreter models: ${describeModels()}`);
    void packFor().catch(() => {}); // the active pack, fetched before any call needs it
  },
  entry: async (ctx: JobContext) => {
    // The job's trace context, taken while the SDK still has it active: sentences are interpreted from
    // room callbacks that do not carry it, and without it each sentence was a trace of its own.
    const jobTrace = otelContext.active();
    const room = ctx.room;
    const job: Assignment | undefined = ctx.job.metadata ? JSON.parse(ctx.job.metadata) : undefined;
    const desk = job?.callId ? deskClient() : undefined;
    const callId = job?.callId;
    const attempt = job?.attempt ?? 0;
    const standby = job?.standby === true;
    const inPerson = job?.inPerson === true;
    // The call's pack, pinned when the call started; read before anything is built from it.
    const pack = await packFor(job?.pack);
    reportCpu(ctx, attempt);
    // Where a job's start-up time goes: a pre-started process has been up a while; a cold one has not.
    const entered = performance.now();
    const uptime = process.uptime();
    await ctx.connect();
    const connected = performance.now();
    const audience = Audience.lock(room); // before anything is published
    // Operators grant their mic by this attribute, and the API fences by `attempt`. The pid lets a
    // crash test kill this job (development only).
    await room.localParticipant!.setAttributes({
      role: 'interpreter',
      attempt: String(attempt),
      ...(process.env.INTERPRETER_TEST || process.env.FAULT_INJECTION === '1' ? { 'test.pid': String(process.pid) } : {}),
    });
    ctx.addShutdownCallback(async () => audience.close());

    // A standby publishes its tracks but hears nothing and is heard by nobody until it is active.
    let activate!: () => void;
    const ready = new Promise<void>((r) => (activate = r));
    let active = !standby;
    /**
     * Set when this job ends on purpose (handed over, replaced, hung up). Any other end (a full reconnect
     * of its own connection ends the job about 35 ms in, docs/decisions.md) is reported at once as
     * bridge_lost, so a replacement is sent now instead of after the API misses 5 s of heartbeats.
     */
    let leavingOnPurpose = false;
    const leave = (why: string) => {
      leavingOnPurpose = true;
      ctx.shutdown(why);
    };
    if (active) activate();
    /** A standby made active by a completed handover joins a call that is already live: nothing to report. */
    let joinedLive = false;
    const activity = new Activity();
    let conversation: Conversation | undefined;

    if (callId && desk) {
      let releasing = false;
      // Planned handover: finish what is in flight, pass the context on, then leave.
      const release = async (next: number) => {
        const started = performance.now();
        while (!activity.idleFor(700) && performance.now() - started < 8000) await new Promise((r) => setTimeout(r, 100));
        const waited = Math.round(performance.now() - started);
        if (conversation) await desk.stashContext(callId, conversation.snapshot());
        const done = await desk.event(callId, `handover-completed-${next}`, { type: 'handover_completed', attempt: next });
        console.log(`interpreter ${attempt}: handed over to ${next} (${done?.status ?? 'API unreachable'}) after ${waited} ms waiting for a pause`);
        leave('handed over');
      };
      // Leave as soon as the API says this interpreter has been replaced, so two never talk at once.
      const stop = desk.heartbeat(
        callId,
        'interpreter',
        attempt,
        () => {
          console.log(`interpreter ${attempt} replaced; leaving`);
          leave('replaced');
        },
        standby ? 250 : 1000, // a standby checks often: the gap at handover is about one of its beats
        (reply) => {
          if (!active && reply.active) {
            active = true;
            joinedLive = reply.state === 'live';
            void desk.takeContext(callId).then((lines) => {
              conversation?.seed(lines);
              console.log(`interpreter ${attempt}: active, with ${lines.length} lines of context`);
              activate();
            });
          }
          if (active && reply.release && reply.next && !releasing) {
            releasing = true;
            void release(reply.next);
          }
        },
        ctx.workerId,
      );
      ctx.addShutdownCallback(async () => {
        stop();
        if (active && !leavingOnPurpose) {
          // Same event id as the API's own: whichever comes first counts, the other is a duplicate.
          const r = await desk.event(callId, `bridge-lost-${attempt}`, { type: 'bridge_lost', attempt }).catch(() => undefined);
          console.warn(`interpreter ${attempt}: ended unexpectedly; reported lost (${r?.status ?? 'API unreachable'})`);
        }
      });
    }

    // In person there is no phone leg: both people are at the tablet, which joins as the operator. Its
    // leaving is not a hangup here: a tablet drops and comes back, and the API gives it a grace (reconcile.ts).
    const caller = inPerson ? await tablet(room) : await phoneLeg(room);
    if (!caller) return leave(inPerson ? 'no tablet' : 'no caller');
    // This job never deletes the room: after a handoff that would hang up on the customer.
    if (!inPerson) {
      onHangup(room, caller.identity, () => {
        console.log('customer hung up');
        if (callId) void desk?.event(callId, 'hangup', { type: 'hangup', reason: 'caller' });
        leave('customer hung up');
      });
    }
    // Push-to-talk turns from the tablet: for the lane of the side whose button it is, and for the floor,
    // so no translation starts while somebody is talking (floor.ts).
    const floor = new Floor<Turn['side']>();
    const turns = new Map<Turn['side'], Set<(phase: Turn['phase']) => void>>([['staff', new Set()], ['patient', new Set()]]);
    const onTurns = (side: Turn['side']) => (cb: (phase: Turn['phase']) => void) => {
      turns.get(side)!.add(cb);
      return () => void turns.get(side)!.delete(cb);
    };
    const onTurn = ({ side, phase }: Turn) => {
      floor[phase](side);
      for (const cb of turns.get(side)!) cb(phase);
    };
    if (inPerson) {
      room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
        if (topic !== TOPICS.turn || participant?.identity !== OPERATOR) return;
        const turn = parseTurn(payload);
        if (!turn) return;
        onTurn(turn);
      });
      room.on(RoomEvent.ParticipantDisconnected, (p) => {
        // Gone while holding: that turn is over, with what was heard of it.
        if (p.identity === OPERATOR) for (const side of ['staff', 'patient'] as const) onTurn({ side, phase: 'end' });
      });
    }

    const testing = process.env.INTERPRETER_TEST?.startsWith('tone') ?? false;
    // The pack's languages: the staff's, and those its callers may speak.
    const langs = languagesOf(pack.body);
    const staff = langs.staff;
    const known = isLang(job?.language) && langs.callers.includes(job.language) ? job.language : undefined;
    // A caller in the staff's language needs no interpreter in the path: passthrough has the least delay.
    const translating = !testing && known !== staff;
    // When nobody knows the caller's language yet and one must be chosen: the pack's first other one.
    const otherLanguage = langs.callers.find((l) => l !== staff) ?? staff;
    const otel = startTelemetry('desk-interpreter', { 'call.id': callId ?? 'none', 'room.name': room.name ?? '' });
    ctx.addShutdownCallback(() => otel.shutdown());

    let toOperator: LegProcess | undefined;
    let toCustomer: LegProcess | toneSwapType | undefined = testing ? toneSwap : undefined;
    const engine = job?.engine ?? (process.env.INTERPRETER_ENGINE === 's2s' ? 's2s' : 'cascade');
    // Everything for the operator's screen goes to the operator identity only (topics.ts).
    const sendTo = (topic: string) => (m: object) =>
      void room.localParticipant!
        .publishData(new TextEncoder().encode(JSON.stringify(m)), { reliable: true, destination_identities: [OPERATOR], topic })
        .catch(() => {});
    const toScreen: (c: Caption) => void = sendTo(TOPICS.captions);
    // The transcript: every finished line goes to Postgres too (interim lines are still changing).
    const sendCaption = (c: Caption): void => {
      toScreen(c);
      if (callId && desk && c.kind !== 'interim') {
        const { id, kind, speaker, language, text, voice } = c;
        void desk.transcript(callId, { captionId: id, kind, speaker, language, text, ...(voice !== undefined ? { voice } : {}) });
      }
    };
    const sendGuard: (g: GuardReport) => void = sendTo(TOPICS.guard);
    const sendPlayback: (p: Playback) => void = sendTo(TOPICS.playback);
    // Only an active interpreter speaks for the call: a standby says nothing until it takes over.
    const sendSession = () => {
      if (!active) return;
      const callerLanguage = engine === 's2s' && translating ? (known ?? otherLanguage) : (conversation?.callerLanguage ?? known);
      sendTo(TOPICS.session)(sessionInfo({ engine, testing, translating, attempt, callerLanguage, inPerson }));
    };
    if (translating && engine === 's2s') {
      const key = process.env.OPENAI_API_KEY;
      if (!key) throw new Error('engine s2s needs OPENAI_API_KEY');
      // The caller's language is detected by the service; the reply needs a target, so a call whose
      // language nobody knows yet is assumed to be the pack's first one other than the staff's.
      const callerLanguage: Lang = known ?? otherLanguage;
      toOperator = s2s({ key, speaker: 'caller', from: () => callerLanguage, to: () => staff, onCaption: sendCaption, idBase: 1_000_000, attempt, onGuardReport: sendGuard, guard: guardFor(pack.body) });
      toCustomer = s2s({ key, speaker: 'operator', from: () => staff, to: () => callerLanguage, onCaption: sendCaption, idBase: 2_000_000, attempt, onGuardReport: sendGuard, guard: guardFor(pack.body) });
    } else if (translating) {
      const m = models(pack.body);
      conversation = new Conversation(known);
      const talk = conversation;
      // The operator's latency panel: the same numbers as Postgres and the traces, live.
      const sendMetric: (m: Record<string, unknown>) => void = sendTo(TOPICS.metrics);
      const onStages = (t: Parameters<typeof otel.recordStages>[0]) => {
        otel.recordStages(t);
        sendMetric({ type: 'stages', ...t });
        if (callId) void desk?.stages(callId, t);
        console.log(`sentence ${t.direction}: total ${Math.round(t.total)} ms (stt ${Math.round(t.stt)}, commit ${Math.round(t.commit)}, llm ${Math.round(t.llm)}, tts ${Math.round(t.tts)}, queue ${Math.round(t.queue)}; ${t.requests} LLM request(s)${t.drafted ? ', drafted' : ''})`);
      };
      const onGuard = (g: { direction: string; voiced: boolean; retried: boolean; reasons: string[] }) => {
        otel.recordGuard(g);
        sendMetric({ type: 'guard', direction: g.direction, voiced: g.voiced, retried: g.retried });
        console.log(`guard ${g.direction}: ${g.voiced ? (g.retried ? 'voiced after a retry' : 'voiced') : `NOT voiced (${g.reasons.join('; ')})`}`);
      };
      const deps = {
        llm: m.llm,
        tts: m.tts,
        conversation: talk,
        onCaption: sendCaption,
        onStages,
        onGuard,
        activity,
        pack: pack.body,
        attempt,
        onGuardReport: sendGuard,
        onPlayback: sendPlayback,
        // L1: translate while waiting to commit an unpunctuated sentence (INTERP_DRAFTS=0 turns it off).
        drafts: process.env.INTERP_DRAFTS !== '0',
        // L2: a piece that reads as finished, without a negation, commits after this much quiet.
        commitCompleteMs: Number(process.env.INTERP_COMPLETE_MS ?? 300),
        onLanguage: () => sendSession(),
        traceContext: jobTrace,
      };
      // L3: each lane keeps one voice per language for the call, closed when the call ends.
      const kept = [new KeptVoices(m.tts), new KeptVoices(m.tts)] as const;
      ctx.addShutdownCallback(async () => void (await Promise.all(kept.map((k) => k.close()))));
      // In person, one person per button: no speakerphone voices to label, and the release ends each turn.
      const callerLane = inPerson ? { stt: () => m.stt(known ?? 'multi') } : { stt: () => m.stt(known ?? 'multi', true), voices: new Voices() };
      toOperator = cascade({ ...deps, tts: kept[0].get, ...callerLane }, {
        speaker: 'caller',
        from: () => talk.callerLanguage,
        to: () => staff,
        ...(inPerson ? { turns: onTurns('patient'), floor } : {}),
      });
      toCustomer = cascade({ ...deps, tts: kept[1].get, stt: () => m.stt(staff) }, {
        speaker: 'operator',
        from: () => staff,
        to: () => talk.callerLanguage,
        ...(inPerson ? { turns: onTurns('staff'), floor } : {}),
      });
    }
    if (standby) console.log(`interpreter ${attempt}: standing by in ${room.name}`);
    // Both tracks are published now; listening starts when this attempt is active.
    const legs = inPerson
      ? // One tablet: each lane hears one of its two mics, and both translations play on it. No telephony
        // voice isolation: the tablet's mic is wideband and its owner holds the button (docs/in-person.md).
        [
          runLeg({ from: room, speaker: OPERATOR, speakerTrack: IN_PERSON.staffMic, to: room, trackName: IN_PERSON.toPatient, process: toCustomer, ready }),
          runLeg({ from: room, speaker: OPERATOR, speakerTrack: IN_PERSON.patientMic, to: room, trackName: IN_PERSON.toStaff, process: toOperator, ready }),
        ]
      : [
          runLeg({ from: room, speaker: OPERATOR, to: room, trackName: 'to-customer', process: toCustomer, ready }),
          // Krisp voice isolation on the phone leg: without it, a background voice's "five" reached the
          // transcript and was translated (eval/interp, decisions.md 8). No translation check can see that.
          runLeg({ from: room, speaker: caller.identity, to: room, trackName: 'to-operator', process: toOperator, ...(process.env.INTERPRETER_KRISP === '0' ? {} : { filter: () => krisp.voiceIsolationTelephony() }), ready }),
        ];
    const stops = await Promise.all(legs);
    ctx.addShutdownCallback(async () => stops.forEach((stop) => stop()));
    const outputs = inPerson ? [IN_PERSON.toStaff, IN_PERSON.toPatient] : ['to-customer', 'to-operator'];
    audience.allow([
      ...(inPerson ? [{ identity: OPERATOR, tracks: outputs }] : [{ identity: caller.identity, tracks: ['to-customer'] }, { identity: OPERATOR, tracks: ['to-operator'] }]),
      // Local testing only (CALL_RECORDER=1): the hidden recorder hears both outputs (apps/recorder/src/recorder.ts).
      ...(process.env.CALL_RECORDER === '1' ? [{ identity: 'recorder', tracks: outputs }] : []),
    ]);
    // Who and what is interpreting, for the operator's screen: now, when this standby becomes active, and
    // whenever the operator (re)joins the room.
    sendSession();
    if (standby) void ready.then(() => sendSession());
    room.on(RoomEvent.ParticipantConnected, (p) => {
      if (p.identity === OPERATOR) sendSession();
    });
    console.log(`interpreting in ${room.name}${callId ? ` (attempt ${attempt})` : ''}${inPerson ? ' in person' : ''}: ${testing ? 'tone test' : translating ? `translating with ${engine} (caller language ${known ?? 'to detect'})` : 'passthrough'}`);
    console.log(`interpreter ${attempt} start-up: process up ${uptime.toFixed(1)} s before the job; connect ${Math.round(connected - entered)} ms; ready to interpret ${Math.round(performance.now() - entered)} ms after the job began`);
    if (callId && !joinedLive) await desk?.event(callId, `bridge-ready-${attempt}`, { type: 'bridge_ready', attempt });
    if (process.env.INTERPRETER_TEST === 'tone') void forceResume(room).catch(console.error);
  },
});

/** CPU and event-loop delay of this job's own process: one job per process, so this is one call's cost. */
function reportCpu(ctx: JobContext, attempt: number) {
  const start = process.cpuUsage();
  const t0 = performance.now();
  let lastCpu = start;
  let lastT = t0;
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const pct = (u: NodeJS.CpuUsage, ms: number) => (((u.user + u.system) / 1e3 / ms) * 100).toFixed(1);
  const report = (when: string) => {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const interval = pct(process.cpuUsage(lastCpu), now - lastT);
    const overall = pct(process.cpuUsage(start), now - t0);
    console.log(
      `interpreter ${attempt} cpu ${when}: ${interval}% of one core in the last ${((now - lastT) / 1000).toFixed(0)} s (${overall}% since start); event loop delay p99 ${(loop.percentile(99) / 1e6).toFixed(0)} ms, max ${(loop.max / 1e6).toFixed(0)} ms`,
    );
    lastCpu = cpu;
    lastT = now;
    loop.reset();
  };
  const timer = setInterval(() => report('so far'), 15_000);
  timer.unref();
  ctx.addShutdownCallback(async () => {
    clearInterval(timer);
    report('at the end');
    loop.disable();
  });
}
