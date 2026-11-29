/** Desk-only wording built from derive.ts words (S02, S03). */
import { OUTBOUND_REASON_WORDS } from '../../lib/derive.ts';
import type { CallSummary } from '../../lib/types.ts';

/** 'Marisol Ortega: Appointment reminder, attempt 1 of 3' for an outbound call, or null. */
export function outboundLine(call: CallSummary): string | null {
  const o = call.outbound;
  if (!o) return null;
  const reason = OUTBOUND_REASON_WORDS[o.reason] ?? o.reason.replace(/_/g, ' ');
  return `${o.label}: ${reason}, attempt ${o.attempt} of ${o.maxAttempts}`;
}

export const EMPTY_QUEUE = 'No open calls. New calls appear here the moment the AI asks for a person.';
