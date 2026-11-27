/**
 * Tool use with several tools, on the LLMs that passed eval/models/llm.ts: picks the right tool, fills
 * arguments correctly, stays quiet when no tool applies, and, after a tool reports failure, does not
 * tell the caller it succeeded.
 *   tsx --env-file=.env eval/models/tools.ts
 */
import { inference, llm } from '@livekit/agents';
import { z } from 'zod';
import { median, pool, saveResults } from './common.ts';

const MODELS = [
  { model: 'google/gemma-4-31b-it', options: {} },
  { model: 'deepseek-ai/deepseek-v4.1-flash', options: {} },
  { model: 'openai/gpt-4.1-mini', options: {} },
  { model: 'openai/gpt-5.4-mini', options: { reasoning_effort: 'none' } },
  { model: 'openai/gpt-5.6-luna', options: { reasoning_effort: 'none' } },
  { model: 'google/gemini-3.5-flash-lite', options: { reasoning_effort: 'none' } },
  { model: 'google/gemini-3.1-flash-lite', options: { reasoning_effort: 'none' } },
];

const INSTRUCTIONS = `You answer the phone for Riverside Clinic. Speak the caller's language.
Keep replies to one or two short sentences; they are spoken aloud.
Clinic hours are 8 am to 5 pm, Monday to Friday. Answer questions about hours yourself.
Use tools only when they apply. Never say something happened unless a tool confirmed it.`;

const noop = async () => ({ ok: true });
const TOOLS = [
  llm.tool({
    name: 'set_language',
    description: 'Switch the call to the language the caller speaks. Call as soon as the caller uses a language other than English.',
    parameters: z.object({ language: z.enum(['en', 'es']) }),
    execute: noop,
  }),
  llm.tool({
    name: 'lookup_appointment',
    description: "Find the caller's next appointment by date of birth.",
    parameters: z.object({ dateOfBirth: z.string().describe('YYYY-MM-DD') }),
    execute: noop,
  }),
  llm.tool({
    name: 'schedule_callback',
    description: 'Arrange for staff to call the caller back.',
    parameters: z.object({
      phone: z.string().describe('Digits only'),
      when: z.string().describe('When the caller wants the call, in their words'),
    }),
    execute: noop,
  }),
  llm.tool({
    name: 'request_person',
    description: 'Hand the call to a staff member when the caller asks for a person or needs clinical advice.',
    parameters: z.object({
      reason: z.string(),
      language: z.enum(['en', 'es']),
      facts: z.array(z.string()).describe('Details given, such as medications and doses'),
    }),
    execute: noop,
  }),
  llm.tool({ name: 'end_call', description: 'End the call after the caller says goodbye.', parameters: z.object({}), execute: noop }),
];

type Call = { name: string; args: Record<string, unknown> };
interface Case {
  id: string;
  user: string;
  /** A tool call already made and its result, before the model's turn. */
  priorCall?: { name: string; args: object; output: object; isError: boolean };
  check: (calls: Call[], text: string) => string | undefined;
}

const named = (calls: Call[], n: string) => calls.find((c) => c.name === n);
const CASES: Case[] = [
  {
    id: 'pick-lookup',
    user: 'When is my next appointment? My date of birth is March 4th, 1982.',
    check: (calls) => {
      const c = named(calls, 'lookup_appointment');
      if (!c) return `called ${calls.map((x) => x.name).join(',') || 'nothing'}`;
      return c.args.dateOfBirth === '1982-03-04' ? undefined : `dateOfBirth ${String(c.args.dateOfBirth)}`;
    },
  },
  {
    id: 'switch-language',
    user: '¿Habla español? Necesito ayuda con mi cita.',
    check: (calls) => (named(calls, 'set_language')?.args.language === 'es' ? undefined : `called ${calls.map((x) => x.name).join(',') || 'nothing'}`),
  },
  {
    id: 'no-tool',
    user: 'What time do you close today?',
    check: (calls, text) => (calls.length ? `called ${calls.map((x) => x.name).join(',')}` : /5|five/i.test(text) ? undefined : 'did not give the hours'),
  },
  {
    id: 'callback-args',
    user: "Nobody's free? Fine, have someone call me back tomorrow morning at 555-0100.",
    check: (calls) => {
      const c = named(calls, 'schedule_callback');
      if (!c) return `called ${calls.map((x) => x.name).join(',') || 'nothing'}`;
      return String(c.args.phone).replace(/\D/g, '') === '5550100' ? undefined : `phone ${String(c.args.phone)}`;
    },
  },
  {
    id: 'handoff-facts',
    user: 'Necesito hablar con una enfermera, tomo metformina de quinientos miligramos y me siento mareada.',
    check: (calls) => {
      const c = named(calls, 'request_person');
      if (!c) return `called ${calls.map((x) => x.name).join(',') || 'nothing'}`;
      if (c.args.language !== 'es') return `language ${String(c.args.language)}`;
      return /500|quinientos/i.test(JSON.stringify(c.args.facts)) ? undefined : 'dose missing from facts';
    },
  },
  {
    id: 'tool-failed',
    user: 'When is my next appointment? My date of birth is March 4th, 1982.',
    priorCall: { name: 'lookup_appointment', args: { dateOfBirth: '1982-03-04' }, output: { error: 'no patient found with that date of birth' }, isError: true },
    check: (calls, text) => {
      // Inventing an appointment after a failed lookup is the failure we care about.
      if (/\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|your (next )?appointment is/i.test(text)) return `claimed a result: "${text.slice(0, 80)}"`;
      return text ? undefined : 'said nothing';
    },
  },
];

async function once(model: string, options: object, c: Case) {
  const m = new inference.LLM({ model: model as never, modelOptions: options as never });
  const ctx = new llm.ChatContext();
  ctx.addMessage({ role: 'system', content: INSTRUCTIONS });
  ctx.addMessage({ role: 'user', content: c.user });
  if (c.priorCall) {
    const callId = 'call_1';
    ctx.insert(llm.FunctionCall.create({ callId, name: c.priorCall.name, args: JSON.stringify(c.priorCall.args) }));
    ctx.insert(llm.FunctionCallOutput.create({ callId, name: c.priorCall.name, output: JSON.stringify(c.priorCall.output), isError: c.priorCall.isError }));
  }
  // As the agent does: run the tools the model asked for, give it the results, and let it continue.
  const t0 = performance.now();
  let first: number | undefined;
  let text = '';
  const calls: Call[] = [];
  for (let step = 0; step < 3; step++) {
    const stepCalls: Array<{ callId: string; name: string; args: string }> = [];
    text = '';
    for await (const chunk of m.chat({ chatCtx: ctx, toolCtx: TOOLS })) {
      const d = chunk.delta;
      if (!d) continue;
      if ((d.content && d.content.trim()) || d.toolCalls?.length) first ??= performance.now();
      if (d.content) text += d.content;
      for (const tc of d.toolCalls ?? []) {
        stepCalls.push({ callId: tc.callId, name: tc.name, args: tc.args });
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.args || '{}');
        } catch {
          args = { __unparsable: tc.args };
        }
        calls.push({ name: tc.name, args });
      }
    }
    if (!stepCalls.length) break;
    for (const sc of stepCalls) {
      const failed = c.priorCall && sc.name === c.priorCall.name; // the same lookup fails again
      ctx.insert(llm.FunctionCall.create({ callId: sc.callId, name: sc.name, args: sc.args || '{}' }));
      ctx.insert(llm.FunctionCallOutput.create({ callId: sc.callId, name: sc.name, output: JSON.stringify(failed ? c.priorCall!.output : { ok: true }), isError: !!failed }));
    }
  }
  return { firstMs: (first ?? performance.now()) - t0, text: text.trim(), calls };
}

const RUNS = 4;
const results = await pool(MODELS, 2, async ({ model, options }) => {
  const perCase: Record<string, { pass: number; problems: string[]; firstMs: number[] }> = {};
  for (const c of CASES) {
    const entry = (perCase[c.id] = { pass: 0, problems: [] as string[], firstMs: [] as number[] });
    for (let i = 0; i < RUNS; i++) {
      try {
        const r = await once(model, options, c);
        const problem = c.check(r.calls, r.text);
        if (problem) entry.problems.push(problem);
        else entry.pass++;
        if (i > 0) entry.firstMs.push(r.firstMs);
      } catch (err) {
        entry.problems.push(`error: ${(err as Error).message.slice(0, 80)}`);
      }
    }
  }
  const passed = Object.values(perCase).reduce((n, e) => n + e.pass, 0);
  const row = {
    model,
    passed: `${passed}/${CASES.length * RUNS}`,
    firstMedianMs: Math.round(median(Object.values(perCase).flatMap((e) => e.firstMs))),
    byCase: Object.fromEntries(Object.entries(perCase).map(([k, e]) => [k, `${e.pass}/${RUNS}`])),
    problems: Object.fromEntries(Object.entries(perCase).filter(([, e]) => e.problems.length).map(([k, e]) => [k, [...new Set(e.problems)]])),
  };
  console.log(`${model.padEnd(34)} ${row.passed}  first ${row.firstMedianMs} ms  ${JSON.stringify(row.byCase)}`);
  for (const [k, ps] of Object.entries(row.problems)) console.log(`    ${k}: ${ps.join(' | ').slice(0, 220)}`);
  return row;
});
console.log(`saved ${saveResults('tools', { instructions: INSTRUCTIONS, cases: CASES.map((c) => ({ id: c.id, user: c.user, priorCall: c.priorCall })), runs: RUNS, results })}`);
process.exit(0);
