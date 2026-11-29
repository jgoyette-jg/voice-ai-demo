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
  beat(callId: string, attempt: number, at: number, role?: Role, workerId?: string): Promise<void>;
  lastBeat(callId: string, role?: Role): Promise<Stamp | undefined>;
  requested(callId: string, attempt: number, at: number): Promise<void>;
  lastRequested(callId: string): Promise<Stamp | undefined>;
  forget(callId: string): Promise<void>;
  /** Marks a worker as draining: its calls are handed over and it takes no new ones. */
  drain(workerId: string, at: number): Promise<void>;
  /** When the drain began, if it has. */
  drainingSince(workerId: string): Promise<number | undefined>;
  /**
   * The outgoing interpreter's recent lines, for its replacement. Health details: kept only for
   * the handover, a minute at most, and deleted when read.
   */
  stash(callId: string, lines: string[]): Promise<void>;
  unstash(callId: string): Promise<string[]>;
  /** For operations screens: every current heartbeat, by call and role. */
  beats(): Promise<Array<{ callId: string; role: Role; stamp: Stamp }>>;
  /** Every worker being drained, and since when. */
  drains(): Promise<Array<{ workerId: string; since: number }>>;
  /** A worker's own report of its capacity, sent with its drain poll. Kept seconds, not minutes. */
  report(workerId: string, r: WorkerReport): Promise<void>;
  reports(): Promise<Array<{ workerId: string } & WorkerReport>>;
  /** Throws if the shared store cannot be reached. */
  ping(): Promise<void>;
}
export interface WorkerReport {
  role: string;
  slots: number | null;
  load: number | null;
  at: number;
}
export type Role = 'interpreter' | 'intake' | 'standby';
const ROLES: readonly Role[] = ['interpreter', 'intake', 'standby'];
export interface Stamp {
  attempt: number;
  at: number;
  workerId?: string;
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
const DRAIN_TTL_S = 3600;
const STASH_TTL_S = 60;
const REPORT_TTL_S = 10;

export function memoryLiveness(): Liveness {
  const beats = new Map<string, Stamp>();
  const asked = new Map<string, Stamp>();
  const draining = new Map<string, number>();
  const stashed = new Map<string, string[]>();
  const reported = new Map<string, WorkerReport>();
  return {
    beats: async () =>
      [...beats.entries()].map(([key, stamp]) => {
        const at = key.indexOf(':');
        return { role: key.slice(0, at) as Role, callId: key.slice(at + 1), stamp };
      }),
    drains: async () => [...draining.entries()].map(([workerId, since]) => ({ workerId, since })),
    report: async (w, r) => void reported.set(w, r),
    reports: async () => [...reported.entries()].map(([workerId, r]) => ({ workerId, ...r })),
    ping: async () => {},
    beat: async (id, attempt, at, role = 'interpreter', workerId) => void beats.set(`${role}:${id}`, { attempt, at, ...(workerId ? { workerId } : {}) }),
    lastBeat: async (id, role = 'interpreter') => beats.get(`${role}:${id}`),
    requested: async (id, attempt, at) => void asked.set(id, { attempt, at }),
    lastRequested: async (id) => asked.get(id),
    forget: async (id) => void (beats.delete(`interpreter:${id}`), beats.delete(`intake:${id}`), beats.delete(`standby:${id}`), asked.delete(id), stashed.delete(id)),
    drain: async (w, at) => void (draining.has(w) || draining.set(w, at)),
    drainingSince: async (w) => draining.get(w),
    stash: async (id, lines) => void stashed.set(id, lines),
    unstash: async (id) => {
      const lines = stashed.get(id) ?? [];
      stashed.delete(id);
      return lines;
    },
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
  /** SCAN, never KEYS: it does not block Redis on a large keyspace. */
  const scan = async (match: string): Promise<string[]> => {
    const keys: string[] = [];
    for await (const batch of redis.scanIterator({ MATCH: match, COUNT: 200 })) keys.push(...(Array.isArray(batch) ? batch : [batch]));
    return keys;
  };
  const values = async (keys: string[]): Promise<Array<string | null>> => (keys.length ? ((await redis.mGet(keys)) as Array<string | null>) : []);
  return {
    beats: async () => {
      const keys = await scan(`${prefix}:beat:*`);
      const raws = await values(keys);
      return keys.flatMap((key, i) => {
        const raw = raws[i];
        const [role, callId] = key.slice(`${prefix}:beat:`.length).split(':');
        if (!raw || !callId || !ROLES.includes(role as Role)) return [];
        return [{ callId, role: role as Role, stamp: JSON.parse(raw) as Stamp }];
      });
    },
    drains: async () => {
      const keys = await scan(`${prefix}:drain:*`);
      const raws = await values(keys);
      return keys.flatMap((key, i) => (raws[i] ? [{ workerId: key.slice(`${prefix}:drain:`.length), since: Number(raws[i]) }] : []));
    },
    report: async (w, r) => void (await redis.set(`${prefix}:worker:${w}`, JSON.stringify(r), { EX: REPORT_TTL_S })),
    reports: async () => {
      const keys = await scan(`${prefix}:worker:*`);
      const raws = await values(keys);
      return keys.flatMap((key, i) => (raws[i] ? [{ workerId: key.slice(`${prefix}:worker:`.length), ...(JSON.parse(raws[i]!) as WorkerReport) }] : []));
    },
    ping: async () => void (await redis.ping()),
    beat: async (id, attempt, at, role = 'interpreter', workerId) =>
      void (await redis.set(`${prefix}:beat:${role}:${id}`, JSON.stringify({ attempt, at, ...(workerId ? { workerId } : {}) }), { EX: BEAT_TTL_S })),
    lastBeat: (id, role = 'interpreter') => get(`${prefix}:beat:${role}:${id}`),
    requested: async (id, attempt, at) =>
      void (await redis.set(`${prefix}:requested:${id}`, JSON.stringify({ attempt, at }), { EX: REQUESTED_TTL_S })),
    lastRequested: (id) => get(`${prefix}:requested:${id}`),
    forget: async (id) =>
      void (await redis.del([
        `${prefix}:beat:interpreter:${id}`,
        `${prefix}:beat:intake:${id}`,
        `${prefix}:beat:standby:${id}`,
        `${prefix}:requested:${id}`,
        `${prefix}:stash:${id}`,
      ])),
    // NX: a repeated drain request keeps the original time.
    drain: async (w, at) => void (await redis.set(`${prefix}:drain:${w}`, String(at), { EX: DRAIN_TTL_S, NX: true })),
    drainingSince: async (w) => {
      const raw = await redis.get(`${prefix}:drain:${w}`);
      return raw ? Number(raw) : undefined;
    },
    stash: async (id, lines) => void (await redis.set(`${prefix}:stash:${id}`, JSON.stringify(lines), { EX: STASH_TTL_S })),
    unstash: async (id) => {
      const raw = await redis.getDel(`${prefix}:stash:${id}`);
      return raw ? (JSON.parse(raw) as string[]) : [];
    },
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
