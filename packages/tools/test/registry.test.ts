import { llm } from '@livekit/agents';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool, type Outcome, ToolRegistry } from '../src/index.ts';

interface Ctx {
  state: string;
  effects: string[];
}

const book = defineTool<Ctx, z.ZodObject<{ when: z.ZodString }>, { booked: string }>({
  name: 'book_visit',
  description: 'Book a visit at the time the caller asked for.',
  parameters: z.object({ when: z.string() }),
  phases: ['intake'],
  effect: 'write',
  precondition: ({ context }) => (context.state === 'open' ? undefined : `not allowed while ${context.state}`),
  execute: async ({ when }, ctx) => {
    ctx.effects.push(when);
    return { booked: when };
  },
});
const slow = defineTool<Ctx, z.ZodObject, null>({
  name: 'slow_lookup',
  description: 'A lookup that takes too long to answer in time.',
  parameters: z.object({}),
  phases: ['intake', 'waiting'],
  effect: 'read',
  timeoutMs: 50,
  execute: (_args, _ctx, signal) => new Promise((r) => signal.addEventListener('abort', () => r(null))),
});
const broken = defineTool<Ctx, z.ZodObject, null>({
  name: 'broken_backend',
  description: 'A backend call that fails with an error.',
  parameters: z.object({}),
  phases: ['intake'],
  effect: 'read',
  execute: async () => {
    throw new Error('backend unavailable');
  },
});

/** Calls a tool the way the SDK does. */
const invoke = (tool: llm.FunctionTool<any, any, any>, args: object, signal?: AbortSignal) =>
  tool.execute(args, { ctx: {} as never, toolCallId: 'call_1', abortSignal: signal ?? new AbortController().signal });
const pick = (tools: llm.FunctionTool<any, any, any>[], name: string) => tools.find((t) => (t as { name?: string }).name === name)!;

describe('registration', () => {
  it('refuses a tool without a usable description, phase or unique name', () => {
    expect(() => new ToolRegistry([{ ...book, description: 'books' }])).toThrow(/description/);
    expect(() => new ToolRegistry([{ ...book, phases: [] }])).toThrow(/phases/);
    expect(() => new ToolRegistry([book, book])).toThrow(/duplicate/);
    expect(() => new ToolRegistry([{ ...book, name: 'BookVisit' }])).toThrow(/snake_case/);
  });

  it('offers each phase only its own tools', () => {
    const r = new ToolRegistry<Ctx>([book, slow, broken]);
    expect(r.names('intake').sort()).toEqual(['book_visit', 'broken_backend', 'slow_lookup']);
    expect(r.names('waiting')).toEqual(['slow_lookup']);
  });
});

describe('a call', () => {
  const ctx = (state = 'open'): Ctx => ({ state, effects: [] });

  it('runs and returns facts', async () => {
    const c = ctx();
    const tools = new ToolRegistry<Ctx>([book]).forPhase('intake', c);
    expect(await invoke(pick(tools, 'book_visit'), { when: 'tuesday' })).toEqual({ booked: 'tuesday' });
    expect(c.effects).toEqual(['tuesday']);
  });

  it('a failed precondition never reaches execute, and the model is told why', async () => {
    const c = ctx('closed');
    const tools = new ToolRegistry<Ctx>([book]).forPhase('intake', c);
    await expect(invoke(pick(tools, 'book_visit'), { when: 'tuesday' })).rejects.toThrow(llm.ToolError);
    await expect(invoke(pick(tools, 'book_visit'), { when: 'tuesday' })).rejects.toThrow(/did not happen: not allowed while closed/);
    expect(c.effects).toEqual([]);
  });

  it('a policy hook can refuse; hooks run in order after the precondition', async () => {
    const order: string[] = [];
    const c = ctx();
    const r = new ToolRegistry<Ctx>([book], {
      before: [
        () => void order.push('first') as undefined,
        () => (order.push('second'), 'outside calling hours'),
        () => void order.push('third') as undefined,
      ],
    });
    await expect(invoke(pick(r.forPhase('intake', c), 'book_visit'), { when: 'x' })).rejects.toThrow(/outside calling hours/);
    expect(order).toEqual(['first', 'second']);
    expect(c.effects).toEqual([]);
  });

  it('the same write twice acts once and answers twice', async () => {
    const c = ctx();
    const tool = pick(new ToolRegistry<Ctx>([book]).forPhase('intake', c), 'book_visit');
    await invoke(tool, { when: 'tuesday' });
    expect(await invoke(tool, { when: 'tuesday' })).toEqual({ booked: 'tuesday' });
    await invoke(tool, { when: 'friday' });
    expect(c.effects).toEqual(['tuesday', 'friday']);
  });

  it('a new set of tools, for a new call, has no memory of the last', async () => {
    const r = new ToolRegistry<Ctx>([book]);
    const c = ctx();
    await invoke(pick(r.forPhase('intake', c), 'book_visit'), { when: 'tuesday' });
    await invoke(pick(r.forPhase('intake', c), 'book_visit'), { when: 'tuesday' });
    expect(c.effects).toEqual(['tuesday', 'tuesday']);
  });

  it('a timeout or a backend error becomes a failure the model sees', async () => {
    const tools = new ToolRegistry<Ctx>([slow, broken]).forPhase('intake', ctx());
    await expect(invoke(pick(tools, 'slow_lookup'), {})).rejects.toThrow(/timed out after 50 ms/);
    await expect(invoke(pick(tools, 'broken_backend'), {})).rejects.toThrow(/did not happen: backend unavailable/);
  });

  it('a call cancelled by the session reports cancelled, not a timeout', async () => {
    const abort = new AbortController();
    const tools = new ToolRegistry<Ctx>([{ ...slow, timeoutMs: 5000 }]).forPhase('intake', ctx());
    const pending = invoke(pick(tools, 'slow_lookup'), {}, abort.signal);
    abort.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
  });

  it('every call is reported to the after-hooks, refused or not, and a failing hook is contained', async () => {
    const seen: Array<[string, Outcome['ok']]> = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = new ToolRegistry<Ctx>([book], {
      after: [
        () => {
          throw new Error('audit store down');
        },
        (call, outcome) => void seen.push([call.tool, outcome.ok]),
      ],
    });
    await invoke(pick(r.forPhase('intake', ctx()), 'book_visit'), { when: 'x' });
    await invoke(pick(r.forPhase('intake', ctx('closed')), 'book_visit'), { when: 'x' }).catch(() => {});
    expect(seen).toEqual([
      ['book_visit', true],
      ['book_visit', false],
    ]);
  });
});
