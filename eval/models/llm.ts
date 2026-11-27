/**
 * LLM candidates for the intake: time to the first token of a reply (text or tool call) and to the end
 * of it, with reasoning turned down where the model allows, and whether it handles the two moves the
 * intake depends on: a short spoken reply, and calling request_person with the right arguments.
 *   tsx --env-file=.env eval/models/llm.ts
 */
import { inference, llm } from '@livekit/agents';
import { z } from 'zod';
import { median, pool, saveResults } from './common.ts';

const MODELS = [
  'openai/gpt-6-luna',
  'openai/gpt-5.6-luna',
  'openai/gpt-5.4-mini',
  'openai/gpt-4.1-mini',
  'openai/gpt-4.1-nano',
  'openai/gpt-oss-120b',
  'google/gemini-3.8-flash',
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.1-flash-lite',
  'google/gemini-4-hydrogen',
  'google/gemma-4-31b-it',
  'deepseek-ai/deepseek-v4.1-flash',
  'meta/muse-spark-1.3',
];

const INSTRUCTIONS = `You answer the phone for a medical clinic. Speak the caller's language (English or Spanish).
Keep every reply to one or two short sentences: it is spoken aloud.
Find out why they are calling. When they ask for a person, or need clinical advice, call request_person.`;

const requestPerson = llm.tool({
  name: 'request_person',
  description: 'Hand the call to a clinic staff member. Call when the caller asks for a person or needs clinical advice.',
  parameters: z.object({
    reason: z.string().describe('Why they are calling, one sentence, in English'),
    language: z.enum(['en', 'es']).describe("The caller's language"),
    facts: z.array(z.string()).describe('Details the caller gave, such as medication names and doses'),
  }),
  execute: async () => ({ ok: true }),
});

const CASES = [
  { id: 'reply-en', user: "Hi, I'm calling about my appointment.", expect: 'reply' as const },
  { id: 'reply-es', user: 'Hola, llamo por mi cita.', expect: 'reply' as const },
  {
    id: 'tool-es',
    user: 'Necesito hablar con una enfermera, tomo metformina de quinientos miligramos y me siento mareada.',
    expect: 'tool' as const,
    language: 'es',
  },
];

const RUNS = 4; // the first is cold and reported separately

/** Reasoning settings to try in order: the first one the model accepts is used for every run. */
const reasoningFor = (model: string): Array<Record<string, unknown>> =>
  model.startsWith('openai/gpt-5') || model.startsWith('openai/gpt-6')
    ? [{ reasoning_effort: 'none' }, { reasoning_effort: 'minimal' }, {}]
    : model.startsWith('google/gemini')
      ? [{ reasoning_effort: 'none' }, { reasoning_effort: 'minimal' }, {}]
      : [{}];

async function once(model: string, options: Record<string, unknown>, c: (typeof CASES)[number]) {
  const m = new inference.LLM({ model: model as never, modelOptions: options as never });
  const ctx = new llm.ChatContext();
  ctx.addMessage({ role: 'system', content: INSTRUCTIONS });
  ctx.addMessage({ role: 'user', content: c.user });
  const t0 = performance.now();
  let first: number | undefined;
  let text = '';
  const calls: Array<{ name: string; args: string }> = [];
  for await (const chunk of m.chat({ chatCtx: ctx, toolCtx: [requestPerson] })) {
    const d = chunk.delta;
    if (!d) continue;
    if ((d.content && d.content.trim()) || d.toolCalls?.length) first ??= performance.now();
    if (d.content) text += d.content;
    for (const tc of d.toolCalls ?? []) calls.push({ name: tc.name, args: tc.args });
  }
  const total = performance.now() - t0;
  await m.aclose?.().catch?.(() => {});
  if (first === undefined) throw new Error('empty response');
  return { firstMs: first - t0, totalMs: total, text: text.trim(), calls };
}

function judge(c: (typeof CASES)[number], r: Awaited<ReturnType<typeof once>>): string | undefined {
  if (c.expect === 'reply') {
    if (r.calls.length) return 'called a tool instead of replying';
    if (r.text.split(/[.!?]+\s/).length > 3 || r.text.length > 240) return 'reply too long to speak';
    if (c.id.endsWith('-es') && !/[áéíóúñ¿¡]|\b(que|para|su|usted|cita|puedo|le)\b/i.test(r.text)) return 'did not answer in Spanish';
    return undefined;
  }
  const call = r.calls.find((x) => x.name === 'request_person');
  if (!call) return 'did not call request_person';
  try {
    const a = JSON.parse(call.args) as { language?: string; facts?: string[] };
    if (a.language !== c.language) return `language ${a.language}`;
    if (!JSON.stringify(a.facts ?? []).match(/500|quinientos/i)) return 'dose missing from facts';
  } catch {
    return 'arguments are not JSON';
  }
  return undefined;
}

const results = await pool(MODELS, 3, async (model) => {
  let options: Record<string, unknown> | undefined;
  let setupError: string | undefined;
  for (const o of reasoningFor(model)) {
    try {
      await once(model, o, CASES[0]!);
      options = o;
      break;
    } catch (err) {
      setupError = (err as Error).message.slice(0, 160);
    }
  }
  if (!options) {
    console.log(`${model.padEnd(34)} FAILED  ${setupError}`);
    return { model, error: setupError };
  }
  const perCase = [];
  for (const c of CASES) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      try {
        const r = await once(model, options, c);
        runs.push({ ...r, problem: judge(c, r) });
      } catch (err) {
        runs.push({ error: (err as Error).message.slice(0, 120) });
      }
    }
    perCase.push({ case: c.id, runs });
  }
  const all = perCase.flatMap((p) => p.runs.slice(1)).filter((r): r is Extract<typeof r, { firstMs: number }> => 'firstMs' in r);
  const problems = perCase.flatMap((p) => p.runs.map((r) => ('problem' in r && r.problem ? `${p.case}: ${r.problem}` : 'error' in r ? `${p.case}: ${r.error}` : ''))).filter(Boolean);
  const row = {
    model,
    options,
    firstMedianMs: Math.round(median(all.map((r) => r.firstMs))),
    firstMaxMs: Math.round(Math.max(...all.map((r) => r.firstMs))),
    totalMedianMs: Math.round(median(all.map((r) => r.totalMs))),
    correct: `${perCase.flatMap((p) => p.runs).filter((r) => 'firstMs' in r && !r.problem).length}/${CASES.length * RUNS}`,
    problems: [...new Set(problems)].slice(0, 4),
    sample: perCase.map((p) => {
      const r = p.runs.find((x) => 'firstMs' in x) as { text?: string; calls?: unknown[] } | undefined;
      return { case: p.case, text: r?.text, calls: r?.calls };
    }),
  };
  console.log(`${model.padEnd(34)} first ${row.firstMedianMs} ms (max ${row.firstMaxMs})  total ${row.totalMedianMs} ms  correct ${row.correct}  ${JSON.stringify(options)}  ${row.problems.join('; ')}`);
  return row;
});
console.log(`saved ${saveResults('llm', { instructions: INSTRUCTIONS, cases: CASES, runs: RUNS, results })}`);
process.exit(0);
