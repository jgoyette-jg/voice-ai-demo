/**
 * The queue's pure rules (S02): which group a call sits in, what the one row action is, which calls
 * a filter shows, how a claim failure reads, and the group layout that never moves a row out from
 * under the pointer or keyboard focus. No React, no clock, no I/O: tested in queueModel.test.ts.
 */
import { isWithOperator, stateWords } from '../../lib/derive.ts';
import { isOlder } from '../../lib/stream.tsx';
import type { CallSummary } from '../../lib/types.ts';

export type GroupKey = 'waiting' | 'mine' | 'ai' | 'others' | 'dialing' | 'ended';

/** Fixed order (S02 layout). */
export const GROUPS: ReadonlyArray<{ key: GroupKey; title: string }> = [
  { key: 'waiting', title: 'Waiting for a person' },
  { key: 'mine', title: 'Mine' },
  { key: 'ai', title: 'With AI' },
  { key: 'others', title: 'With other operators' },
  { key: 'dialing', title: 'Dialing out' },
  { key: 'ended', title: 'Recently ended' },
];

/** A group shows this many rows, then 'Show N more'. */
export const GROUP_COLLAPSE_AT = 6;

export function groupOf(call: CallSummary, me: string): GroupKey {
  if (call.state === 'ended') return 'ended';
  if (call.state === 'offered') return 'waiting';
  if (isWithOperator(call.state)) return call.operatorId === me ? 'mine' : 'others';
  if (call.state === 'dialing' || (call.state === 'queued' && call.direction === 'outbound')) return 'dialing';
  return 'ai';
}

export const FILTERS = ['all', 'waiting', 'mine', 'outbound'] as const;
export type Filter = (typeof FILTERS)[number];
export const FILTER_WORDS: Record<Filter, string> = { all: 'All', waiting: 'Waiting', mine: 'Mine', outbound: 'Outbound' };

export const parseFilter = (v: string | undefined): Filter => (FILTERS as readonly string[]).includes(v ?? '') ? (v as Filter) : 'all';

export function matchesFilter(call: CallSummary, filter: Filter, me: string): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'waiting':
      return call.state === 'offered';
    case 'mine':
      return call.operatorId === me && (isWithOperator(call.state) || call.state === 'ended');
    case 'outbound':
      return call.direction === 'outbound';
  }
}

/** Counts for the filter chips: open calls only (recently ended rows are not counted). */
export function filterCounts(open: CallSummary[], me: string): Record<Filter, number> {
  const c: Record<Filter, number> = { all: open.length, waiting: 0, mine: 0, outbound: 0 };
  for (const call of open) {
    if (call.state === 'offered') c.waiting += 1;
    if (call.operatorId === me && isWithOperator(call.state)) c.mine += 1;
    if (call.direction === 'outbound') c.outbound += 1;
  }
  return c;
}

export type RowAction =
  | { kind: 'claim' }
  | { kind: 'takeover'; outbound: boolean; identityUnconfirmed: boolean }
  /** Mine: `joinedHere` means this tab is already in the room, so it only navigates. */
  | { kind: 'rejoin'; joinedHere: boolean }
  | { kind: 'none' };

/** One action per row: Claim (offered), Take over (ai_active), Rejoin (mine, with an operator), or nothing. */
export function actionFor(call: CallSummary, me: string, joinedCallId: string | null): RowAction {
  if (call.state === 'offered') return { kind: 'claim' };
  if (call.state === 'ai_active') return { kind: 'takeover', outbound: call.direction === 'outbound', identityUnconfirmed: call.direction === 'outbound' && call.identityConfirmed !== true };
  if (isWithOperator(call.state) && call.operatorId === me) return { kind: 'rejoin', joinedHere: joinedCallId === call.id };
  return { kind: 'none' };
}

/** Why a row offers nothing, for the preview (never a silent missing button). */
export function noActionWords(call: CallSummary, me: string): string | null {
  if (call.state === 'ended') return 'This call has ended.';
  if (isWithOperator(call.state) && call.operatorId && call.operatorId !== me) return `${call.operatorId} has this call. Only they can act on it.`;
  if (call.state === 'dialing' || call.state === 'queued') return call.direction === 'outbound' ? 'Dialing out. You can take over once someone answers and the AI is talking.' : 'The AI has not answered yet.';
  return null;
}

export interface ClaimFailure {
  text: string;
  /** 400: the name was refused; offer 'Choose your name' (sign-in). */
  signIn?: boolean;
  /** 409: the call as the API sees it now. */
  call?: CallSummary;
}

/** A failed claim in plain words (S02 states: 409, 404, 400, no answer). */
export function claimFailure(r: { status: number; error: string; body: unknown }, me: string): ClaimFailure {
  if (r.status === 409) {
    const b = r.body as { status?: string; call?: CallSummary } | null;
    const call = b?.call;
    if (!call) return { text: r.error || 'Someone else acted on this call first.' };
    if (call.state === 'ended') return { text: 'This call has already ended.', call };
    if (call.operatorId && call.operatorId !== me) return { text: `${call.operatorId} has this call.`, call };
    return { text: `This call is now ${stateWords(call.state).toLowerCase()}, so it cannot be claimed.`, call };
  }
  if (r.status === 404) return { text: 'This call has already ended.' };
  if (r.status === 400) return { text: 'Choose your name again.', signIn: true };
  if (r.status === 0) return { text: 'The desk could not reach the API. Nothing changed. Try again.' };
  return { text: r.error || `The claim failed (HTTP ${r.status}).` };
}

/** The newer of the stream's copy and a copy a claim response returned (by version, else updatedAt). */
export function newer(stream: CallSummary | undefined, other: CallSummary | undefined): CallSummary | undefined {
  if (!stream) return other;
  if (!other) return stream;
  return isOlder(stream, other) ? other : stream;
}

export interface LayoutGroup {
  key: GroupKey;
  title: string;
  ids: string[];
}

/**
 * Rows per group, in fixed group order. Open calls keep their stream order (oldest first); recently
 * ended ones come newest first. A row that is hovered or focused (`pinned`) stays in the group it was
 * last shown in (`previous`), so it never moves out from under the pointer: rows reorder only on a
 * group change, and only when nobody is on them.
 */
export function layoutGroups(args: {
  open: CallSummary[];
  ended: CallSummary[];
  me: string;
  filter: Filter;
  previous?: ReadonlyMap<string, GroupKey>;
  pinned?: ReadonlySet<string>;
}): LayoutGroup[] {
  const { open, ended, me, filter, previous, pinned } = args;
  const byGroup = new Map<GroupKey, string[]>(GROUPS.map((g) => [g.key, []]));
  const seen = new Set<string>();
  for (const call of [...open, ...ended]) {
    if (seen.has(call.id)) continue;
    seen.add(call.id);
    if (!matchesFilter(call, filter, me)) continue;
    const held = pinned?.has(call.id) ? previous?.get(call.id) : undefined;
    byGroup.get(held ?? groupOf(call, me))!.push(call.id);
  }
  return GROUPS.map((g) => ({ key: g.key, title: g.title, ids: byGroup.get(g.key)! }));
}
