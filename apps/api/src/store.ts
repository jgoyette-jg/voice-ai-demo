import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Brief, transition, type Call, type CallEvent, type CallEventBody, type CallState } from '@desk/domain';
import pg from 'pg';

export interface CallRecord extends Call {
  id: string;
  /** The pack version this call was pinned to when it started. */
  pack: { id: string; version: number } | null;
  direction: 'inbound' | 'outbound';
  room: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export type ApplyResult =
  | { status: 'applied'; call: CallRecord }
  | { status: 'duplicate'; call: CallRecord }
  | { status: 'rejected'; call: CallRecord; reason: string };

interface Row {
  id: string;
  direction: 'inbound' | 'outbound';
  room: string;
  state: CallState;
  operator_id: string | null;
  brief: unknown;
  bridge_attempt: number;
  pending_attempt: number | null;
  last_attempt: number;
  pack_id: string | null;
  pack_version: number | null;
  end_reason: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const toRecord = (r: Row): CallRecord => ({
  id: r.id,
  direction: r.direction,
  room: r.room,
  state: r.state,
  operatorId: r.operator_id,
  brief: r.brief === null ? null : Brief.parse(r.brief),
  bridgeAttempt: r.bridge_attempt,
  pendingAttempt: r.pending_attempt,
  lastAttempt: r.last_attempt,
  pack: r.pack_id && r.pack_version ? { id: r.pack_id, version: r.pack_version } : null,
  endReason: r.end_reason,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class CallNotFound extends Error {}

const MAX_RETRIES = 100;

export class Store {
  constructor(readonly pool: pg.Pool) {}

  async migrate(dir = new URL('../migrations/', import.meta.url)): Promise<void> {
    await this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727001)');
      await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
      const done = new Set((await c.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
      for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
        if (done.has(name)) continue;
        await c.query(await readFile(new URL(name, dir), 'utf8'));
        await c.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
      }
    });
  }

  async create(direction: 'inbound' | 'outbound', room?: string): Promise<CallRecord> {
    const id = randomUUID();
    const { rows } = await this.pool.query<Row>(
      'INSERT INTO calls (id, direction, room) VALUES ($1, $2, $3) RETURNING *',
      // Room names reach logs and traces, so they never contain a phone number.
      [id, direction, room ?? `call-${id}`],
    );
    return toRecord(rows[0]!);
  }

  /** Idempotent: a worker that retries, or two workers for one room, get the same call. */
  async createForRoom(direction: 'inbound' | 'outbound', room: string, at = new Date()): Promise<CallRecord> {
    const { rows } = await this.pool.query<Row>(
      `INSERT INTO calls (id, direction, room, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (room) DO UPDATE SET room = excluded.room RETURNING *`,
      [randomUUID(), direction, room, at],
    );
    return toRecord(rows[0]!);
  }

  async get(id: string): Promise<CallRecord> {
    const { rows } = await this.pool.query<Row>('SELECT * FROM calls WHERE id = $1', [id]);
    if (!rows[0]) throw new CallNotFound(id);
    return toRecord(rows[0]);
  }

  async recordToolCall(callId: string, t: { tool: string; argNames: string[]; ok: boolean; reason?: string; durationMs: number }): Promise<void> {
    await this.pool.query(
      'INSERT INTO tool_calls (call_id, tool, arg_names, ok, reason, duration_ms) VALUES ($1, $2, $3, $4, $5, $6)',
      [callId, t.tool, t.argNames, t.ok, t.reason ?? null, t.durationMs],
    );
  }

  /** One sentence's timings: one row per stage. */
  async recordStages(callId: string, direction: string, engine: string, stages: Record<string, number>): Promise<void> {
    const entries = Object.entries(stages).filter(([, ms]) => Number.isFinite(ms) && ms >= 0);
    if (!entries.length) return;
    await this.pool.query(
      `INSERT INTO stage_metrics (call_id, direction, engine, stage, ms)
       SELECT $1, $2, $3, s.stage, s.ms FROM unnest($4::text[], $5::float8[]) AS s(stage, ms)`,
      [callId, direction, engine, entries.map(([k]) => k), entries.map(([, v]) => v)],
    );
  }

  /** Which of these rooms already have a call, open or not. */
  async knownRooms(rooms: string[]): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ room: string }>('SELECT room FROM calls WHERE room = ANY($1)', [rooms]);
    return new Set(rows.map((r) => r.room));
  }

  async open(): Promise<CallRecord[]> {
    const { rows } = await this.pool.query<Row>(`SELECT * FROM calls WHERE state <> 'ended' ORDER BY created_at`);
    return rows.map(toRecord);
  }

  /**
   * Applies one event. Concurrency control is the compare-and-set on `version`: a loser re-reads
   * and re-runs the transition, so the domain rules decide who wins and no row lock is held.
   */
  async apply(id: string, body: CallEventBody, eventId: string = randomUUID(), at = new Date()): Promise<ApplyResult> {
    const event = { ...body, eventId, at } as CallEvent;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const result = await this.tryApply(id, event);
      if (result) return result;
      await new Promise((r) => setTimeout(r, Math.random() * Math.min(50, 2 ** attempt)));
    }
    throw new Error(`call ${id} is too contended to apply ${event.type}`);
  }

  /** Returns null when another writer won the version race. */
  private async tryApply(id: string, event: CallEvent): Promise<ApplyResult | null> {
    return this.tx(async (c): Promise<ApplyResult> => {
      const { rows } = await c.query<Row>('SELECT * FROM calls WHERE id = $1', [id]);
      if (!rows[0]) throw new CallNotFound(id);
      const current = toRecord(rows[0]);
      const outcome = transition(current, event);

      const { eventId, at, type, ...payload } = event;
      const inserted = await c.query(
        `INSERT INTO call_events (call_id, event_id, type, payload, accepted, reject_reason, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         -- Only an accepted event is a duplicate. One refused for arriving early gets another chance.
         ON CONFLICT (call_id, event_id) DO UPDATE
           SET accepted = excluded.accepted, reject_reason = excluded.reject_reason
           WHERE NOT call_events.accepted`,
        [id, eventId, type, JSON.stringify(payload), outcome.ok, outcome.ok ? null : outcome.reason, at],
      );
      if (inserted.rowCount === 0) return { status: 'duplicate', call: await this.reread(c, id) };
      if (!outcome.ok) return { status: 'rejected', call: current, reason: outcome.reason };

      const next = outcome.call;
      const updated = await c.query<Row>(
        `UPDATE calls SET state = $3, operator_id = $4, brief = $5, bridge_attempt = $6, end_reason = $7,
                          pending_attempt = $9, last_attempt = $10, version = version + 1, updated_at = $8
         WHERE id = $1 AND version = $2 RETURNING *`,
        // Times come from the caller's clock, the same one the reconciler judges them by.
        [id, current.version, next.state, next.operatorId, next.brief && JSON.stringify(next.brief), next.bridgeAttempt, next.endReason, event.at, next.pendingAttempt, next.lastAttempt],
      );
      if (!updated.rows[0]) throw new VersionConflict(); // rolls back the event insert
      return { status: 'applied', call: toRecord(updated.rows[0]) };
    }).catch((err: unknown) => {
      if (err instanceof VersionConflict) return null;
      throw err;
    });
  }

  private async reread(c: pg.PoolClient, id: string): Promise<CallRecord> {
    const { rows } = await c.query<Row>('SELECT * FROM calls WHERE id = $1', [id]);
    return toRecord(rows[0]!);
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }
}

class VersionConflict extends Error {}
