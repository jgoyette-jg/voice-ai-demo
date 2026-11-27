import { DEMO_GLOSSARY } from '@desk/domain';
import * as krisp from '@livekit/agents-plugin-krisp';
import { type JobContext, defineAgent, inference, llm } from '@livekit/agents';
import { type Caption, cascade, Conversation, type Lang } from './cascade.ts';
import { startTelemetry } from './otel.ts';
import { Audience } from './audience.ts';
import { OPERATOR, phoneLeg, runLeg } from './bridge.ts';
import { deskClient } from './deskClient.ts';
import { onHangup } from './hangup.ts';
import { forceResume, toneSwap } from './selfTest.ts';

type toneSwapType = typeof toneSwap;

/** Sent by the API with each dispatch. Absent when a test harness dispatches directly. */
interface Assignment {
  callId?: string;
  attempt?: number;
  /** The caller's language from the intake's brief; absent when nobody knows it yet. */
  language?: string;
}

const VOICES: Record<Lang, string> = { en: 'Ashley', es: 'Diego' };
const KEYTERMS = [...new Set(Object.values(DEMO_GLOSSARY).flat())];

/** Models chosen by measurement: docs/models.md. */
function models() {
  return {
    // Medication names prompted to the recognizer: the guard cannot catch a name misheard before translation.
    stt: (language: string) =>
      new inference.STT({
        model: 'deepgram/nova-3',
        language: language as never,
        modelOptions: { keyterm: KEYTERMS },
        fallback: 'deepgram/flux-general-multi',
      }),
    llm: new llm.FallbackAdapter({
      llms: [
        new inference.LLM({ model: 'google/gemma-4-31b-it' }),
        new inference.LLM({ model: 'openai/gpt-5.4-mini', modelOptions: { reasoning_effort: 'none' } }),
      ],
    }),
    tts: (language: Lang) =>
      new inference.TTS({ model: 'inworld/inworld-tts-2-flash', voice: VOICES[language], language, fallback: 'assemblyai/assemblyai-tts-1' }),
  };
}

/**
 * Interprets between the phone customer and the operator, both in the call room. Track permissions
 * keep each side to its own audio: the customer hears only `to-customer`, the operator only
 * `to-operator`, and the operator's browser locks its mic to the interpreter.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    const job: Assignment | undefined = ctx.job.metadata ? JSON.parse(ctx.job.metadata) : undefined;
    const desk = job?.callId ? deskClient() : undefined;
    const callId = job?.callId;
    const attempt = job?.attempt ?? 0;
    await ctx.connect();
    const audience = Audience.lock(room); // before anything is published
    // Operators grant their mic by this attribute. The pid lets a crash test kill this job.
    await room.localParticipant!.setAttributes({
      role: 'interpreter',
      attempt: String(attempt),
      ...(process.env.INTERPRETER_TEST ? { 'test.pid': String(process.pid) } : {}),
    });
    ctx.addShutdownCallback(async () => audience.close());

    // Leave as soon as the API says this interpreter has been replaced, so two never talk at once.
    if (callId && desk) {
      const stop = desk.heartbeat(callId, 'interpreter', attempt, () => {
        console.log(`interpreter ${attempt} replaced; leaving`);
        ctx.shutdown('replaced');
      });
      ctx.addShutdownCallback(async () => stop());
    }

    const caller = await phoneLeg(room);
    if (!caller) return ctx.shutdown('no caller');
    // This job never deletes the room: after a handoff that would hang up on the customer.
    onHangup(room, caller.identity, () => {
      console.log('customer hung up');
      if (callId) void desk?.event(callId, 'hangup', { type: 'hangup', reason: 'caller' });
      ctx.shutdown('customer hung up');
    });
    audience.allow([
      { identity: caller.identity, tracks: ['to-customer'] },
      { identity: OPERATOR, tracks: ['to-operator'] },
    ]);

    const testing = process.env.INTERPRETER_TEST?.startsWith('tone') ?? false;
    const known = job?.language === 'es' || job?.language === 'en' ? (job.language as Lang) : undefined;
    // An English caller needs no interpreter in the path: plain passthrough has the least delay.
    const translating = !testing && known !== 'en';
    const otel = startTelemetry('desk-interpreter', { 'call.id': callId ?? 'none', 'room.name': room.name ?? '' });
    ctx.addShutdownCallback(() => otel.shutdown());

    let toOperator: ReturnType<typeof cascade> | undefined;
    let toCustomer: ReturnType<typeof cascade> | toneSwapType | undefined = testing ? toneSwap : undefined;
    if (translating) {
      const m = models();
      const conversation = new Conversation(known);
      const sendCaption = (c: Caption) =>
        void room.localParticipant!
          .publishData(new TextEncoder().encode(JSON.stringify(c)), { reliable: true, destination_identities: [OPERATOR], topic: 'captions' })
          .catch(() => {});
      const onStages = (t: Parameters<typeof otel.recordStages>[0]) => {
        otel.recordStages(t);
        if (callId) void desk?.stages(callId, t);
        console.log(`sentence ${t.direction}: total ${Math.round(t.total)} ms (stt ${Math.round(t.stt)}, commit ${Math.round(t.commit)}, llm ${Math.round(t.llm)}, tts ${Math.round(t.tts)}, queue ${Math.round(t.queue)})`);
      };
      const onGuard = (g: { direction: string; voiced: boolean; retried: boolean; reasons: string[] }) => {
        otel.recordGuard(g);
        console.log(`guard ${g.direction}: ${g.voiced ? (g.retried ? 'voiced after a retry' : 'voiced') : `NOT voiced (${g.reasons.join('; ')})`}`);
      };
      const deps = { llm: m.llm, tts: m.tts, conversation, onCaption: sendCaption, onStages, onGuard };
      toOperator = cascade({ ...deps, stt: () => m.stt(known ?? 'multi') }, {
        speaker: 'caller',
        from: () => conversation.callerLanguage,
        to: () => 'en',
      });
      toCustomer = cascade({ ...deps, stt: () => m.stt('en') }, { speaker: 'operator', from: () => 'en', to: () => conversation.callerLanguage });
    }
    const stops = [
      await runLeg({ from: room, speaker: OPERATOR, to: room, trackName: 'to-customer', process: toCustomer }),
      // Krisp voice isolation on the phone leg: without it, a background voice's "five" reached the
      // transcript and was translated (eval/interp, decisions.md 8). No translation check can see that.
      await runLeg({ from: room, speaker: caller.identity, to: room, trackName: 'to-operator', process: toOperator, filter: () => krisp.voiceIsolationTelephony() }),
    ];
    ctx.addShutdownCallback(async () => stops.forEach((stop) => stop()));
    console.log(`interpreting in ${room.name}${callId ? ` (attempt ${attempt})` : ''}: ${testing ? 'tone test' : translating ? `translating (caller language ${known ?? 'to detect'})` : 'passthrough'}`);
    if (callId) await desk?.event(callId, `bridge-ready-${attempt}`, { type: 'bridge_ready', attempt });
    if (process.env.INTERPRETER_TEST === 'tone') void forceResume(room).catch(console.error);
  },
});
