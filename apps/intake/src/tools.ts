import { Brief, type Lang, LANGS } from '@desk/domain';
import type { DeskClient } from '@desk/interpreter/deskClient.ts';
import type { BriefField, PackBody, ToolSpec } from '@desk/packs';
import { type ToolDefinition, ToolRegistry } from '@desk/tools';
import { z } from 'zod';
import { type SecretLookup, workerSecrets } from '@desk/interpreter/secrets.ts';
import { webhookExecute } from './webhook.ts';

export type { Lang };
/** `intake`: finding out why they called. `waiting`: a person has been asked for. */
export type Phase = 'intake' | 'waiting';

/** What the intake's tools may see and do. Code owns all of it; the model only proposes. */
export interface IntakeContext {
  callId: string;
  desk: Pick<DeskClient, 'event' | 'toolCall'>;
  language(): Lang;
  setLanguage(language: Lang): void;
  /** The languages the call's pack serves callers in; set_language refuses others. */
  languages?(): Lang[];
  phase(): Phase;
  setPhase(phase: Phase): void;
  /** Counts offers to a person, so each new offer is a new event, not a duplicate of the first. */
  offerRound(): number;
  /** Hang up once the agent has finished saying goodbye. */
  requestEnd(): void;
  /** True once the call is being handed to a person: no tool may act after that. */
  leaving(): boolean;
  /** Why a handoff may not happen yet (an outbound call before the patient has answered), or undefined. */
  handoffRefusal?(): string | undefined;
}

/** Short stable id for an event made from the same arguments, so a retry is a duplicate, not a second fact. */
function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

/** Applies an event through the API's state machine; a refusal or an outage is a tool failure. */
async function report(ctx: IntakeContext, eventId: string, body: Record<string, unknown>) {
  const result = await ctx.desk.event(ctx.callId, eventId, body);
  if (!result) throw new Error('the call system could not be reached');
  if (result.status === 'rejected') throw new Error(result.reason ?? 'refused by the call system');
  return result;
}

type Handler = Pick<ToolDefinition<IntakeContext, z.ZodObject, unknown>, 'execute' | 'precondition'>;

/** Asks for a person with a brief; `fields` are the pack's own details, labelled in the brief. */
function requestPerson(fields: BriefField[]): Handler {
  return {
    precondition: ({ context }) => (context.phase() === 'intake' ? context.handoffRefusal?.() : 'a person has already been asked for'),
    execute: async (args, ctx) => {
      const { reason, facts, openQuestions, details: given } = args as { reason: string; facts: string[]; openQuestions: string[]; details?: Record<string, unknown> };
      const details = fields.flatMap((f) => {
        const v = typeof given?.[f.key] === 'string' ? (given[f.key] as string).trim() : '';
        return v ? [{ label: f.label, value: v.slice(0, 300) }] : [];
      });
      // A required detail the caller never gave does not stop the handoff: the person is told to ask.
      const missing = fields.filter((f) => f.required && !details.some((d) => d.label === f.label)).map((f) => `${f.label}: not given yet`);
      // The language is the one code settled on, not one the model restates.
      const brief = Brief.safeParse({ reason, language: ctx.language(), facts, openQuestions: [...(openQuestions ?? []), ...missing].slice(0, 10), details });
      if (!brief.success) throw new Error(`the summary was not valid: ${brief.error.issues.map((i) => i.message).join('; ')}`);
      // A failure says what to do next: left to the instructions, GPT-5.4 mini sometimes told the caller
      // to ring back later instead of offering the callback the clinic would make.
      await report(ctx, `person-requested-${ctx.offerRound()}`, { type: 'person_requested', brief: brief.data }).catch((err: Error) => {
        throw new Error(`${err.message}. Tell the caller you could not reach anyone right now, and offer to arrange a callback (schedule_callback); do not say anyone is coming`);
      });
      ctx.setPhase('waiting');
      return { requested: true, typicalWait: 'a minute or two' };
    },
  };
}

/**
 * What the built-in tools do. Their wording, parameters, phases and timeouts come from the pack; what
 * they do stays here. Publishing a pack checks that each one's schema gives its handler what it needs
 * (BUILTIN_CONTRACTS), and each still checks its own arguments, since the schema is data.
 */
export const BUILTIN_HANDLERS: Record<string, Handler> = {
  set_language: {
    execute: async (args, ctx) => {
      const { language } = z.object({ language: z.enum(LANGS as [Lang, ...Lang[]]) }).parse(args);
      const served = ctx.languages?.() ?? LANGS;
      if (!served.includes(language)) throw new Error(`this line does not serve callers in ${language}; say so in the caller's language and offer a callback`);
      ctx.setLanguage(language);
      return { language };
    },
  },
  request_person: requestPerson([]),
  add_details: {
    execute: async (args, ctx) => {
      const { facts } = args as { facts: string[] };
      const clean = (facts ?? []).map((f) => String(f).trim()).filter(Boolean).slice(0, 10);
      if (!clean.length) throw new Error('no details were given');
      await report(ctx, `details-${hash(JSON.stringify(clean))}`, { type: 'details_added', facts: clean });
      return { added: clean.length };
    },
  },
  schedule_callback: {
    execute: async (args, ctx) => {
      const { phone, when } = args as { phone: string; when: string };
      const digits = String(phone).replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15) throw new Error('the phone number is incomplete; ask for the full number');
      await report(ctx, `callback-${digits}`, { type: 'callback_requested', phone: digits, when });
      return { scheduled: true, phone: digits, when };
    },
  },
  end_call: {
    execute: async (_args, ctx) => {
      ctx.requestEnd();
      return { ending: true };
    },
  },
};

/** One tool from its pack spec: the wording and schema are the pack's, the action is a handler. */
export function toolFromSpec(
  spec: ToolSpec,
  pack: { id: string; version: number },
  secretOf: SecretLookup = workerSecrets(),
  briefFields: BriefField[] = [],
): ToolDefinition<IntakeContext, z.ZodObject, unknown> {
  let parameters = z.fromJSONSchema(spec.parameters as never) as unknown as z.ZodObject;
  const asksForPerson = spec.handler.kind === 'builtin' && spec.handler.name === 'request_person';
  // The pack's brief fields join request_person's arguments, each described as the pack describes it.
  if (asksForPerson && briefFields.length) {
    const shape = Object.fromEntries(briefFields.map((f) => [f.key, z.string().max(300).optional().describe(f.description)]));
    parameters = parameters.extend({ details: z.object(shape).optional().describe('Details the person taking the call needs. Leave out any the caller did not give; never guess one.') });
  }
  const base = { name: spec.name, description: spec.description, parameters, phases: spec.phases, effect: spec.effect, ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}) };
  if (spec.handler.kind === 'webhook') return { ...base, execute: webhookExecute(spec as ToolSpec & { handler: { kind: 'webhook' } }, pack, secretOf) as Handler['execute'] };
  const handler = asksForPerson ? requestPerson(briefFields) : BUILTIN_HANDLERS[spec.handler.name];
  if (!handler) throw new Error(`tool ${spec.name}: no built-in handler "${spec.handler.name}"`);
  return { ...base, ...handler };
}

/**
 * The intake's registry, built from the call's pack: its enabled tools, the leaving guard, and an audit
 * of every attempt (argument names only: values can carry health details).
 */
export function intakeRegistry(
  body: PackBody,
  pack: { id: string; version: number } = { id: 'builtin', version: 0 },
  secretOf: SecretLookup = workerSecrets(),
): ToolRegistry<IntakeContext> {
  return new ToolRegistry<IntakeContext>(
    body.tools.filter((t) => t.enabled !== false).map((t) => toolFromSpec(t, pack, secretOf, body.brief?.fields ?? [])),
    {
      before: [({ context }) => (context.leaving() ? 'the call is being handed to a person' : undefined)],
      after: [
        ({ tool, args, context }, outcome) =>
          context.desk.toolCall(context.callId, {
            tool,
            argNames: Object.keys((args as object) ?? {}),
            ok: outcome.ok,
            ...(outcome.ok ? {} : { reason: outcome.reason }),
            durationMs: outcome.durationMs,
          }),
      ],
    },
  );
}
