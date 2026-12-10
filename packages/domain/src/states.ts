import type { Brief, CallEvent } from './events.ts';

export const CALL_STATES = [
  'queued',
  'dialing',
  'ai_active',
  'offered',
  'claimed',
  'bridging',
  'live',
  'degraded',
  'ended',
] as const;
export type CallState = (typeof CALL_STATES)[number];

/** Inbound and outbound calls have a phone leg; an in-person session is one tablet between two people in a room. */
export type CallDirection = 'inbound' | 'outbound' | 'in_person';

export interface Call {
  state: CallState;
  /** Absent in older tests and callers: a phone call. */
  direction?: CallDirection;
  operatorId: string | null;
  brief: Brief | null;
  /** Interpreter generation. Events from an older, dead interpreter are ignored. */
  bridgeAttempt: number;
  /** A replacement standing by during a planned handover; it becomes `bridgeAttempt` when it completes. */
  pendingAttempt: number | null;
  /** The highest attempt ever issued. Every new interpreter gets the next one, so none is ever reused. */
  lastAttempt: number;
  endReason: string | null;
}

export const newCall = (): Call => ({
  state: 'queued',
  operatorId: null,
  brief: null,
  bridgeAttempt: 0,
  pendingAttempt: null,
  lastAttempt: 0,
  endReason: null,
});

export type Outcome = { ok: true; call: Call } | { ok: false; reason: string };

const WITH_OPERATOR: readonly CallState[] = ['claimed', 'bridging', 'live', 'degraded'];

/** The refusal for an operator ending a call another operator holds. */
export const HELD_BY_ANOTHER = 'you do not hold this call';

/** The only place call transitions are defined. Pure: no clock, no I/O. */
export function transition(call: Call, event: CallEvent): Outcome {
  const to = (patch: Partial<Call>): Outcome => ({ ok: true, call: { ...call, ...patch } });
  const no = (): Outcome => ({ ok: false, reason: `${event.type} is not allowed while ${call.state}` });

  // Absorbing: a late claim or a dying interpreter cannot revive a finished call.
  if (call.state === 'ended') return no();

  switch (event.type) {
    case 'hangup':
      // From the desk: an operator may end a call nobody holds, or their own, never another operator's.
      if (event.operatorId && WITH_OPERATOR.includes(call.state) && call.operatorId !== null && call.operatorId !== event.operatorId) {
        return { ok: false, reason: HELD_BY_ANOTHER };
      }
      return to({ state: 'ended', endReason: event.reason });

    case 'dialing':
      return call.state === 'queued' ? to({ state: 'dialing' }) : no();

    case 'in_person_started':
      // A tablet session has no intake and no queue: the staff member who opens it holds it from the start.
      return call.direction === 'in_person' && call.state === 'queued' ? to({ state: 'claimed', operatorId: event.operatorId, brief: event.brief }) : no();

    case 'ai_joined': // inbound calls skip `dialing`
      return call.state === 'queued' || call.state === 'dialing' ? to({ state: 'ai_active' }) : no();

    case 'person_requested':
      return call.state === 'ai_active' ? to({ state: 'offered', brief: event.brief }) : no();

    case 'claimed': // from the queue, or taken over from the AI before it asked for a person
      return call.state === 'offered' || call.state === 'ai_active' ? to({ state: 'claimed', operatorId: event.operatorId }) : no();

    case 'details_added': {
      // The caller kept talking after a person was asked for: the operator sees it before answering.
      if (!call.brief || !['offered', 'claimed', 'bridging'].includes(call.state)) return no();
      const facts = [...call.brief.facts, ...event.facts.filter((f) => !call.brief!.facts.includes(f))];
      if (facts.length > 20) return { ok: false, reason: 'the brief already holds 20 facts' };
      return to({ brief: { ...call.brief, facts } });
    }

    case 'callback_requested': // recorded for staff; the call itself is unchanged
      return call.state === 'ai_active' || call.state === 'offered' ? to({}) : no();

    case 'offer_expired': // nobody came; the AI resumes and offers a callback
      return call.state === 'offered' ? to({ state: 'ai_active' }) : no();

    case 'bridge_requested':
      if (event.attempt !== call.lastAttempt + 1) return no();
      if (call.state === 'claimed') return to({ state: 'bridging', bridgeAttempt: event.attempt, lastAttempt: event.attempt });
      if (call.state === 'degraded') return to({ bridgeAttempt: event.attempt, lastAttempt: event.attempt });
      return no();

    case 'bridge_ready':
      return (call.state === 'bridging' || call.state === 'degraded') && event.attempt === call.bridgeAttempt
        ? to({ state: 'live' })
        : no();

    case 'bridge_lost':
      if (!((call.state === 'bridging' || call.state === 'live') && event.attempt === call.bridgeAttempt)) return no();
      // A standby is already in the room: promote it rather than starting over. It reports ready.
      return call.pendingAttempt !== null ? to({ state: 'degraded', bridgeAttempt: call.pendingAttempt, pendingAttempt: null }) : to({ state: 'degraded' });

    case 'handover_requested':
      return call.state === 'live' && call.pendingAttempt === null && event.attempt === call.lastAttempt + 1
        ? to({ pendingAttempt: event.attempt, lastAttempt: event.attempt })
        : no();

    case 'handover_completed':
      return call.state === 'live' && call.pendingAttempt === event.attempt ? to({ bridgeAttempt: event.attempt, pendingAttempt: null }) : no();

    case 'handover_cancelled': // the standby never reported; try again later with a new attempt
      return call.pendingAttempt === event.attempt ? to({ pendingAttempt: null }) : no();

    case 'released': // tab closed or operator let go: back to the queue
      // Nobody is waiting on a line in an in-person session: the tablet leaving ends it, never requeues it.
      if (call.direction === 'in_person') return no();
      return WITH_OPERATOR.includes(call.state) && event.operatorId === call.operatorId
        ? to({ state: 'offered', operatorId: null, pendingAttempt: null })
        : no();

    default: {
      const unreachable: never = event;
      throw new Error(`unhandled event ${JSON.stringify(unreachable)}`);
    }
  }
}
