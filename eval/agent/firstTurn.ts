/**
 * How long the intake takes to answer a caller's first Spanish turn, with the real model: from the
 * caller's words to the agent's first reply (its text; the voice adds the same on both sides of a
 * comparison). Also lists the tools the model called before that reply (each is at least one more
 * trip to the model, unless called together), and prints each reply so its language can be read.
 *
 *   tsx --env-file=.env eval/agent/firstTurn.ts [n=10]
 *
 * Written to measure removing set_language (docs/prd.md, Agent design): the tool made a Spanish
 * caller's first reply wait for the model to switch first. Text in, no speech-to-text.
 */
import { initializeLogger, llm, voice } from '@livekit/agents';
import { makeLLM } from '../../apps/interpreter/src/models.ts';
import { BUILT_IN } from '@desk/packs';
import { IntakeAgent } from '../../apps/intake/src/intake.ts';
import { intakeRegistry } from '../../apps/intake/src/tools.ts';

initializeLogger({ pretty: false, level: 'error' });
const N = Number(process.argv[2] ?? 10);
const CLINIC = BUILT_IN.clinic!;
const TURN = 'Hola, necesito hablar con alguien sobre mi receta de insulina, por favor.';
const desk = {
  event: async () => ({ status: 'applied' as const, state: 'offered' as const }),
  toolCall: async () => {},
};

const times: number[] = [];
const requests: number[] = [];
for (let i = 0; i < N; i++) {
  const agent = new IntakeAgent(intakeRegistry(CLINIC), { callId: `t${i}`, desk: desk as never, pack: CLINIC });
  const session = new voice.AgentSession({ llm: makeLLM() });
  await session.start({ agent });
  const t0 = performance.now();
  let first: number | undefined;
  let said = '';
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
    const item = ev.item as { role?: string; content?: unknown[] };
    if (item.role === 'assistant' && first === undefined) {
      first = performance.now() - t0;
      said = (item.content ?? []).filter((c) => typeof c === 'string').join(' ');
    }
  });
  // What speech-to-text would have reported, and the hook the SDK runs before replying to a spoken
  // turn (session.run, text, skips it), for an agent that has them.
  const a = agent as unknown as { heard?: (l: string, t: string) => void };
  if (a.heard) {
    a.heard('es', TURN);
    await agent.onUserTurnCompleted(agent.chatCtx.copy(), llm.ChatMessage.create({ role: 'user', content: [TURN] }));
  }
  const run = await session.run({ userInput: TURN }).wait();
  // Tools called before the first reply: the caller hears nothing until the model has seen their results.
  const upTo = run.events.findIndex((e) => e.type === 'message');
  const tools = run.events.slice(0, upTo < 0 ? undefined : upTo).filter((e) => e.type === 'function_call').map((e) => (e as { item: { name: string } }).item.name);
  console.log(`  ${Math.round(first ?? NaN)} ms, tools first: ${tools.join(', ') || 'none'}: ${said.slice(0, 80)}`);
  times.push(first ?? NaN);
  requests.push(tools.length);
  await session.close();
}
const sorted = [...times].sort((a, b) => a - b);
const q = (p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!);
const tools = intakeRegistry(CLINIC).names('intake');
console.log(`tools offered in intake: ${tools.length} (${tools.join(', ')})`);
console.log(`first Spanish turn, n=${N}: to the first reply p50 ${q(0.5)} ms, p90 ${q(0.9)} ms, max ${Math.round(sorted.at(-1)!)} ms`);
console.log(`tools called before the first reply: ${requests.join(' ')}`);
