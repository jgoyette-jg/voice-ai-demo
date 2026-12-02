import { isLang } from '@desk/domain';
import { type JobContext, defineAgent, inference, voice } from '@livekit/agents';
import { Audience } from '@desk/interpreter/audience.ts';
import { phoneLeg } from '@desk/interpreter/bridge.ts';
import { deskClient } from '@desk/interpreter/deskClient.ts';
import { onHangup } from '@desk/interpreter/hangup.ts';
import { initTelemetry, startTelemetry } from '@desk/interpreter/otel.ts';
import { onPackPublished, packFor } from '@desk/interpreter/packs.ts';
import { inLang, languagesOf, renderOpening, renderPreamble } from '@desk/packs';
import { asAudio, greetingAudio, greetingText, prerender, renderLine } from './greeting.ts';
import { CALLEE, dialAndDetect, type DialTarget } from './outbound.ts';
import { IntakeAgent } from './intake.ts';
import { intakeRegistry, type Lang } from './tools.ts';
import { reportRefusal } from '@desk/interpreter/inference.ts';
import { describeModels, makeLLM, makeSTT, makeTTS } from '@desk/interpreter/models.ts';

/** How long a caller waits for a person before the agent offers a callback instead. */
const OFFER_TIMEOUT_MS = Number(process.env.OFFER_TIMEOUT_MS ?? 90_000);

/**
 * Models chosen by measurement: docs/models.md. Where each comes from (LiveKit Inference or each
 * provider directly) is models.ts's decision; every model there is watched for a credits refusal,
 * not only the session, because a fallback adapter's own error drops the provider's words.
 */
function models(first: Lang, voiceOf: (l: Lang) => string) {
  const voice = makeTTS({ language: first, voice: voiceOf(first) });
  return { stt: makeSTT({ language: 'multi' }), llm: makeLLM(), tts: voice.tts, setVoice: voice.setVoice };
}

/**
 * The intake: answers the call, talks with the caller, asks for a person, and leaves once the
 * interpreter is live. Sent by the SIP dispatch rule for a new call, or by the API with a call id to
 * resume a call that has nobody with it.
 */
export default defineAgent({
  // Before any job: the SDK's job span must have a provider to go to (see otel.ts).
  // Also: listen for pack announcements, and have the active pack and its greeting ready before a call.
  prewarm: async () => {
    initTelemetry('desk-intake');
    console.log(`intake models: ${describeModels()}`);
    onPackPublished(prerender);
    void packFor().then(prerender).catch(() => {});
  },
  entry: async (ctx: JobContext) => {
    const room = ctx.room;
    const meta: { callId?: string; outbound?: boolean; pack?: { id: string; version: number }; state?: string } = ctx.job.metadata ? JSON.parse(ctx.job.metadata) : {};
    // A replacement for an intake that died. It waits for a person only if the caller had asked for one
    // ('offered'); otherwise ('ai_active') it picks the conversation back up. No state given (an older
    // API): waiting, as before.
    const resume = meta.callId && !meta.outbound ? { callId: meta.callId, waiting: meta.state !== 'ai_active' } : undefined;
    const desk = deskClient();
    if (!desk) throw new Error('API_URL and INTERNAL_TOKEN must be set');
    await ctx.connect();
    const audience = Audience.lock(room);
    await room.localParticipant!.setAttributes({ role: 'intake' });
    ctx.addShutdownCallback(async () => audience.close());

    // Outbound: the API made the call record; this intake dials. Inbound: the caller is already here.
    let callId: string | undefined;
    let callerIdentity: string;
    let target: DialTarget | undefined;
    let pin = meta.pack;
    if (meta.outbound) {
      callId = meta.callId!;
      // Claim the dial before anything else: a duplicate intake for this attempt leaves without a word.
      const claim = await desk.claimDial(callId);
      if (claim === 'taken') return ctx.shutdown('another intake already dialed this call');
      if (!claim) return ctx.shutdown('API unreachable; not dialing');
      target = claim;
      callerIdentity = CALLEE;
    } else {
      const caller = await phoneLeg(room);
      if (!caller) return ctx.shutdown('no caller');
      callerIdentity = caller.identity;
      if (resume) callId = resume.callId;
      else {
        // The number the caller dialed (one of ours) picks the pack; it goes to the API and nowhere else.
        const dialed = caller.attributes['sip.trunkPhoneNumber']?.replace(/[^\d+]/g, '') || undefined;
        const registered = await desk.register(room.name!, dialed);
        callId = registered?.id;
        pin ??= registered?.pack ?? undefined;
      }
      if (!callId) return ctx.shutdown('API unreachable'); // the API's backstop will send an intake again
    }
    const watchHangup = () =>
      onHangup(room, callerIdentity, () => {
        void desk.event(callId!, 'hangup', { type: 'hangup', reason: 'caller' });
        ctx.shutdown('customer hung up');
      });
    if (!target) watchHangup();
    // Only the caller hears the intake; the interpreter and operator never do. Local testing only
    // (CALL_RECORDER=1): the hidden recorder hears it too (apps/recorder/src/recorder.ts).
    audience.allow([callerIdentity, ...(process.env.CALL_RECORDER === '1' ? ['recorder'] : [])]);

    // The session's turns, LLM, voice and tool spans go to the collector, with conversation text stripped.
    const otel = startTelemetry('desk-intake', { 'call.id': callId, 'room.name': room.name ?? '', 'call.direction': target ? 'outbound' : 'inbound' });
    ctx.addShutdownCallback(() => otel.shutdown());

    // The call's pack: the version it was pinned to when it started, from this process's cache.
    const pack = await packFor(pin);
    const voiceOf = (l: Lang) => inLang(pack.body, pack.body.voices, l);
    // The intake answers in the pack's first caller language until the caller shows another.
    const first = languagesOf(pack.body).callers[0]!;
    console.log(`intake: call ${callId.slice(0, 8)} uses pack ${pack.id}@${pack.version}`);
    const { stt, llm: model, tts, setVoice } = models(first, voiceOf);
    const session = new voice.AgentSession({
      stt,
      llm: model,
      tts,
      // Decides the caller has finished from how they sound, not just from silence. Without it the
      // agent answered at the pause after the first sentence and handed off without the dose.
      turnHandling: { turnDetection: new inference.TurnDetector() },
    });
    let ending = false;
    const agent = new IntakeAgent(intakeRegistry(pack.body, pack), {
      pack: pack.body,
      callId,
      desk,
      phase: resume?.waiting ? 'waiting' : 'intake',
      ...(target ? { language: target.language, languageKnown: true, preamble: renderPreamble(pack.body, target), outbound: true } : {}),
      language: target?.language ?? first,
      onLanguage: (l) => setVoice(l, voiceOf(l)),
      onEnd: () => (ending = true),
    });

    await session.start({
      agent,
      room,
      // Listen to the caller only. Never delete the room: after a handoff that would hang up on them.
      inputOptions: { participantIdentity: callerIdentity, closeOnDisconnect: true, deleteRoomOnClose: false },
      record: false, // session recording stays off unless opted in
    });
    ctx.addShutdownCallback(async () => session.close());
    // A model refused for credits or quota: the desk shows calls cannot be handled (observes only).
    session.on(voice.AgentSessionEventTypes.Error, (ev) => void reportRefusal(ev.error));
    // The call's language is decided in code before each reply, from what speech-to-text heard (language.ts).
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (ev.isFinal && ev.transcript.trim()) agent.heard(ev.language ?? null, ev.transcript);
    });
    // Keep the conversation with the AI, under the same retention and access log as the interpreted
    // transcript (API migrations 017, 018). Each finished turn is one line; the job id keeps a replacement
    // intake's lines apart from the first one's. The language is the one the intake was speaking.
    let turn = 0;
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      const item = ev.item as { role?: string; content?: unknown[] };
      if (item.role !== 'user' && item.role !== 'assistant') return;
      const text = (item.content ?? []).filter((c): c is string => typeof c === 'string').join(' ').trim();
      if (!text) return;
      turn += 1;
      void desk.transcript(callId, {
        captionId: `intake:${ctx.job.id}:${turn}`,
        speaker: item.role === 'user' ? 'caller' : 'ai',
        kind: 'source',
        language: agent.currentLanguage,
        text: text.slice(0, 4000),
      });
    });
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


    // Outbound: the opening and the voicemail message are known before anyone answers, so they are
    // rendered while the phone rings. A person hears the agent ~1 s sooner (decisions.md, 17).
    const ready = (text: string, language: string) => {
      const frames = renderLine(text, language, voiceOf(language as Lang));
      frames.catch((err) => console.error('could not prerender', err)); // spoken by the live voice instead
      return { text, audio: () => frames.then(asAudio, () => undefined) };
    };
    const opening = target ? ready(renderOpening(pack.body, target.language, target.label), target.language) : undefined;
    const voicemail = target ? ready(inLang(pack.body, pack.body.outbound.voicemail, target.language), target.language) : undefined;

    if (target) {
      // Outbound: dial, find out who answered, and only talk to a person.
      setVoice(target.language, voiceOf(target.language));
      const { outcome, detail } = await dialAndDetect(room, session, target);
      console.log(`intake: outbound ${target.jobId.slice(0, 8)} ${outcome} (${detail})`);
      // Report how the attempt went before any hangup: the API settles an ended call as failed otherwise.
      await desk.dialOutcome(callId, outcome);
      const present = room.remoteParticipants.has(CALLEE);
      if (outcome === 'voicemail' && present) {
        await session.say(voicemail!.text, { audio: await voicemail!.audio(), allowInterruptions: false }).waitForPlayout();
        await desk.event(callId, 'hangup', { type: 'hangup', reason: 'voicemail_left' });
        return ctx.shutdown('voicemail left');
      }
      if ((outcome !== 'human' && outcome !== 'uncertain') || !present) {
        await desk.event(callId, 'hangup', { type: 'hangup', reason: present ? outcome : outcome === 'human' ? 'caller' : outcome });
        return ctx.shutdown(`outbound: ${outcome}`);
      }
      watchHangup();
    }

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
        // The desk learned the caller's language (an operator's brief): speak it, if the pack serves it.
        const told = beat.language;
        if (isLang(told) && told !== agent.currentLanguage && languagesOf(pack.body).callers.includes(told)) agent.context.setLanguage(told);
        gotBeat();
        if (beat.state === 'bridging' && !bridgingSaid) {
          bridgingSaid = true;
          agent.beginHandover();
          session.input.setAudioEnabled(false);
          void session.interrupt({ force: true }).await.catch(() => {});
          session.say(inLang(pack.body, pack.body.intake.bridging, agent.currentLanguage), { allowInterruptions: false });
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
      await session
        .generateReply({
          instructions: resume.waiting
            ? 'Apologize for the wait and say you are still finding someone. Ask whether they want to keep holding or prefer a callback.'
            : 'Apologize: the line dropped for a moment. Ask the caller to say again what they need; you did not hear all of it.',
        })
        .waitForPlayout();
    } else if (target) {
      // Speak first, then record it: the person has just said "¿Bueno?" and is waiting.
      session.say(opening!.text, { audio: await opening!.audio() });
      agent.openingSaid();
      await desk.event(callId, 'ai-joined', { type: 'ai_joined' }); // a "¿Bueno?" before the opening does not count toward offering request_person
    } else {
      await desk.event(callId, 'ai-joined', { type: 'ai_joined' });
      const audio = await greetingAudio(pack);
      session.say(greetingText(pack.body), { audio });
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
      console.log('intake: no longer needed here (the interpreter is live, or the call is over); leaving');
      agent.beginHandover();
      session.input.setAudioEnabled(false);
      if (!bridgingSaid) {
        bridgingSaid = true;
        void session.interrupt({ force: true }).await.catch(() => {});
        session.say(inLang(pack.body, pack.body.intake.bridging, agent.currentLanguage), { allowInterruptions: false });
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
