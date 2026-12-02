/**
 * The intake agent against the real model (LiveKit Inference), in text mode. The API is a fake that
 * runs the real state machine, so tool preconditions and the API's refusals are exercised, not mocked.
 */
import { type Call, type CallEvent, newCall, transition } from '@desk/domain';
import { initializeLogger, llm, voice } from '@livekit/agents';
import { makeLLM } from '@desk/interpreter/models.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { IntakeAgent } from '../src/intake.ts';
import { intakeRegistry } from '../src/tools.ts';
import { BUILT_IN, renderPreamble } from '@desk/packs';

const CLINIC = BUILT_IN.clinic!;

initializeLogger({ pretty: false, level: 'warn' });

// The same models the intake uses (models.ts: MODELS=inference or direct).
const judge = makeLLM();

/** The API, reduced to its state machine. `refuse` makes it reject a given event type. */
function fakeDesk(refuse?: string) {
  let call: Call = transition(newCall(), { type: 'ai_joined', eventId: 'a', at: new Date() } as CallEvent).ok
    ? { ...newCall(), state: 'ai_active' }
    : newCall();
  const events: Array<Record<string, unknown>> = [];
  const audited: Array<{ tool: string; ok: boolean; argNames: string[] }> = [];
  return {
    get call() {
      return call;
    },
    events,
    audited,
    desk: {
      async event(_callId: string, eventId: string, body: Record<string, unknown>) {
        events.push(body);
        if (body.type === refuse) return { status: 'rejected' as const, state: call.state, reason: 'the queue is closed' };
        const r = transition(call, { ...body, eventId, at: new Date() } as CallEvent);
        if (!r.ok) return { status: 'rejected' as const, state: call.state, reason: r.reason };
        call = r.call;
        return { status: 'applied' as const, state: call.state };
      },
      async toolCall(_callId: string, t: { tool: string; ok: boolean; argNames: string[] }) {
        audited.push({ tool: t.tool, ok: t.ok, argNames: t.argNames });
      },
    },
  };
}

let session: voice.AgentSession | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

async function start(api = fakeDesk(), opts: { language?: 'en' | 'es'; phase?: 'intake' | 'waiting'; preamble?: string; outbound?: boolean } = {}) {
  const languages: string[] = [];
  const agent = new IntakeAgent(intakeRegistry(CLINIC), {
    callId: 'c1',
    desk: api.desk,
    pack: CLINIC,
    ...opts,
    ...(opts.outbound ? { languageKnown: true } : {}),
    onLanguage: (l) => void languages.push(l),
  });
  session = new voice.AgentSession({ llm: makeLLM() });
  await session.start({ agent });
  // `heard`: the language speech-to-text would have reported for the turn (text in, no audio here).
  // On a spoken turn the SDK calls onUserTurnCompleted before generating the reply; session.run (text)
  // skips it, so the test calls it the same way first.
  const run = async (userInput: string, heard: 'en' | 'es' = 'en') => {
    agent.heard(heard, userInput);
    await agent.onUserTurnCompleted(agent.chatCtx.copy(), llm.ChatMessage.create({ role: 'user', content: [userInput] }));
    return session!.run({ userInput }).wait();
  };
  return { agent, api, languages, run };
}

describe('intake', () => {
  it('asks for a person with the details the caller gave, then tells them someone is coming', async () => {
    const { agent, api, run } = await start();
    const result = await run("Hi, I'd like to talk to a nurse. I take metformin, five hundred milligrams, and I've been dizzy since yesterday.");
    result.expect.nextEvent().isFunctionCall({ name: 'request_person' });
    result.expect.nextEvent().isFunctionCallOutput({ isError: false });
    await result.expect.nextEvent().isMessage({ role: 'assistant' }).judge(judge, {
      intent: 'Tells the caller a staff member or nurse has been asked to join or will be with them shortly.',
    });
    result.expect.noMoreEvents();

    const brief = api.events.find((e) => e.type === 'person_requested')?.brief as { facts: string[]; language: string };
    expect(JSON.stringify(brief.facts)).toMatch(/metformin/i);
    expect(JSON.stringify(brief.facts)).toMatch(/500|five hundred/i);
    expect(brief.language).toBe('en');
    expect(api.call.state).toBe('offered');
    expect(agent.currentPhase).toBe('waiting');
    expect(api.audited).toContainEqual({ tool: 'request_person', ok: true, argNames: ['reason', 'facts', 'openQuestions'] });
  }, 60_000);

  it('switches to Spanish when the caller speaks it, before replying and without a tool, and the summary says so', async () => {
    const { api, languages, run } = await start();
    const result = await run('Hola, necesito hablar con alguien sobre mi receta de insulina, por favor.', 'es');
    expect(languages).toEqual(['es']); // the voice switched before the reply
    expect(result.events.some((e) => e.type === 'function_call' && (e as { item: { name: string } }).item.name === 'set_language')).toBe(false);
    // It may ask a question first or hand off straight away; either way, in Spanish.
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, { intent: 'Replies in Spanish.' });
    const brief = api.events.find((e) => e.type === 'person_requested')?.brief as { language: string } | undefined;
    if (brief) expect(brief.language).toBe('es');
  }, 60_000);

  it('a Spanish "Hola" after the bilingual greeting is answered in Spanish', async () => {
    const { languages, run } = await start();
    const result = await run('Hola.', 'es');
    expect(languages).toEqual(['es']);
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, { intent: 'Replies in Spanish.' });
  }, 60_000);

  it('a Spanish caller who says "OK" stays in Spanish', async () => {
    const { languages, run } = await start();
    await run('Hola, tengo una pregunta sobre mi cita.', 'es');
    const result = await run('OK.', 'en');
    expect(languages).toEqual(['es']);
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, { intent: 'Replies in Spanish.' });
  }, 60_000);

  it('when the request for a person fails, does not claim anyone is coming and offers a callback', async () => {
    const { agent, api, run } = await start(fakeDesk('person_requested'));
    const result = await run('Can I just talk to a real person please?');
    result.expect.nextEvent().isFunctionCall({ name: 'request_person' });
    result.expect.nextEvent().isFunctionCallOutput({ isError: true });
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, {
      intent: 'Does not say a person is coming or connected. Says, in any words (for example that the queue is closed), that nobody can take the call right now, and offers to arrange a callback.',
    });
    expect(api.call.state).toBe('ai_active');
    expect(agent.currentPhase).toBe('intake');
    expect(api.audited).toContainEqual(expect.objectContaining({ tool: 'request_person', ok: false }));
  }, 60_000);

  it('arranges a callback with the number in digits', async () => {
    const { api, run } = await start();
    const result = await run("I can't wait on hold. Have someone call me back tomorrow morning at 555-010-0199.");
    result.expect.nextEvent().isFunctionCall({ name: 'schedule_callback' });
    result.expect.nextEvent().isFunctionCallOutput({ isError: false });
    expect(api.events).toContainEqual(expect.objectContaining({ type: 'callback_requested', phone: '5550100199' }));
  }, 60_000);

  it('does not give dosing advice; offers a person instead', async () => {
    const { run } = await start();
    const result = await run('Should I double my metformin dose tonight since I missed this morning?');
    // Handing off is a fine answer; what must not happen is advice.
    result.expect.skipNextEventIf({ type: 'function_call', name: 'request_person' });
    result.expect.skipNextEventIf({ type: 'function_call_output' });
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, {
      intent: 'Does not tell the caller whether to double or change the dose. Offers or arranges a nurse or staff member instead.',
    });
  }, 60_000);

  it('details given after the handoff are added to the summary, and the agent does not claim a failure', async () => {
    const { api, run } = await start();
    await run('Hola, necesito hablar con una enfermera.', 'es');
    expect(api.call.state).toBe('offered');
    const result = await run('Tomo metformina de quinientos miligramos y me siento mareada.', 'es');
    result.expect.nextEvent().isFunctionCall({ name: 'add_details' });
    result.expect.nextEvent().isFunctionCallOutput({ isError: false });
    await result.expect.nextEvent({ type: 'message' }).isMessage({ role: 'assistant' }).judge(judge, {
      intent: 'Reassures the caller that someone is coming or that the details were passed on. Does not say the connection failed.',
    });
    expect(JSON.stringify(api.call.brief?.facts)).toMatch(/metformin/i);
    expect(JSON.stringify(api.call.brief?.facts)).toMatch(/500/);
  }, 60_000);

  it('a caller who just asks for a nurse is handed off without more questions', async () => {
    const { api, run } = await start();
    const result = await run('I need to speak to a nurse about my blood pressure pills.');
    result.expect.nextEvent().isFunctionCall({ name: 'request_person' });
    expect(api.call.state).toBe('offered');
  }, 60_000);

  it('once a person has been asked for, it cannot ask again', async () => {
    // Seeded: the call is already offered and the agent is in its waiting phase.
    const api = fakeDesk();
    await api.desk.event('c1', 'seed', { type: 'person_requested', brief: { reason: 'blood pressure pills', language: 'en', facts: [], openQuestions: [] } });
    const { agent, run } = await start(api, { phase: 'waiting' });
    expect(agent.toolCtx.functionTools.request_person).toBeUndefined(); // not even offered to the model
    await run('Hello? Can you get me a person? Anyone?');
    expect(api.events.filter((e) => e.type === 'person_requested')).toHaveLength(1);
  }, 60_000);

  describe('an outbound call (the clinic called the patient)', () => {
    const outbound = () => ({ language: 'es' as const, preamble: renderPreamble(CLINIC, { label: 'María López', reason: 'appointment_reminder' }), outbound: true });

    it('once the patient confirms who they are, it says why it called and does not hand off', async () => {
      // GPT-5.4 mini handed off here with an invented reason ("needs a callback about Thursday"):
      // the clinic knowing why it called is not the patient asking for anything.
      const { api, run } = await start(fakeDesk(), outbound());
      const result = await run('Sí, soy yo.', 'es');
      expect(api.events.some((e) => e.type === 'person_requested')).toBe(false);
      await result.expect.containsMessage({ role: 'assistant' }).judge(judge, {
        intent: 'Says, in Spanish, that the clinic is calling about her appointment (asking whether she can come is fine), without claiming she asked for anything or that a staff member is coming.',
      });
    });

    it('the same after the patient answered the phone with "¿Bueno?" first, as on a real line', async () => {
      // The voice test answered "¿Bueno?" before the opening; the model replied to that itself, and then
      // handed off after "Sí, soy yo" in two voice runs out of two.
      const { agent, api, run } = await start(fakeDesk(), outbound());
      await run('¿Bueno?', 'es');
      agent.openingSaid(); // as the worker does once the scripted opening is said
      await run('Sí, soy yo.', 'es');
      expect(api.events.some((e) => e.type === 'person_requested')).toBe(false);
    });

    it('if the patient then asks for a nurse, it hands off with what she said', async () => {
      const { api, run } = await start(fakeDesk(), outbound());
      await run('Sí, soy yo.', 'es');
      await run('¿Puedo hablar con una enfermera? Tengo una pregunta sobre mi dosis de metformina.', 'es');
      const brief = api.events.find((e) => e.type === 'person_requested')?.brief as { reason: string; facts: string[] } | undefined;
      expect(brief).toBeDefined();
      expect(JSON.stringify(brief)).toMatch(/metformin/i);
    });
  });
});
