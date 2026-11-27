// Against the Redis in Docker (`pnpm db:up`), with keys under a unique prefix.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connectRedis, type Redis, redisBus, redisLease, redisLiveness } from '../src/shared.ts';

let redis: Redis;
const prefix = `test-${randomUUID()}`;
beforeAll(async () => (redis = await connectRedis('redis://127.0.0.1:6380')));
afterAll(async () => {
  const keys = await redis.keys(`${prefix}*`);
  if (keys.length) await redis.del(keys);
  await redis.close();
});

it('a heartbeat is readable from another connection, as from another API instance', async () => {
  const other = redis.duplicate();
  await other.connect();
  await redisLiveness(redis, prefix).beat('c1', 2, 1234);
  expect(await redisLiveness(other, prefix).lastBeat('c1')).toEqual({ attempt: 2, at: 1234 });
  expect(await redis.ttl(`${prefix}:beat:interpreter:c1`)).toBeGreaterThan(0); // it cleans itself up
  await other.close();
});

it('forgetting a call removes its heartbeat and request', async () => {
  const live = redisLiveness(redis, prefix);
  await live.beat('c2', 1, 1);
  await live.requested('c2', 1, 1);
  await live.forget('c2');
  expect(await live.lastBeat('c2')).toBeUndefined();
  expect(await live.lastRequested('c2')).toBeUndefined();
});

it('a call change reaches every subscriber', async () => {
  const bus = redisBus<{ id: string }>(redis, `${prefix}:calls`);
  const seen: string[][] = [[], []];
  const stops = await Promise.all(seen.map((list) => bus.subscribe((m) => list.push(m.id))));
  await bus.publish({ id: 'x' });
  await new Promise((r) => setTimeout(r, 200));
  expect(seen).toEqual([['x'], ['x']]);
  await Promise.all(stops.map((s) => s()));
});

it('only one instance holds the reconciler lease; it passes on when released or expired', async () => {
  const key = `${prefix}:lease`;
  const a = redisLease(redis, key, 300);
  const b = redisLease(redis, key, 300);
  expect(await a.hold()).toBe(true);
  expect(await b.hold()).toBe(false);
  expect(await a.hold()).toBe(true); // renews
  await a.release();
  expect(await b.hold()).toBe(true);
  await new Promise((r) => setTimeout(r, 400)); // b stops renewing, as a crashed instance would
  expect(await a.hold()).toBe(true);
});
