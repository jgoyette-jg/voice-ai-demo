import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';

/**
 * State the API shares between its instances. None of it is a record of anything: a heartbeat is
 * worthless after seconds, so it lives in Redis with an expiry, not in Postgres.
 *
 * Times are the API's own clock, stored as values. The reconciler judges them with the same clock;
 * Redis expiry only cleans up, it never decides that an interpreter is dead.
 */
export interface Liveness {
  beat(callId: string, attempt: number, at: number, role?: Role): Promise<void>;
  lastBeat(callId: string, role?: Role): Promise<Stamp | undefined>;
  requested(callId: string, attempt: number, at: number): Promise<void>;
  lastRequested(callId: string): Promise<Stamp | undefined>;
  forget(callId: string): Promise<void>;
}
export type Role = 'interpreter' | 'intake';

export interface Stamp {
  attempt: number;
  at: number;
}

/** Call changes, delivered to every API instance so each can push them to its own browsers. */
export interface Bus<T> {
  publish(message: T): Promise<void>;
  subscribe(listener: (message: T) => void): Promise<() => Promise<void>>;
}

/** Only one API instance reconciles at a time. Deterministic event ids make a second one harmless; this avoids the duplicate work. */
export interface Lease {
  /** Takes the lease or renews it if already held. False while another instance holds it. */
  hold(): Promise<boolean>;
  release(): Promise<void>;
}

const BEAT_TTL_S = 60; // garbage collection only: the reconciler's own limit is seconds
const REQUESTED_TTL_S = 3600;

export function memoryLiveness(): Liveness {
  const beats = new Map<string, Stamp>();
  const asked = new Map<string, Stamp>();
  return {
    beat: async (id, attempt, at, role = 'interpreter') => void beats.set(`${role}:${id}`, { attempt, at }),
    lastBeat: async (id, role = 'interpreter') => beats.get(`${role}:${id}`),
    requested: async (id, attempt, at) => void asked.set(id, { attempt, at }),
    lastRequested: async (id) => asked.get(id),
    forget: async (id) => void (beats.delete(`interpreter:${id}`), beats.delete(`intake:${id}`), asked.delete(id)),
  };
}

export function memoryBus<T>(): Bus<T> {
  const emitter = new EventEmitter();
  return {
    publish: async (m) => void emitter.emit('m', m),
    subscribe: async (listener) => {
      emitter.on('m', listener);
      return async () => void emitter.off('m', listener);
    },
  };
}

export function memoryLease(): Lease {
  return { hold: async () => true, release: async () => {} };
}

const newClient = (url: string) => createClient({ url });
export type Redis = ReturnType<typeof newClient>;

export async function connectRedis(url: string): Promise<Redis> {
  const client = newClient(url);
  client.on('error', (err: unknown) => console.error('redis', err));
  await client.connect();
  return client;
}

export function redisLiveness(redis: Redis, prefix = 'desk'): Liveness {
  const get = async (key: string): Promise<Stamp | undefined> => {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as Stamp) : undefined;
  };
  return {
    beat: async (id, attempt, at, role = 'interpreter') =>
      void (await redis.set(`${prefix}:beat:${role}:${id}`, JSON.stringify({ attempt, at }), { EX: BEAT_TTL_S })),
    lastBeat: (id, role = 'interpreter') => get(`${prefix}:beat:${role}:${id}`),
    requested: async (id, attempt, at) =>
      void (await redis.set(`${prefix}:requested:${id}`, JSON.stringify({ attempt, at }), { EX: REQUESTED_TTL_S })),
    lastRequested: (id) => get(`${prefix}:requested:${id}`),
    forget: async (id) =>
      void (await redis.del([`${prefix}:beat:interpreter:${id}`, `${prefix}:beat:intake:${id}`, `${prefix}:requested:${id}`])),
  };
}

/** Pub/sub needs its own connection: a subscribed connection cannot run other commands. */
export function redisBus<T>(redis: Redis, channel: string): Bus<T> {
  return {
    publish: async (m) => void (await redis.publish(channel, JSON.stringify(m))),
    subscribe: async (listener) => {
      const sub = redis.duplicate();
      sub.on('error', (err: unknown) => console.error('redis subscriber', err));
      await sub.connect();
      await sub.subscribe(channel, (raw) => listener(JSON.parse(raw) as T));
      return async () => {
        await sub.unsubscribe(channel);
        await sub.close();
      };
    },
  };
}

// Take the lease if free, renew it if ours, otherwise leave it: one round trip, no race.
const HOLD = `
local v = redis.call('GET', KEYS[1])
if v == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end
if not v then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end
return 0`;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export function redisLease(redis: Redis, key: string, ttlMs: number, holder = randomUUID()): Lease {
  return {
    hold: async () => (await redis.eval(HOLD, { keys: [key], arguments: [holder, String(ttlMs)] })) === 1,
    release: async () => void (await redis.eval(RELEASE, { keys: [key], arguments: [holder] })),
  };
}
