/**
 * History-only wording and derivations: event types in words, the attempts strip, filter parsing.
 * Pure (no React, no I/O). State and end-reason words still come from lib/derive.ts.
 */
import { endReasonHistoryWords, endReasonWords } from '../../lib/derive.ts';
import type { CallEventRow, CallSummary, Direction } from '../../lib/types.ts';

const attemptOf = (f: Record<string, unknown>) => (typeof f.attempt === 'number' ? f.attempt : null);
const op = (f: Record<string, unknown>) => (typeof f.operatorId === 'string' && f.operatorId ? f.operatorId : null);

/** 'Interpreter #2 ready'. The raw event id is never part of this. */
export function eventWords(e: Pick<CallEventRow, 'type' | 'fields'>): string {
  const f = e.fields ?? {};
  const n = attemptOf(f);
  const who = op(f);
  switch (e.type) {
    case 'dialing':
      return 'Dialing started';
    case 'ai_joined':
      return 'AI joined the call';
    case 'person_requested':
      return 'AI asked for a person';
    case 'details_added':
      return 'AI added details to the brief';
    case 'claimed':
      return who ? `Claimed by ${who}` : 'Claimed';
    case 'released':
      return who ? `Returned to queue by ${who}` : 'Returned to queue';
    case 'offer_expired':
      return 'Nobody took the call in time: back to the AI';
    case 'bridge_requested':
      return n ? `Interpreter #${n} requested` : 'Interpreter requested';
    case 'bridge_ready':
      return n ? `Interpreter #${n} ready` : 'Interpreter ready';
    case 'bridge_lost':
      return n ? `Interpreter #${n} lost` : 'Interpreter lost';
    case 'handover_requested':
      return n ? `Handover to interpreter #${n} started` : 'Handover started';
    case 'handover_completed':
      return n ? `Handover to interpreter #${n} completed` : 'Handover completed';
    case 'handover_cancelled':
      return n ? `Handover to interpreter #${n} cancelled` : 'Handover cancelled';
    case 'callback_requested':
      return 'Callback requested';
    case 'hangup':
      return `Call ended: ${endReasonWords(typeof f.reason === 'string' ? f.reason : null).toLowerCase()}`;
    default:
      return e.type.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  }
}

/** 'Refused: bridge_ready is not allowed while live'. Refused events are normal, not errors. */
export const refusedWords = (reason: string | null) => (reason ? `Refused: ${reason}` : 'Refused (no reason recorded)');

export const REFUSED_LEGEND = 'Refused events are normal. They show what the system declined to do.';
export const NOT_STORED_TITLE = 'What this record keeps.';
export const NOT_STORED_BODY =
  'What was said, on the Transcript tab: the conversation with the AI intake, then each interpreted line and its translation. It is deleted when the org’s retention period has passed, and every read is logged. Tool argument values are never kept. The data is synthetic.';
export const NO_TRANSCRIPT = 'No transcript is kept for this call.';
export const ARG_VALUES_NOTE = 'Argument values are never stored.';
export const NO_TOOLS = 'The AI used no tools on this call.';
export const NO_STAGES = 'No latency data: English passthrough and speech-to-speech calls record none.';
export const ROOM_NOTE = 'Room name is random and not identifying.';
export const CALLBACK_CHECK_NOTE = 'Check the number with the caller when you call.';

export const directionWords = (d: Direction) => (d === 'outbound' ? 'Outbound' : 'Inbound');

/**
 * How the call ended, as far as the record proves it. A desk hangup names the operator in its
 * event only on calls recorded since that field was added; otherwise who is not recorded.
 */
export function endedWords(call: Pick<CallSummary, 'state' | 'endReason'>, events: CallEventRow[] | null): string {
  if (call.state !== 'ended') return 'Still open';
  if (call.endReason === 'operator' && events) {
    const hangup = events.find((e) => e.type === 'hangup' && e.accepted);
    const who = hangup ? op(hangup.fields) : null;
    if (who) return `Ended from the desk (the hangup event names ${who})`;
  }
  return endReasonHistoryWords(call.endReason);
}

export type AttemptToken = { kind: 'attempt'; n: number } | { kind: 'lost' } | { kind: 'handover' };

/** '#1 → lost → #2 → handover → #3' from accepted events. A standby that never took over is left out. */
export function attemptsStrip(events: CallEventRow[]): AttemptToken[] {
  const out: AttemptToken[] = [];
  const standby = new Set<number>();
  let active: number | null = null;
  for (const e of events) {
    if (!e.accepted) continue;
    const n = attemptOf(e.fields);
    if (e.type === 'handover_requested' && n) standby.add(n);
    else if (e.type === 'handover_cancelled' && n) standby.delete(n);
    else if (e.type === 'bridge_ready' && n && !standby.has(n) && n !== active) {
      out.push({ kind: 'attempt', n });
      active = n;
    } else if (e.type === 'bridge_lost') {
      out.push({ kind: 'lost' });
      active = null;
    } else if (e.type === 'handover_completed' && n) {
      standby.delete(n);
      out.push({ kind: 'handover' }, { kind: 'attempt', n });
      active = n;
    }
  }
  return out;
}

export interface EventFlags {
  refused: number;
  lost: number;
  handovers: number;
}

export function eventFlags(events: CallEventRow[]): EventFlags {
  let refused = 0;
  let lost = 0;
  let handovers = 0;
  for (const e of events) {
    if (!e.accepted) refused++;
    else if (e.type === 'bridge_lost') lost++;
    else if (e.type === 'handover_completed') handovers++;
  }
  return { refused, lost, handovers };
}

/** The accepted callback request on a call (its seq is the callbacks list's seq), and any refused ones. */
export function callbackFromEvents(events: CallEventRow[]) {
  const all = events.filter((e) => e.type === 'callback_requested');
  const accepted = all.filter((e) => e.accepted);
  return { accepted, refused: all.filter((e) => !e.accepted) };
}

// ---- Filters (hash-synced) ----

export const END_REASONS = ['caller', 'operator', 'agent_ended', 'voicemail_left', 'dial_timeout', 'room_gone', 'no_answer', 'busy', 'failed', 'unavailable', 'ivr', 'refused', 'uncertain', 'human', 'unknown'] as const;

/** The API's own pattern for packVersion: '7', 'clinic@7' or 'clinic:7'. */
export const PACK_VERSION_PATTERN = /^(?:[a-z][a-z0-9-]{1,40}[@:])?\d{1,6}$/;
export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface HistoryFilters {
  from: string;
  to: string;
  direction: '' | Direction;
  endReason: string;
  operator: string;
  pack: string;
}

export const FILTER_KEYS = ['from', 'to', 'direction', 'endReason', 'operator', 'pack'] as const;

export function filtersFromQuery(q: Record<string, string>): HistoryFilters {
  const d = q.direction;
  return {
    from: q.from ?? '',
    to: q.to ?? '',
    direction: d === 'inbound' || d === 'outbound' ? d : '',
    endReason: q.endReason ?? '',
    operator: q.operator ?? '',
    pack: q.pack ?? '',
  };
}

export const hasFilters = (f: HistoryFilters) => FILTER_KEYS.some((k) => f[k] !== '');

/** Local midnight of a 'YYYY-MM-DD' day, plus `addDays`, as ISO (the API compares on its own clock). */
export function dayStartIso(day: string, addDays = 0): string | null {
  if (!DAY_PATTERN.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const t = new Date(y, m - 1, d + addDays);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

export interface FilterProblems {
  range?: string;
  operator?: string;
  pack?: string;
}

export function filterProblems(f: HistoryFilters, operatorPattern: RegExp): FilterProblems {
  const p: FilterProblems = {};
  if (f.from && f.to && f.from > f.to) p.range = 'The start day is after the end day.';
  if (f.operator && !operatorPattern.test(f.operator)) p.operator = 'Letters, digits, dot, dash, underscore only.';
  if (f.pack && !PACK_VERSION_PATTERN.test(f.pack)) p.pack = 'A version number like 7, or clinic@7.';
  return p;
}
