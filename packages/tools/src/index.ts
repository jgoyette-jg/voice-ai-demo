import { llm } from '@livekit/agents';
import type { z } from 'zod';

/**
 * Tool registry. The model proposes a tool call; this decides whether it may happen, runs it, records
 * it, and tells the model plainly when it did not happen. See docs/tools.md.
 *
 * The agents SDK validates arguments against the schema and runs `execute`. It has no hook before
 * a tool runs, so preconditions, policy, duplicate suppression and timeouts wrap `execute` here.
 */

export type Effect = 'read' | 'write' | 'handoff';

/** What every tool and hook can see. `C` is the agent's own context: call id, state, clients. */
export interface ToolCall<C, A = unknown> {
  tool: string;
  effect: Effect;
  args: A;
  context: C;
  toolCallId: string;
}

export interface ToolDefinition<C, S extends z.ZodObject = z.ZodObject, R = unknown> {
  name: string;
  /** Tells the model when to use it. The most common cause of a wrong tool choice is this text. */
  description: string;
  parameters: S;
  /** Agent phases that may offer this tool. */
  phases: readonly string[];
  effect: Effect;
  timeoutMs?: number;
  /** From our own state, never from the model. A reason means refused: `execute` does not run. */
  precondition?: (call: ToolCall<C, z.infer<S>>) => string | undefined;
  /** Returns facts for the model to put into words, not sentences. */
  execute: (args: z.infer<S>, context: C, signal: AbortSignal) => Promise<R>;
}

export type Outcome = { ok: true; result: unknown; durationMs: number; replayed: boolean } | { ok: false; reason: string; durationMs: number };

export interface Hooks<C> {
  /** Registry-wide policy, run after the tool's own precondition. A reason refuses the call. */
  before?: Array<(call: ToolCall<C>) => string | undefined | Promise<string | undefined>>;
  /** Audit, tracing, metrics. Run for every call, allowed or not. Failures here are logged, never surfaced. */
  after?: Array<(call: ToolCall<C>, outcome: Outcome) => void | Promise<void>>;
}

export function defineTool<C, S extends z.ZodObject, R>(def: ToolDefinition<C, S, R>): ToolDefinition<C, S, R> {
  return def;
}

const DEFAULT_TIMEOUT_MS = 5000;

export class ToolRegistry<C> {
  private readonly tools = new Map<string, ToolDefinition<C, z.ZodObject, unknown>>();

  constructor(
    definitions: Array<ToolDefinition<C, any, any>>,
    private readonly hooks: Hooks<C> = {},
  ) {
    for (const d of definitions) {
      const problems = [
        !/^[a-z][a-z0-9_]{0,63}$/.test(d.name) && 'name must be snake_case',
        d.description.trim().length < 20 && 'description too short to tell the model when to use it',
        d.phases.length === 0 && 'no phases',
        this.tools.has(d.name) && 'duplicate name',
      ].filter(Boolean);
      if (problems.length) throw new Error(`tool ${d.name}: ${problems.join(', ')}`);
      this.tools.set(d.name, d);
    }
  }

  names(phase?: string): string[] {
    return [...this.tools.values()].filter((t) => !phase || t.phases.includes(phase)).map((t) => t.name);
  }

  /**
   * The tools one phase may use, bound to one call's context, as the SDK expects them. A duplicate
   * `write` (same tool, same arguments, already succeeded in this set) returns the first result
   * instead of acting twice. Build a new set per call, so this memory is per call.
   */
  forPhase(phase: string, context: C): llm.FunctionTool<any, any, any>[] {
    const done = new Map<string, unknown>();
    return [...this.tools.values()]
      .filter((t) => t.phases.includes(phase))
      .map((t) =>
        llm.tool({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          execute: async (args: unknown, opts) => {
            const call: ToolCall<C> = { tool: t.name, effect: t.effect, args, context, toolCallId: opts.toolCallId };
            const outcome = await this.run(t, call, opts.abortSignal, done);
            await this.after(call, outcome);
            if (!outcome.ok) throw new llm.ToolError(`${t.name} did not happen: ${outcome.reason}`);
            return outcome.result;
          },
        }),
      );
  }

  private async run(
    t: ToolDefinition<C, z.ZodObject, unknown>,
    call: ToolCall<C>,
    callerSignal: AbortSignal | undefined,
    done: Map<string, unknown>,
  ): Promise<Outcome> {
    const started = performance.now();
    const fail = (reason: string): Outcome => ({ ok: false, reason, durationMs: performance.now() - started });

    const refused = t.precondition?.(call as never);
    if (refused) return fail(refused);
    for (const policy of this.hooks.before ?? []) {
      const reason = await policy(call);
      if (reason) return fail(reason);
    }

    const key = `${t.name}:${JSON.stringify(call.args)}`;
    if (t.effect !== 'read' && done.has(key)) {
      return { ok: true, result: done.get(key), durationMs: performance.now() - started, replayed: true };
    }

    const timeoutMs = t.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(callerSignal ? [callerSignal] : [])]);
    try {
      const result = await Promise.race([
        t.execute(call.args as never, call.context, signal),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ]);
      // A tool that stops when cancelled and returns anyway did not finish: never report that as success.
      if (signal.aborted) return fail(callerSignal?.aborted ? 'cancelled' : `timed out after ${timeoutMs} ms`);
      if (t.effect !== 'read') done.set(key, result);
      return { ok: true, result, durationMs: performance.now() - started, replayed: false };
    } catch (err) {
      if (signal.aborted) return fail(callerSignal?.aborted ? 'cancelled' : `timed out after ${timeoutMs} ms`);
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  private async after(call: ToolCall<C>, outcome: Outcome): Promise<void> {
    for (const hook of this.hooks.after ?? []) {
      try {
        await hook(call, outcome);
      } catch (err) {
        console.error(`after-hook failed for ${call.tool}`, err);
      }
    }
  }
}
