import { Brief } from '@desk/domain';
import type { DeskClient } from '@desk/interpreter/deskClient.ts';
import { defineTool, type ToolDefinition, ToolRegistry } from '@desk/tools';
import { z } from 'zod';

export type Lang = 'en' | 'es';
/** `intake`: finding out why they called. `waiting`: a person has been asked for. */
export type Phase = 'intake' | 'waiting';

/** What the intake's tools may see and do. Code owns all of it; the model only proposes. */
export interface IntakeContext {
  callId: string;
  desk: Pick<DeskClient, 'event' | 'toolCall'>;
  language(): Lang;
  setLanguage(language: Lang): void;
  phase(): Phase;
  setPhase(phase: Phase): void;
  /** Counts offers to a person, so each new offer is a new event, not a duplicate of the first. */
  offerRound(): number;
  /** Hang up once the agent has finished saying goodbye. */
  requestEnd(): void;
  /** True once the call is being handed to a person: no tool may act after that. */
  leaving(): boolean;
}

/** Fixes the context type, so each tool's callbacks are checked against it. */
const tool = <S extends z.ZodObject, R>(def: ToolDefinition<IntakeContext, S, R>) => defineTool(def);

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

const setLanguage = tool({
  name: 'set_language',
  description: 'Switch the call to the language the caller is speaking. Call it as soon as the caller speaks Spanish, or switches back to English.',
  parameters: z.object({ language: z.enum(['en', 'es']) }),
  phases: ['intake', 'waiting'],
  effect: 'write',
  execute: async ({ language }, ctx) => {
    ctx.setLanguage(language);
    return { language: language as Lang };
  },
});

const requestPerson = tool({
  name: 'request_person',
  description:
    'Ask for a clinic staff member to take the call. Use it when the caller asks for a person, needs clinical advice, ' +
    'or once you know why they are calling. Pass what you learned; do not tell the caller anyone is coming unless this succeeds.',
  parameters: z.object({
    reason: z.string().describe('Why they are calling, one sentence. Always in English: the staff member reads English.'),
    facts: z
      .array(z.string())
      .describe('Every detail the caller gave: medication names with doses, symptoms, dates. One per item, in English.'),
    openQuestions: z.array(z.string()).describe('What the staff member still needs to ask'),
  }),
  phases: ['intake'],
  effect: 'handoff',
  precondition: ({ context }) => (context.phase() === 'intake' ? undefined : 'a person has already been asked for'),
  execute: async ({ reason, facts, openQuestions }, ctx) => {
    // The language is the one code settled on, not one the model restates.
    const brief = Brief.safeParse({ reason, language: ctx.language(), facts, openQuestions });
    if (!brief.success) throw new Error(`the summary was not valid: ${brief.error.issues.map((i) => i.message).join('; ')}`);
    await report(ctx, `person-requested-${ctx.offerRound()}`, { type: 'person_requested', brief: brief.data });
    ctx.setPhase('waiting');
    return { requested: true, typicalWait: 'a minute or two' };
  },
});

const addDetails = tool({
  name: 'add_details',
  description:
    'A staff member has already been asked for. Use this when the caller gives more details while waiting ' +
    '(medications and doses, symptoms, dates), so the staff member sees them before answering.',
  parameters: z.object({
    facts: z.array(z.string()).describe('Each new detail, one per item, in English, with doses and units'),
  }),
  phases: ['waiting'],
  effect: 'write',
  execute: async ({ facts }, ctx) => {
    const clean = facts.map((f) => f.trim()).filter(Boolean).slice(0, 10);
    if (!clean.length) throw new Error('no details were given');
    await report(ctx, `details-${hash(JSON.stringify(clean))}`, { type: 'details_added', facts: clean });
    return { added: clean.length };
  },
});

const scheduleCallback = tool({
  name: 'schedule_callback',
  description: 'Arrange for clinic staff to call the caller back. Use it when the caller prefers a callback to waiting. Needs their phone number and when to call.',
  parameters: z.object({
    phone: z.string().describe('The number to call back, digits only'),
    when: z.string().describe('When they want the call, in their words'),
  }),
  phases: ['intake', 'waiting'],
  effect: 'write',
  execute: async ({ phone, when }, ctx) => {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) throw new Error('the phone number is incomplete; ask for the full number');
    await report(ctx, `callback-${digits}`, { type: 'callback_requested', phone: digits, when });
    return { scheduled: true, phone: digits, when };
  },
});

const endCall = tool({
  name: 'end_call',
  description: 'End the call after the caller says goodbye or has nothing more to ask. Say goodbye in the same turn.',
  parameters: z.object({}),
  phases: ['intake', 'waiting'],
  effect: 'write',
  execute: async (_args, ctx) => {
    ctx.requestEnd();
    return { ending: true };
  },
});

export const INTAKE_TOOLS = [setLanguage, requestPerson, addDetails, scheduleCallback, endCall];

/**
 * The intake's registry: no tool acts once the call is being handed over, and every attempt is
 * audited (argument names only: values can carry health details).
 */
export function intakeRegistry(): ToolRegistry<IntakeContext> {
  return new ToolRegistry<IntakeContext>(INTAKE_TOOLS, {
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
  });
}
