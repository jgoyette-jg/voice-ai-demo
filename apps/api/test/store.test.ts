import { afterAll, beforeAll, expect, it } from 'vitest';
import { testStore } from './db.ts';
import type { CallEventBody } from '@desk/domain';
import type { Store } from '../src/store.ts';

let store: Store;
let drop: () => Promise<void>;
beforeAll(async () => ({ store, drop } = await testStore()));
afterAll(async () => drop());

const brief = { reason: 'refill', language: 'es', facts: [], openQuestions: [], details: [] };
async function offered() {
  const call = await store.create('inbound');
  await store.apply(call.id, { type: 'ai_joined' });
  await store.apply(call.id, { type: 'person_requested', brief });
  return call.id;
}

it('migrating twice is safe', () => store.migrate());

it('50 concurrent claims have exactly one winner', async () => {
  const id = await offered();
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) => store.apply(id, { type: 'claimed', operatorId: `op${i}` })),
  );
  const winners = results.filter((r) => r.status === 'applied');
  expect(winners).toHaveLength(1);
  expect((await store.get(id)).operatorId).toBe(winners[0]!.call.operatorId);
  const { rows } = await store.pool.query(
    `SELECT accepted, count(*)::int n FROM call_events WHERE call_id = $1 AND type = 'claimed' GROUP BY 1 ORDER BY 1`,
    [id],
  );
  expect(rows).toEqual([{ accepted: false, n: 49 }, { accepted: true, n: 1 }]);
});

it('hangup beats a simultaneous claim, whichever lands first', async () => {
  for (let i = 0; i < 20; i++) {
    const id = await offered();
    await Promise.all([
      store.apply(id, { type: 'claimed', operatorId: 'op' }),
      store.apply(id, { type: 'hangup', reason: 'caller' }),
    ]);
    expect((await store.get(id)).state).toBe('ended');
  }
});

it('the same event delivered many times at once is applied once', async () => {
  const id = await offered();
  const results = await Promise.all(
    Array.from({ length: 20 }, () => store.apply(id, { type: 'claimed', operatorId: 'op' }, 'webhook-1')),
  );
  expect(results.filter((r) => r.status === 'applied')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'duplicate')).toHaveLength(19);
});

it('shuffled and duplicated terminal events always settle on ended', async () => {
  const events: Array<[string, CallEventBody]> = [
    ['1', { type: 'claimed', operatorId: 'op' }],
    ['2', { type: 'bridge_requested', attempt: 1 }],
    ['3', { type: 'bridge_ready', attempt: 1 }],
    ['4', { type: 'bridge_lost', attempt: 1 }],
    ['5', { type: 'hangup', reason: 'caller' }],
  ];
  for (let i = 0; i < 25; i++) {
    const id = await offered();
    const storm = [...events, ...events].map((e) => ({ e, k: Math.random() })).sort((a, b) => a.k - b.k);
    for (const { e: [eventId, body] } of storm) await store.apply(id, body, eventId);
    const call = await store.get(id);
    expect(call).toMatchObject({ state: 'ended', endReason: 'caller' });
    const { rows } = await store.pool.query('SELECT count(*)::int n FROM call_events WHERE call_id = $1', [id]);
    expect(rows[0].n).toBe(2 + events.length);
  }
});

it('an event that arrives too early is accepted when redelivered', async () => {
  const id = await offered();
  await store.apply(id, { type: 'claimed', operatorId: 'op' }, 'c');
  expect((await store.apply(id, { type: 'bridge_ready', attempt: 1 }, 'r')).status).toBe('rejected');
  await store.apply(id, { type: 'bridge_requested', attempt: 1 }, 'q');
  expect((await store.apply(id, { type: 'bridge_ready', attempt: 1 }, 'r')).status).toBe('applied');
  expect((await store.apply(id, { type: 'bridge_ready', attempt: 1 }, 'r')).status).toBe('duplicate');
});

it('every delivery order converges to live under at-least-once delivery', async () => {
  const events: Array<[string, CallEventBody]> = [
    ['1', { type: 'claimed', operatorId: 'op' }],
    ['2', { type: 'bridge_requested', attempt: 1 }],
    ['3', { type: 'bridge_ready', attempt: 1 }],
  ];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const id = await offered();
    for (let round = 0; round < events.length; round++)
      for (const i of order) await store.apply(id, events[i]![1], events[i]![0]);
    expect((await store.get(id)).state).toBe('live');
  }
});
