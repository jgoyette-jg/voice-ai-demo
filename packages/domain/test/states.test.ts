import { describe, expect, it } from 'vitest';
import { newCall, transition, type Call, type CallEvent, type CallEventBody } from '../src/index.ts';

let n = 0;
const ev = (body: CallEventBody): CallEvent => ({ ...body, eventId: `e${n++}`, at: new Date(0) }) as CallEvent;
const brief = { reason: 'refill', language: 'es', facts: [], openQuestions: [] };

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
