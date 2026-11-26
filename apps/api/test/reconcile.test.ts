import { expect, it } from 'vitest';
import { type CallView, LIMITS, plan } from '../src/reconcile.ts';

const T = 1_000_000;
const call = (patch: Partial<CallView> = {}): CallView => ({
  id: 'c1',
  state: 'live',
  bridgeAttempt: 1,
  operatorId: 'op',
  createdAt: T - 60_000,
  updatedAt: T - 30_000,
  ...patch,
});
const alive = { roomExists: true, callerPresent: true, operatorPresent: true };
const types = (actions: ReturnType<typeof plan>) => actions.map((a) => (a.kind === 'apply' ? a.body.type : `dispatch#${a.attempt}`));

it('a healthy live call is left alone', () => {
  expect(plan(call(), { ...alive, interpreterBeatAt: T - 1000 }, T)).toEqual([]);
});

it('a failed observation changes nothing', () => {
  expect(plan(call(), {}, T)).toEqual([]);
});

it('a live interpreter that stops beating is lost', () => {
  expect(types(plan(call(), { ...alive, interpreterBeatAt: T - LIMITS.beatMs - 1 }, T))).toEqual(['bridge_lost']);
});

it('a lost interpreter is replaced with the next attempt', () => {
  const lost = call({ state: 'degraded', bridgeAttempt: 1 });
  expect(types(plan(lost, { ...alive, interpreterBeatAt: T - 8000 }, T))).toEqual(['bridge_requested', 'dispatch#2']);
});

it('a replacement that was just asked for is given time to join', () => {
  const waiting = call({ state: 'degraded', bridgeAttempt: 2 });
  expect(plan(waiting, { ...alive, requestedAt: T - 5000 }, T)).toEqual([]);
});

it('a replacement that never joins is replaced in turn', () => {
  const waiting = call({ state: 'degraded', bridgeAttempt: 2 });
  expect(types(plan(waiting, { ...alive, requestedAt: T - LIMITS.joinMs - 1 }, T))).toEqual(['bridge_requested', 'dispatch#3']);
});

it('after an API restart a degraded call with no news gets a new interpreter', () => {
  expect(types(plan(call({ state: 'degraded', bridgeAttempt: 2 }), alive, T))).toEqual(['bridge_requested', 'dispatch#3']);
});

it('right after an API restart, missing heartbeats are not yet evidence', () => {
  expect(plan(call(), { ...alive, watchingSince: T - 1000 }, T)).toEqual([]);
  expect(types(plan(call(), { ...alive, watchingSince: T - LIMITS.beatMs - 1 }, T))).toEqual(['bridge_lost']);
});

it('stops replacing after the attempt limit', () => {
  expect(plan(call({ state: 'degraded', bridgeAttempt: LIMITS.maxAttempts }), alive, T)).toEqual([]);
});

it('an interpreter that never reports while bridging is lost', () => {
  const bridging = call({ state: 'bridging' });
  expect(plan(bridging, { ...alive, requestedAt: T - 5000 }, T)).toEqual([]);
  expect(types(plan(bridging, { ...alive, requestedAt: T - LIMITS.joinMs - 1 }, T))).toEqual(['bridge_lost']);
});

it('a claim that never asked for an interpreter is repaired', () => {
  expect(types(plan(call({ state: 'claimed', bridgeAttempt: 0, updatedAt: T - 4000 }), alive, T))).toEqual(['bridge_requested', 'dispatch#1']);
});

it('event ids are deterministic per attempt, so two reconcilers cannot both act', () => {
  const a = plan(call({ state: 'degraded', bridgeAttempt: 1 }), alive, T);
  const b = plan(call({ state: 'degraded', bridgeAttempt: 1 }), alive, T + 500);
  expect(a).toEqual(b);
});

it('the caller leaving ends the call; the room vanishing ends it too', () => {
  expect(types(plan(call(), { ...alive, callerPresent: false }, T))).toEqual(['hangup']);
  expect(types(plan(call({ state: 'offered' }), { roomExists: false }, T))).toEqual(['hangup']);
});

it('a brand-new call is not ended before its room has had time to appear', () => {
  expect(plan(call({ state: 'queued', createdAt: T - 2000 }), { roomExists: false }, T)).toEqual([]);
});

it('an operator gone past the grace period releases the call back to the queue', () => {
  const gone = { ...alive, operatorPresent: false, interpreterBeatAt: T - 500 };
  expect(plan(call({ updatedAt: T - 5000 }), gone, T)).toEqual([]);
  expect(types(plan(call({ updatedAt: T - LIMITS.operatorGraceMs - 1 }), gone, T))).toEqual(['released']);
});
