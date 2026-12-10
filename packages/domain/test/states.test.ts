import { describe, expect, it } from 'vitest';
import { newCall, transition, type Call, type CallEvent, type CallEventBody } from '../src/index.ts';

let n = 0;
const ev = (body: CallEventBody): CallEvent => ({ ...body, eventId: `e${n++}`, at: new Date(0) }) as CallEvent;
const brief = { reason: 'refill', language: 'es', facts: [], openQuestions: [], details: [] };

const run = (call: Call, ...events: CallEventBody[]): Call =>
  events.reduce((c, body) => {
    const result = transition(c, ev(body));
    if (!result.ok) throw new Error(result.reason);
    return result.call;
  }, call);

const PATH: CallEventBody[] = [
  { type: 'dialing' },
  { type: 'ai_joined' },
  { type: 'person_requested', brief },
  { type: 'claimed', operatorId: 'op1' },
  { type: 'bridge_requested', attempt: 1 },
  { type: 'bridge_ready', attempt: 1 },
];
const live = () => run(newCall(), ...PATH);
const recovered = () =>
  run(
    live(),
    { type: 'bridge_lost', attempt: 1 },
    { type: 'bridge_requested', attempt: 2 },
    { type: 'bridge_ready', attempt: 2 },
  );

it('walks the happy path', () => {
  expect(live()).toMatchObject({ state: 'live', operatorId: 'op1', bridgeAttempt: 1 });
});

it('inbound skips dialing', () => {
  expect(run(newCall(), { type: 'ai_joined' }).state).toBe('ai_active');
});

it('only one claim wins', () => {
  const claimed = run(newCall(), ...PATH.slice(0, 4));
  expect(transition(claimed, ev({ type: 'claimed', operatorId: 'op2' })).ok).toBe(false);
});

describe('interpreter recovery', () => {
  it('degrades and returns to live as a new attempt', () => {
    expect(recovered()).toMatchObject({ state: 'live', bridgeAttempt: 2 });
  });

  it('ignores a late death notice from the old interpreter', () => {
    expect(transition(recovered(), ev({ type: 'bridge_lost', attempt: 1 })).ok).toBe(false);
  });
});

describe('operator leaves', () => {
  it('requeues, but only on behalf of that operator', () => {
    expect(transition(live(), ev({ type: 'released', operatorId: 'other' })).ok).toBe(false);
    expect(run(live(), { type: 'released', operatorId: 'op1' })).toMatchObject({ state: 'offered', operatorId: null });
  });

  it('can be claimed and bridged again', () => {
    const call = run(
      live(),
      { type: 'released', operatorId: 'op1' },
      { type: 'claimed', operatorId: 'op2' },
      { type: 'bridge_requested', attempt: 2 },
      { type: 'bridge_ready', attempt: 2 },
    );
    expect(call).toMatchObject({ state: 'live', operatorId: 'op2' });
  });
});

it('ended is final from every point on the path', () => {
  for (let i = 0; i <= PATH.length; i++) {
    const ended = run(newCall(), ...PATH.slice(0, i), { type: 'hangup', reason: 'caller' });
    expect(ended.state).toBe('ended');
    for (const body of PATH) expect(transition(ended, ev(body)).ok).toBe(false);
  }
});

describe('callbacks', () => {
  const offered = () => run(newCall(), { type: 'ai_joined' }, { type: 'person_requested', brief });
  it('a callback request is recorded without changing the call', () => {
    const before = offered();
    expect(run(before, { type: 'callback_requested', phone: '5550100', when: 'tomorrow morning' })).toEqual(before);
  });
  it('is refused once a person has the call', () => {
    const r = transition(live(), ev({ type: 'callback_requested', phone: '5550100', when: 'later' }));
    expect(r.ok).toBe(false);
  });
  it('a nobody-came offer returns the call to the AI', () => {
    expect(run(offered(), { type: 'offer_expired' }).state).toBe('ai_active');
  });
});

describe('details added while waiting', () => {
  const offered = () => run(newCall(), { type: 'ai_joined' }, { type: 'person_requested', brief: { ...brief, facts: ['wants a nurse'] } });
  it('are appended to the brief, without repeats', () => {
    const c = run(offered(), { type: 'details_added', facts: ['takes metformin 500 mg', 'wants a nurse'] });
    expect(c.brief?.facts).toEqual(['wants a nurse', 'takes metformin 500 mg']);
    expect(c.state).toBe('offered');
  });
  it('are refused before a person is asked for, and once the call is live', () => {
    expect(transition(run(newCall(), { type: 'ai_joined' }), ev({ type: 'details_added', facts: ['x'] })).ok).toBe(false);
    expect(transition(live(), ev({ type: 'details_added', facts: ['x'] })).ok).toBe(false);
  });
});

it('an operator can take a call over from the AI before it asks for a person', () => {
  const c = run(newCall(), { type: 'ai_joined' }, { type: 'claimed', operatorId: 'op' });
  expect(c).toMatchObject({ state: 'claimed', operatorId: 'op', brief: null });
  expect(transition(run(newCall(), { type: 'dialing' }), ev({ type: 'claimed', operatorId: 'op' })).ok).toBe(false);
});

describe('hangup from the desk', () => {
  it('an operator cannot end a call another operator holds; the holder and the caller can', () => {
    const held = live();
    expect(transition(held, ev({ type: 'hangup', reason: 'operator', operatorId: 'op2' }))).toEqual({ ok: false, reason: 'you do not hold this call' });
    expect(transition(held, ev({ type: 'hangup', reason: 'operator', operatorId: 'op1' }))).toMatchObject({ ok: true, call: { state: 'ended' } });
    expect(transition(held, ev({ type: 'hangup', reason: 'caller' }))).toMatchObject({ ok: true });
  });
  it('a call nobody holds can be ended by any operator', () => {
    const offered = run(newCall(), ...PATH.slice(0, 3));
    expect(transition(offered, ev({ type: 'hangup', reason: 'operator', operatorId: 'op2' }))).toMatchObject({ ok: true });
  });
});

describe('in person', () => {
  const tablet = (): Call => ({ ...newCall(), direction: 'in_person' });

  it('starts held by the staff member who opened it, then bridges like a call', () => {
    const c = run(tablet(), { type: 'in_person_started', operatorId: 'op1', brief }, { type: 'bridge_requested', attempt: 1 }, { type: 'bridge_ready', attempt: 1 });
    expect(c).toMatchObject({ state: 'live', operatorId: 'op1', bridgeAttempt: 1, brief: { language: 'es' } });
  });

  it('is never started on a phone call, nor twice', () => {
    expect(transition(newCall(), ev({ type: 'in_person_started', operatorId: 'op1', brief })).ok).toBe(false);
    const started = run(tablet(), { type: 'in_person_started', operatorId: 'op1', brief });
    expect(transition(started, ev({ type: 'in_person_started', operatorId: 'op2', brief })).ok).toBe(false);
  });

  it('is never released back to a queue: nobody is waiting on a line', () => {
    const c = run(tablet(), { type: 'in_person_started', operatorId: 'op1', brief }, { type: 'bridge_requested', attempt: 1 }, { type: 'bridge_ready', attempt: 1 });
    expect(transition(c, ev({ type: 'released', operatorId: 'op1' })).ok).toBe(false);
    expect(run(c, { type: 'hangup', reason: 'staff', operatorId: 'op1' }).state).toBe('ended');
  });

  it('recovers a lost interpreter the same way a call does', () => {
    const c = run(tablet(), { type: 'in_person_started', operatorId: 'op1', brief }, { type: 'bridge_requested', attempt: 1 }, { type: 'bridge_ready', attempt: 1 }, { type: 'bridge_lost', attempt: 1 }, { type: 'bridge_requested', attempt: 2 }, { type: 'bridge_ready', attempt: 2 });
    expect(c).toMatchObject({ state: 'live', bridgeAttempt: 2 });
  });
});
