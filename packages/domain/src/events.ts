import { z } from 'zod';

/** What the operator reads before claiming a call. Model-proposed, schema-validated. */
export const Brief = z.object({
  reason: z.string().min(1).max(500),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
  facts: z.array(z.string().max(300)).max(20).default([]),
  openQuestions: z.array(z.string().max(300)).max(10).default([]),
  /** The pack's own fields (a policy number), labelled as the pack named them when the call happened. */
  details: z.array(z.object({ label: z.string().min(1).max(60), value: z.string().min(1).max(300) })).max(10).default([]),
});
export type Brief = z.infer<typeof Brief>;

const base = { eventId: z.string().min(1).max(200), at: z.coerce.date() };

export const CallEvent = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('dialing') }),
  z.object({ ...base, type: z.literal('ai_joined') }),
  z.object({ ...base, type: z.literal('person_requested'), brief: Brief }),
  z.object({ ...base, type: z.literal('claimed'), operatorId: z.string().min(1) }),
  // An in-person session opened on a tablet: held by the staff member who opened it (docs/in-person.md).
  z.object({ ...base, type: z.literal('in_person_started'), operatorId: z.string().min(1), brief: Brief }),
  z.object({ ...base, type: z.literal('bridge_requested'), attempt: z.number().int().min(1) }),
  z.object({ ...base, type: z.literal('bridge_ready'), attempt: z.number().int().min(1) }),
  z.object({ ...base, type: z.literal('bridge_lost'), attempt: z.number().int().min(1) }),
  // Planned handover, make before break: N+1 stands by, N leaves at a pause, N+1 becomes active.
  z.object({ ...base, type: z.literal('handover_requested'), attempt: z.number().int().min(2) }),
  z.object({ ...base, type: z.literal('handover_completed'), attempt: z.number().int().min(2) }),
  z.object({ ...base, type: z.literal('handover_cancelled'), attempt: z.number().int().min(2) }),
  z.object({ ...base, type: z.literal('released'), operatorId: z.string().min(1) }),
  z.object({ ...base, type: z.literal('offer_expired') }),
  z.object({ ...base, type: z.literal('details_added'), facts: z.array(z.string().min(1).max(300)).min(1).max(10) }),
  z.object({
    ...base,
    type: z.literal('callback_requested'),
    phone: z.string().regex(/^\+?\d{7,15}$/),
    when: z.string().min(1).max(200),
  }),
  // operatorId: who ended it from the desk. A hangup naming an operator only applies to that operator's call.
  z.object({ ...base, type: z.literal('hangup'), reason: z.string().max(200).default('unknown'), operatorId: z.string().min(1).optional() }),
]);
export type CallEvent = z.infer<typeof CallEvent>;

/** Event without its envelope, for callers that let the store assign id and time. */
export type CallEventBody = CallEvent extends infer E
  ? E extends CallEvent
    ? Omit<E, 'eventId' | 'at'>
    : never
  : never;
