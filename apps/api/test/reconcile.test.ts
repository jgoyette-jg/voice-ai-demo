import { describe, expect, it } from 'vitest';
import { type CallView, LIMITS, plan, type RoomSeen, UNANSWERED, unanswered } from '../src/reconcile.ts';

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
const types = (actions: ReturnType<typeof plan>) => actions.map((a) => (a.kind === 'apply' ? a.body.type : a.kind === 'dispatch' ? `dispatch#${a.attempt}` : a.kind));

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

describe('unanswered calls', () => {
  const room = (patch: Partial<RoomSeen> = {}): RoomSeen => ({ name: 'call-x', createdAt: T - 10_000, hasCaller: true, hasAgent: false, ...patch });
  const none = new Map<string, { count: number; at: number }>();

  it('a caller alone in an unknown call room gets the intake again', () => {
    expect(unanswered([room()], new Set(), none, T)).toEqual(['call-x']);
  });
  it('leaves rooms that are known, answered, empty, too new, or not calls', () => {
    expect(unanswered([room()], new Set(['call-x']), none, T)).toEqual([]);
    expect(unanswered([room({ hasAgent: true })], new Set(), none, T)).toEqual([]);
    expect(unanswered([room({ hasCaller: false })], new Set(), none, T)).toEqual([]);
    expect(unanswered([room({ createdAt: T - 1000 })], new Set(), none, T)).toEqual([]);
    expect(unanswered([room({ name: 'rec-x' })], new Set(), none, T)).toEqual([]);
  });
  it('retries with a gap, then gives up', () => {
    expect(unanswered([room()], new Set(), new Map([['call-x', { count: 1, at: T - 5000 }]]), T)).toEqual([]);
    expect(unanswered([room()], new Set(), new Map([['call-x', { count: 1, at: T - UNANSWERED.retryMs - 1 }]]), T)).toEqual(['call-x']);
    expect(unanswered([room()], new Set(), new Map([['call-x', { count: UNANSWERED.maxTries, at: 0 }]]), T)).toEqual([]);
  });
});

describe('a caller with nobody', () => {
  const waiting = call({ state: 'offered', operatorId: null, bridgeAttempt: 1, updatedAt: T - 20_000 });
  it('a call back in the queue with no intake gets one', () => {
    expect(types(plan(waiting, { ...alive, watchingSince: T - 10_000 }, T))).toEqual(['dispatch_intake']);
  });
  it('not while the intake is beating, nor right after asking for one', () => {
    expect(plan(waiting, { ...alive, intakeBeatAt: T - 1000 }, T)).toEqual([]);
    expect(plan(waiting, { ...alive, watchingSince: T - 10_000, intakeRequestedAt: T - 5000 }, T)).toEqual([]);
  });
  it('not the moment a call changes state, and not before this process has watched long enough', () => {
    expect(plan({ ...waiting, updatedAt: T - 1000 }, { ...alive, watchingSince: T - 10_000 }, T)).toEqual([]);
    expect(plan(waiting, { ...alive, watchingSince: T - 1000 }, T)).toEqual([]);
  });
});

describe('an outbound call being dialed', () => {
  const ringing = (ageMs: number) => call({ state: 'dialing', operatorId: null, bridgeAttempt: 0, createdAt: T - ageMs, updatedAt: T - ageMs });
  it('has no caller while it rings, and that is not a hangup', () => {
    expect(plan(ringing(40_000), { roomExists: true, callerPresent: false }, T)).toEqual([]);
  });
  it('is given up once it has rung past any ring timeout: the intake died mid-dial', () => {
    expect(types(plan(ringing(LIMITS.dialMs + 1), { roomExists: true, callerPresent: false }, T))).toEqual(['hangup']);
  });
  it('once answered, gets longer: a voicemail greeting can run long', () => {
    expect(plan(ringing(LIMITS.dialMs + 1), { roomExists: true, callerPresent: true }, T)).toEqual([]);
    expect(types(plan(ringing(LIMITS.dialAnsweredMs + 1), { roomExists: true, callerPresent: true }, T))).toEqual(['hangup']);
  });
});

describe('who may publish in a call room', () => {
  const beating = { ...alive, interpreterBeatAt: T - 1000 };
  it('the phone leg, our agents and the operator are left alone', () => {
    const publishers = [
      { identity: 'sip_+1555', kind: 'sip' as const },
      { identity: 'agent-AJ_1', kind: 'agent' as const },
      { identity: 'operator', kind: 'other' as const },
    ];
    expect(plan(call(), { ...beating, publishers }, T)).toEqual([]);
  });
  it('anyone else publishing is removed, in any state, alongside the call\'s own actions', () => {
    const publishers = [{ identity: 'intruder', kind: 'other' as const }];
    expect(plan(call(), { ...beating, publishers }, T)).toEqual([{ kind: 'remove_publisher', identity: 'intruder' }]);
    expect(types(plan(call(), { ...alive, interpreterBeatAt: T - LIMITS.beatMs - 1, publishers }, T))).toEqual(['remove_publisher', 'bridge_lost']);
    expect(types(plan(call({ state: 'ai_active', operatorId: null }), { ...alive, intakeBeatAt: T - 500, publishers }, T))).toEqual(['remove_publisher']);
  });
  it('a failed observation removes nobody', () => {
    expect(plan(call(), { publishers: [{ identity: 'intruder', kind: 'other' }] }, T)).toEqual([]);
  });
});

describe('in person: one tablet, no phone leg', () => {
  const tablet = (patch: Partial<CallView> = {}) => call({ inPerson: true, ...patch });
  const noLine = { roomExists: true, callerPresent: false, interpreterBeatAt: T - 1000 };

  it('no phone caller is not a hangup', () => {
    expect(plan(tablet(), { ...noLine, operatorPresent: true }, T)).toEqual([]);
  });

  it('a tablet gone for less than the grace is waited for', () => {
    // Live for an hour: the grace counts from the tablet leaving, not from the last state change.
    const hour = tablet({ createdAt: T - 3_600_000, updatedAt: T - 3_600_000 });
    expect(plan(hour, { ...noLine, operatorPresent: false, tabletGoneSince: T - 1000 }, T)).toEqual([]);
    expect(plan(hour, { ...noLine, operatorPresent: false }, T)).toEqual([]);
  });

  it('a tablet gone past the grace ends the session instead of releasing it to a queue', () => {
    const actions = plan(tablet(), { ...noLine, operatorPresent: false, tabletGoneSince: T - LIMITS.operatorGraceMs - 1 }, T);
    expect(actions).toEqual([{ kind: 'apply', body: { type: 'hangup', reason: 'tablet_left' }, eventId: 'hangup' }]);
  });
});
