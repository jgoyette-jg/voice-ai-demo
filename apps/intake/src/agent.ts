import { type JobContext, defineAgent, inference, llm, voice } from '@livekit/agents';
import { Audience } from '@desk/interpreter/audience.ts';
import { phoneLeg } from '@desk/interpreter/bridge.ts';
import { deskClient } from '@desk/interpreter/deskClient.ts';
import { onHangup } from '@desk/interpreter/hangup.ts';
import { greetingAudio, GREETING_TEXT } from './greeting.ts';
import { BRIDGING, IntakeAgent } from './intake.ts';
import { intakeRegistry, type Lang } from './tools.ts';

/** How long a caller waits for a person before the agent offers a callback instead. */
const OFFER_TIMEOUT_MS = Number(process.env.OFFER_TIMEOUT_MS ?? 90_000);
const VOICES: Record<Lang, string> = { en: 'Ashley', es: 'Diego' };

/** Models chosen by measurement: docs/models.md. Each has a fallback. */
function models() {
  return {
    stt: new inference.STT({ model: 'deepgram/nova-3', language: 'multi', fallback: 'deepgram/flux-general-multi' }),
    llm: new llm.FallbackAdapter({
      llms: [
        new inference.LLM({ model: 'google/gemma-4-31b-it' }),
        new inference.LLM({ model: 'openai/gpt-5.4-mini', modelOptions: { reasoning_effort: 'none' } }),
      ],
    }),
    tts: new inference.TTS({ model: 'inworld/inworld-tts-2-flash', voice: VOICES.en, language: 'en', fallback: 'assemblyai/assemblyai-tts-1' }),
  };
}

/**
 * The intake: answers the call, talks with the caller, asks for a person, and leaves once the
 * interpreter is live. Sent by the SIP dispatch rule for a new call, or by the API with a call id to
 * resume a call that has nobody with it.
 */
export default defineAgent({
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    const resume: { callId: string } | undefined = ctx.job.metadata ? JSON.parse(ctx.job.metadata) : undefined;
    const desk = deskClient();
    if (!desk) throw new Error('API_URL and INTERNAL_TOKEN must be set');
    await ctx.connect();
    const audience = Audience.lock(room);
    await room.localParticipant!.setAttributes({ role: 'intake' });
    ctx.addShutdownCallback(async () => audience.close());

    const caller = await phoneLeg(room);
    if (!caller) return ctx.shutdown('no caller');
    const callId = resume?.callId ?? (await desk.register(room.name!))?.id;
    if (!callId) return ctx.shutdown('API unreachable'); // the API's backstop will send an intake again
    onHangup(room, caller.identity, () => {
      void desk.event(callId, 'hangup', { type: 'hangup', reason: 'caller' });
      ctx.shutdown('customer hung up');
    });
    // Only the caller hears the intake; the interpreter and operator never do.
    audience.allow([caller.identity]);

    const { stt, llm: model, tts } = models();
    const session = new voice.AgentSession({
      stt,
      llm: model,
      tts,
      // Decides the caller has finished from how they sound, not just from silence. Without it the
      // agent answered at the pause after the first sentence and handed off without the dose.
      turnHandling: { turnDetection: new inference.TurnDetector() },
    });
    let ending = false;
    const agent = new IntakeAgent(intakeRegistry(), {
      callId,
      desk,
      phase: resume ? 'waiting' : 'intake',
      onLanguage: (l) => tts.updateOptions({ voice: VOICES[l], language: l as never }),
      onEnd: () => (ending = true),
    });

    await session.start({
      agent,
      room,
      // Listen to the caller only. Never delete the room: after a handoff that would hang up on them.
      inputOptions: { participantIdentity: caller.identity, closeOnDisconnect: true, deleteRoomOnClose: false },
      record: false, // session recording stays off unless opted in
    });
    ctx.addShutdownCallback(async () => session.close());
    if (process.env.DEBUG_TRANSCRIPTS === '1') {
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        const item = ev.item as { role?: string; content?: unknown[] };
        if (item.role === 'user' || item.role === 'assistant') {
          console.log(`transcript ${item.role === 'user' ? 'caller' : 'agent '}: ${(item.content ?? []).filter((c) => typeof c === 'string').join(' ')}`);
        }
      });
      session.on(voice.AgentSessionEventTypes.FunctionToolsExecuted, (ev) => {
        for (const c of ev.functionCalls) console.log(`transcript tool  : ${c.name}`);
      });
    }

    // end_call: hang up once the goodbye has been spoken.
    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      if (ending && ev.newState === 'listening') hangUp('agent ended the call');
    });
    let hungUp = false;
    const hangUp = (why: string) => {
      if (hungUp) return;
      hungUp = true;
      console.log(`intake: ${why}`);
      void desk.event(callId, 'hangup', { type: 'hangup', reason: 'agent_ended' }); // the API deletes the room
    };


    // Follow the call: say the bridging line when a person is connecting, leave when they are live,
    // and offer a callback if nobody comes in time.
    let gotBeat!: () => void;
    const firstBeat = new Promise<void>((r) => (gotBeat = r));
    let waitingSince: number | undefined;
    let bridgingSaid = false;
    const stopBeating = desk.heartbeat(
      callId,
      'intake',
      0,
      () => void handOver(),
      1000,
      (beat) => {
        if (beat.language === 'es' && agent.currentLanguage !== 'es') agent.context.setLanguage('es');
        gotBeat();
        if (beat.state === 'bridging' && !bridgingSaid) {
          bridgingSaid = true;
          agent.beginHandover();
          session.input.setAudioEnabled(false);
          void session.interrupt({ force: true }).await.catch(() => {});
          session.say(BRIDGING[agent.currentLanguage], { allowInterruptions: false });
        }
        if (beat.state === 'offered' && bridgingSaid) {
          // The handoff fell through and the call is back in the queue: keep talking with the caller.
          bridgingSaid = false;
          session.input.setAudioEnabled(true);
          session.generateReply({ instructions: 'Say the connection did not go through, you are still finding someone, and ask if they would like a callback instead.' });
        }
        if (agent.currentPhase === 'waiting' && beat.state === 'offered') waitingSince ??= Date.now();
        else waitingSince = undefined;
        if (waitingSince && Date.now() - waitingSince > OFFER_TIMEOUT_MS) {
          waitingSince = undefined;
          void offerExpired();
        }
      },
    );
    ctx.addShutdownCallback(async () => stopBeating());

    if (resume) {
      await Promise.race([firstBeat, new Promise((r) => setTimeout(r, 2000))]);
      await session.generateReply({ instructions: 'Apologize for the wait and say you are still finding someone. Ask whether they want to keep holding or prefer a callback.' }).waitForPlayout();
    } else {
      await desk.event(callId, 'ai-joined', { type: 'ai_joined' });
      const audio = await greetingAudio();
      session.say(GREETING_TEXT, { audio });
    }

    async function offerExpired() {
      const r = await desk!.event(callId!, `offer-expired-${agent.context.offerRound()}`, { type: 'offer_expired' });
      if (r?.status !== 'applied') return;
      await agent.offerExpired();
      session.generateReply({
        instructions: 'Tell the caller everyone is still busy. Offer a callback, or to keep holding; if they want to hold, ask for a person again.',
      });
    }

    async function handOver() {
      // The interpreter is live. Let the bridging line finish, then leave without ending the call.
      console.log('intake: interpreter is live; leaving');
      agent.beginHandover();
      session.input.setAudioEnabled(false);
      if (!bridgingSaid) {
        bridgingSaid = true;
        void session.interrupt({ force: true }).await.catch(() => {});
        session.say(BRIDGING[agent.currentLanguage], { allowInterruptions: false });
        await new Promise((r) => setTimeout(r, 300)); // let it start before waiting for it to end
      }
      await new Promise<void>((resolve) => {
        if (session.agentState !== 'speaking') return resolve();
        const done = (ev: { newState: string }) => {
          if (ev.newState !== 'speaking') {
            session.off(voice.AgentSessionEventTypes.AgentStateChanged, done);
            resolve();
          }
        };
        session.on(voice.AgentSessionEventTypes.AgentStateChanged, done);
        setTimeout(resolve, 6000);
      });
      await session.close();
      ctx.shutdown('handed off');
    }
  },
});
