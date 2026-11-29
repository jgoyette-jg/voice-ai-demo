import { describe, expect, it } from 'vitest';
import type { CallSummary } from '../../lib/types.ts';
import { actionFor, claimFailure, filterCounts, groupOf, layoutGroups, newer } from './queueModel.ts';

const base: CallSummary = {
  id: 'a',
  direction: 'inbound',
  state: 'offered',
  brief: null,
  operatorId: null,
  bridgeAttempt: 0,
  pendingAttempt: null,
  endReason: null,
  createdAt: '2026-11-28T10:00:00.000Z',
  updatedAt: '2026-11-28T10:00:00.000Z',
  pack: null,
  version: 1,
};
const call = (p: Partial<CallSummary>): CallSummary => ({ ...base, ...p });

describe('groupOf', () => {
  it('puts each state in its fixed group', () => {
    expect(groupOf(call({ state: 'offered' }), 'me')).toBe('waiting');
    expect(groupOf(call({ state: 'live', operatorId: 'me' }), 'me')).toBe('mine');
    expect(groupOf(call({ state: 'degraded', operatorId: 'maria.p' }), 'me')).toBe('others');
    expect(groupOf(call({ state: 'ai_active' }), 'me')).toBe('ai');
    expect(groupOf(call({ state: 'queued' }), 'me')).toBe('ai');
    expect(groupOf(call({ state: 'dialing', direction: 'outbound' }), 'me')).toBe('dialing');
    expect(groupOf(call({ state: 'queued', direction: 'outbound' }), 'me')).toBe('dialing');
    expect(groupOf(call({ state: 'ended' }), 'me')).toBe('ended');
  });
});

describe('actionFor', () => {
  it('offers one action per row', () => {
    expect(actionFor(call({ state: 'offered' }), 'me', null).kind).toBe('claim');
    expect(actionFor(call({ state: 'ai_active', direction: 'outbound' }), 'me', null)).toEqual({ kind: 'takeover', outbound: true, identityUnconfirmed: true });
    expect(actionFor(call({ state: 'bridging', operatorId: 'me' }), 'me', 'a')).toEqual({ kind: 'rejoin', joinedHere: true });
    expect(actionFor(call({ state: 'bridging', operatorId: 'me' }), 'me', null)).toEqual({ kind: 'rejoin', joinedHere: false });
    expect(actionFor(call({ state: 'degraded', operatorId: 'maria.p' }), 'me', null).kind).toBe('none');
    expect(actionFor(call({ state: 'dialing' }), 'me', null).kind).toBe('none');
  });
});

describe('claimFailure', () => {
  it('names the holder on a 409 and keeps the call', () => {
    const now = call({ state: 'claimed', operatorId: 'maria.p', version: 2 });
    const f = claimFailure({ status: 409, error: 'conflict', body: { status: 'conflict', call: now, reason: 'x' } }, 'me');
    expect(f.text).toBe('maria.p has this call.');
    expect(f.call).toBe(now);
  });
  it('words 404, 400 and no answer', () => {
    expect(claimFailure({ status: 404, error: 'no such call', body: null }, 'me').text).toBe('This call has already ended.');
    expect(claimFailure({ status: 400, error: 'invalid', body: null }, 'me')).toEqual({ text: 'Choose your name again.', signIn: true });
    expect(claimFailure({ status: 0, error: '', body: null }, 'me').text).toMatch(/could not reach/);
  });
});

describe('newer', () => {
  it('prefers the higher version', () => {
    const a = call({ version: 3 });
    const b = call({ version: 4, operatorId: 'maria.p' });
    expect(newer(a, b)).toBe(b);
    expect(newer(b, a)).toBe(b);
    expect(newer(undefined, a)).toBe(a);
  });
});

describe('layoutGroups', () => {
  const open = [call({ id: '1' }), call({ id: '2', state: 'live', operatorId: 'me' }), call({ id: '3', direction: 'outbound', state: 'ai_active' })];
  it('lays rows out in fixed group order and applies the filter', () => {
    const all = layoutGroups({ open, ended: [call({ id: '9', state: 'ended' })], me: 'me', filter: 'all' });
    expect(all.map((g) => [g.key, g.ids])).toEqual([
      ['waiting', ['1']],
      ['mine', ['2']],
      ['ai', ['3']],
      ['others', []],
      ['dialing', []],
      ['ended', ['9']],
    ]);
    const outbound = layoutGroups({ open, ended: [], me: 'me', filter: 'outbound' });
    expect(outbound.flatMap((g) => g.ids)).toEqual(['3']);
  });
  it('keeps a hovered or focused row in the group it was shown in', () => {
    const moved = [call({ id: '1', state: 'claimed', operatorId: 'maria.p' })];
    const previous = new Map([['1', 'waiting' as const]]);
    expect(layoutGroups({ open: moved, ended: [], me: 'me', filter: 'all', previous, pinned: new Set(['1']) }).find((g) => g.key === 'waiting')!.ids).toEqual(['1']);
    expect(layoutGroups({ open: moved, ended: [], me: 'me', filter: 'all', previous }).find((g) => g.key === 'others')!.ids).toEqual(['1']);
  });
  it('counts open calls for the filter chips', () => {
    expect(filterCounts(open, 'me')).toEqual({ all: 3, waiting: 1, mine: 1, outbound: 1 });
  });
});
