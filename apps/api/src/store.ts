import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { meterTransition, type UsageEvent } from './billing.ts';
import { Brief, transition, type Call, type CallEvent, type CallEventBody, type CallState } from '@desk/domain';
import pg from 'pg';

export interface CallRecord extends Call {
  id: string;
  /** The org the call belongs to, from its pack; null only before it is pinned. */
  orgId: string | null;
  /** The holder's name (operators, mirrored from Descope); null when no one holds it. */
  operatorName?: string | null;
  /** The pack version this call was pinned to when it started. */
  pack: { id: string; version: number } | null;
  direction: 'inbound' | 'outbound';
  room: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** When the latest accepted offer was made (person_requested), and how many offers there have been. */
  offeredAt: Date | null;
  offerRound: number;
  /** The outbound job attempt that placed this call. Never the phone number. */
  outbound: OutboundAttempt | null;
  /** created_at as Postgres wrote it, to the microsecond: history cursors are built from it. */
  createdText: string;
}

export interface OutboundAttempt {
  jobId: string;
  label: string;
  reason: string;
  language: string;
  attempt: number;
  maxAttempts: number;
}

/** Filters for the call history. Every one is optional; times are on created_at, `to` exclusive. */
/**
 * Whose data a query may return: one org, or every org (the platform admin and the reconciler). Never
 * built from request input directly: routes pass the principal's org (access.ts).
 */
export type OrgScope = string | 'all';
const scoped = (scope: OrgScope, column = 'org_id') => (scope === 'all' ? null : column);

export interface CallQuery {
  /** Required: an org's calls, or 'all'. */
  org: OrgScope;
  includeEnded?: boolean;
  state?: CallState;
  direction?: 'inbound' | 'outbound';
  operatorId?: string;
  endReason?: string;
  packId?: string;
  packVersion?: number;
  from?: Date;
  to?: Date;
  /** Strictly older than this (created_at text, id), newest first. */
  after?: { createdText: string; id: string };
  limit?: number;
}

export interface EventRow {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  accepted: boolean;
  rejectReason: string | null;
  occurredAt: Date;
  recordedAt: Date;
}

export interface CallbackRow {
  seq: number;
  callId: string;
  requestedAt: Date;
  when: string;
  phone: string;
  language: string | null;
  doneAt: Date | null;
}

export type ApplyResult =
  | { status: 'applied'; call: CallRecord; /** Call time metered by this transition, committed with it. */ usage?: UsageEvent[] }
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
  org_id: string | null;
  end_reason: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  offered_at: Date | null;
  offer_round: number;
  created_text: string;
  ob_job_id: string | null;
  ob_attempt: number | null;
  ob_reason: string | null;
  ob_max_attempts: number | null;
  ob_label: string | null;
  ob_language: string | null;
  operator_name: string | null;
}

const toRecord = (r: Row): CallRecord => ({
  id: r.id,
  direction: r.direction,
  room: r.room,
  state: r.state,
  operatorId: r.operator_id,
  operatorName: r.operator_name ?? null,
  brief: r.brief === null ? null : Brief.parse(r.brief),
  bridgeAttempt: r.bridge_attempt,
  pendingAttempt: r.pending_attempt,
  lastAttempt: r.last_attempt,
  pack: r.pack_id && r.pack_version ? { id: r.pack_id, version: r.pack_version } : null,
  orgId: r.org_id,
  endReason: r.end_reason,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  offeredAt: r.offered_at,
  offerRound: r.offer_round,
  createdText: r.created_text,
  outbound: r.ob_job_id
    ? { jobId: r.ob_job_id, label: r.ob_label ?? '', reason: r.ob_reason ?? '', language: r.ob_language ?? '', attempt: r.ob_attempt ?? 0, maxAttempts: r.ob_max_attempts ?? 0 }
    : null,
});

export class CallNotFound extends Error {}

export interface ToolCallRow {
  tool: string;
  argNames: string[];
  ok: boolean;
  reason: string | null;
  durationMs: number;
  recordedAt: Date;
}

export interface TranscriptLineIn {
  captionId: string;
  /** 'ai': the AI intake's own turns, before the handoff. */
  speaker: 'caller' | 'operator' | 'ai';
  kind: 'source' | 'translation' | 'blocked' | 'flag';
  language: string;
  text: string;
  voice?: number;
}
export interface TranscriptLineRow extends Omit<TranscriptLineIn, 'voice'> {
  voice: number | null;
  recordedAt: Date;
}

export interface StageRow {
  direction: string;
  stage: string;
  ms: number;
  recordedAt: Date;
}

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
    await this.pool.query(
      'INSERT INTO calls (id, direction, room) VALUES ($1, $2, $3)',
      // Room names reach logs and traces, so they never contain a phone number.
      [id, direction, room ?? `call-${id}`],
    );
    return this.get(id);
  }

  /** Idempotent: a worker that retries, or two workers for one room, get the same call. */
  async createForRoom(direction: 'inbound' | 'outbound', room: string, at = new Date()): Promise<CallRecord> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO calls (id, direction, room, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (room) DO UPDATE SET room = excluded.room RETURNING id`,
      [randomUUID(), direction, room, at],
    );
    return this.get(rows[0]!.id);
  }

  async get(id: string): Promise<CallRecord> {
    const { rows } = await this.pool.query<Row>('SELECT * FROM call_rows WHERE id = $1', [id]);
    if (!rows[0]) throw new CallNotFound(id);
    return toRecord(rows[0]);
  }

  async byIds(ids: string[]): Promise<CallRecord[]> {
    if (!ids.length) return [];
    const { rows } = await this.pool.query<Row>('SELECT * FROM call_rows WHERE id = ANY($1::uuid[]) ORDER BY created_at', [ids]);
    return rows.map(toRecord);
  }

  /** The call history, newest first. Open calls only unless `includeEnded` (or a state filter). */
  async list(q: CallQuery): Promise<CallRecord[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    const arg = (v: unknown) => (args.push(v), `$${args.length}`);
    if (q.org !== 'all') where.push(`org_id = ${arg(q.org)}`);
    if (q.state) where.push(`state = ${arg(q.state)}`);
    else if (!q.includeEnded) where.push(`state <> 'ended'`);
    if (q.direction) where.push(`direction = ${arg(q.direction)}`);
    if (q.operatorId) where.push(`operator_id = ${arg(q.operatorId)}`);
    if (q.endReason) where.push(`end_reason = ${arg(q.endReason)}`);
    if (q.packId) where.push(`pack_id = ${arg(q.packId)}`);
    if (q.packVersion !== undefined) where.push(`pack_version = ${arg(q.packVersion)}`);
    if (q.from) where.push(`created_at >= ${arg(q.from)}`);
    if (q.to) where.push(`created_at < ${arg(q.to)}`);
    if (q.after) where.push(`(created_at, id) < (${arg(q.after.createdText)}::timestamptz, ${arg(q.after.id)}::uuid)`);
    const limit = arg(Math.min(Math.max(q.limit ?? 50, 1), 201));
    const { rows } = await this.pool.query<Row>(
      `SELECT * FROM call_rows ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
      args,
    );
    return rows.map(toRecord);
  }

  /** Every event the call received, accepted or refused, in order. */
  async events(callId: string): Promise<EventRow[]> {
    const { rows } = await this.pool.query(
      `SELECT seq::int AS seq, type, payload, accepted, reject_reason AS "rejectReason", occurred_at AS "occurredAt", recorded_at AS "recordedAt"
         FROM call_events WHERE call_id = $1 ORDER BY seq`,
      [callId],
    );
    return rows as EventRow[];
  }

  async toolCalls(callId: string): Promise<ToolCallRow[]> {
    const { rows } = await this.pool.query(
      `SELECT tool, arg_names AS "argNames", ok, reason, duration_ms AS "durationMs", recorded_at AS "recordedAt"
         FROM tool_calls WHERE call_id = $1 ORDER BY recorded_at, id`,
      [callId],
    );
    return rows as ToolCallRow[];
  }

  /** Stage timings, one row per stage per sentence, and the median and 95th percentile per direction and stage. */
  async stages(callId: string): Promise<{ rows: StageRow[]; summary: Array<{ direction: string; stage: string; p50: number; p95: number }> }> {
    const [rows, summary] = await Promise.all([
      this.pool.query(`SELECT direction, stage, ms, recorded_at AS "recordedAt" FROM stage_metrics WHERE call_id = $1 ORDER BY recorded_at, id`, [callId]),
      this.pool.query(
        `SELECT direction, stage, percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
           FROM stage_metrics WHERE call_id = $1 GROUP BY direction, stage`,
        [callId],
      ),
    ]);
    return { rows: rows.rows as StageRow[], summary: summary.rows as Array<{ direction: string; stage: string; p50: number; p95: number }> };
  }

  /** Accepted callback requests, newest first. The phone comes back to the API only, which reduces it. */
  async callbacks(scope: OrgScope, status?: 'open' | 'done'): Promise<CallbackRow[]> {
    const filter = status === 'open' ? 'AND s.done_at IS NULL' : status === 'done' ? 'AND s.done_at IS NOT NULL' : '';
    const org = scoped(scope, 'k.org_id') ? 'AND k.org_id = $1' : '';
    const { rows } = await this.pool.query(
      `SELECT e.seq::int AS seq, e.call_id AS "callId", e.occurred_at AS "requestedAt", coalesce(e.payload->>'when', '') AS "when",
              coalesce(e.payload->>'phone', '') AS phone, k.brief->>'language' AS language, s.done_at AS "doneAt"
         FROM call_events e JOIN calls k ON k.id = e.call_id LEFT JOIN callback_status s ON s.call_event_seq = e.seq
        WHERE e.type = 'callback_requested' AND e.accepted ${filter} ${org}
        ORDER BY e.occurred_at DESC, e.seq DESC LIMIT 200`,
      org ? [scope] : [],
    );
    return rows as CallbackRow[];
  }

  /** Marks a callback request done, or open again. Null when `seq` is not an accepted callback request. */
  async markCallback(seq: number, done: boolean): Promise<{ doneAt: Date | null } | null> {
    const { rows } = await this.pool.query("SELECT 1 FROM call_events WHERE seq = $1 AND type = 'callback_requested' AND accepted", [seq]);
    if (!rows.length) return null;
    if (!done) {
      await this.pool.query('DELETE FROM callback_status WHERE call_event_seq = $1', [seq]);
      return { doneAt: null };
    }
    // Marked done twice keeps the first time.
    await this.pool.query('INSERT INTO callback_status (call_event_seq) VALUES ($1) ON CONFLICT DO NOTHING', [seq]);
    const { rows: s } = await this.pool.query<{ done_at: Date }>('SELECT done_at FROM callback_status WHERE call_event_seq = $1', [seq]);
    return { doneAt: s[0]?.done_at ?? null };
  }

  /** Returns the row's id: the tool call's own sequence number, which bills it once. */
  async recordToolCall(callId: string, t: { tool: string; argNames: string[]; ok: boolean; reason?: string; durationMs: number }): Promise<number> {
    const { rows } = await this.pool.query<{ id: number }>(
      'INSERT INTO tool_calls (call_id, tool, arg_names, ok, reason, duration_ms) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::int',
      [callId, t.tool, t.argNames, t.ok, t.reason ?? null, t.durationMs],
    );
    return rows[0]!.id;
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

  /** One finished caption line (source, translation, blocked or flag). */
  async recordTranscriptLine(callId: string, l: TranscriptLineIn): Promise<void> {
    await this.pool.query(
      'INSERT INTO transcript_lines (call_id, caption_id, speaker, kind, language, text, voice) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [callId, l.captionId, l.speaker, l.kind, l.language, l.text, l.voice ?? null],
    );
  }

  /** The call's transcript, in the order the lines were recorded. */
  async transcript(callId: string): Promise<TranscriptLineRow[]> {
    const { rows } = await this.pool.query(
      `SELECT caption_id AS "captionId", speaker, kind, language, text, voice, recorded_at AS "recordedAt"
         FROM transcript_lines WHERE call_id = $1 ORDER BY id`,
      [callId],
    );
    return rows as TranscriptLineRow[];
  }

  /** Records who read, deleted or expired a call's transcript, and how many lines. Never the text. */
  async logTranscriptAccess(callId: string, actor: string, action: 'read' | 'deleted' | 'expired', lines: number): Promise<void> {
    await this.pool.query('INSERT INTO transcript_access (call_id, actor, action, lines) VALUES ($1, $2, $3, $4)', [callId, actor, action, lines]);
  }

  /** The call's transcript access log, oldest first. */
  async transcriptAccess(callId: string): Promise<Array<{ actor: string; action: string; lines: number; at: Date }>> {
    const { rows } = await this.pool.query('SELECT actor, action, lines, at FROM transcript_access WHERE call_id = $1 ORDER BY id', [callId]);
    return rows as Array<{ actor: string; action: string; lines: number; at: Date }>;
  }

  /** Deletes a call's transcript; the number of lines deleted. */
  async deleteTranscript(callId: string): Promise<number> {
    const r = await this.pool.query('DELETE FROM transcript_lines WHERE call_id = $1', [callId]);
    return r.rowCount ?? 0;
  }

  /**
   * Deletes the transcripts of calls that ended longer ago than their org keeps them (30 days for a
   * call with no org), and logs each as expired. Returns lines deleted per call.
   */
  async expireTranscripts(now: Date): Promise<Map<string, number>> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query<{ call_id: string; n: string }>(
        `WITH gone AS (
           DELETE FROM transcript_lines t
            USING calls k LEFT JOIN orgs o ON o.id = k.org_id
            WHERE t.call_id = k.id AND k.state = 'ended'
              AND k.updated_at < $1::timestamptz - make_interval(days => COALESCE(o.transcript_retention_days, 30))
           RETURNING t.call_id)
         SELECT call_id, count(*) AS n FROM gone GROUP BY call_id`,
        [now],
      );
      if (rows.length) {
        await c.query(
          `INSERT INTO transcript_access (call_id, actor, action, lines, at)
           SELECT g.call_id, 'retention', 'expired', g.n, $3 FROM unnest($1::uuid[], $2::int[]) AS g(call_id, n)`,
          [rows.map((r) => r.call_id), rows.map((r) => Number(r.n)), now],
        );
      }
      await c.query('COMMIT');
      return new Map(rows.map((r) => [r.call_id, Number(r.n)]));
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  async transcriptRetentionDays(orgId: string): Promise<number | undefined> {
    const { rows } = await this.pool.query<{ d: number }>('SELECT transcript_retention_days AS d FROM orgs WHERE id = $1', [orgId]);
    return rows[0]?.d;
  }

  async setTranscriptRetentionDays(orgId: string, days: number): Promise<boolean> {
    const r = await this.pool.query('UPDATE orgs SET transcript_retention_days = $2 WHERE id = $1', [orgId, days]);
    return (r.rowCount ?? 0) > 0;
  }

  /** Which of these rooms already have a call, open or not. */
  async knownRooms(rooms: string[]): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ room: string }>('SELECT room FROM calls WHERE room = ANY($1)', [rooms]);
    return new Set(rows.map((r) => r.room));
  }

  async open(scope: OrgScope = 'all'): Promise<CallRecord[]> {
    const { rows } = scope === 'all'
      ? await this.pool.query<Row>(`SELECT * FROM call_rows WHERE state <> 'ended' ORDER BY created_at`)
      : await this.pool.query<Row>(`SELECT * FROM call_rows WHERE state <> 'ended' AND org_id = $1 ORDER BY created_at`, [scope]);
    return rows.map(toRecord);
  }

  /** A call, only if it is in scope; out of scope it does not exist (404, never 403: no existence leak). */
  async getIn(id: string, scope: OrgScope): Promise<CallRecord> {
    const call = await this.get(id);
    if (scope !== 'all' && call.orgId !== scope) throw new CallNotFound(id);
    return call;
  }

  /** The org a callback request's call belongs to, or null when there is no such request. */
  async callbackOrg(seq: number): Promise<string | null | undefined> {
    const { rows } = await this.pool.query<{ org_id: string | null }>(
      "SELECT k.org_id FROM call_events e JOIN calls k ON k.id = e.call_id WHERE e.seq = $1 AND e.type = 'callback_requested'",
      [seq],
    );
    return rows[0] ? rows[0].org_id : undefined;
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
      const { rows } = await c.query<Row>('SELECT * FROM call_rows WHERE id = $1', [id]);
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
      const offered = event.type === 'person_requested';
      const updated = await c.query(
        `UPDATE calls SET state = $3, operator_id = $4, brief = $5, bridge_attempt = $6, end_reason = $7,
                          pending_attempt = $9, last_attempt = $10, version = version + 1, updated_at = $8,
                          offered_at = CASE WHEN $11::boolean THEN $8 ELSE offered_at END,
                          offer_round = offer_round + CASE WHEN $11::boolean THEN 1 ELSE 0 END
         WHERE id = $1 AND version = $2`,
        // Times come from the caller's clock, the same one the reconciler judges them by.
        [id, current.version, next.state, next.operatorId, next.brief && JSON.stringify(next.brief), next.bridgeAttempt, next.endReason, event.at, next.pendingAttempt, next.lastAttempt, offered],
      );
      if (!updated.rowCount) throw new VersionConflict(); // rolls back the event insert
      // The stretch the call spent in its previous state, billed in this same transaction.
      const usage = await meterTransition(c, id, current.state, next.state, event.at);
      return { status: 'applied', call: await this.reread(c, id), usage };
    }).catch((err: unknown) => {
      if (err instanceof VersionConflict) return null;
      throw err;
    });
  }

  private async reread(c: pg.PoolClient, id: string): Promise<CallRecord> {
    const { rows } = await c.query<Row>('SELECT * FROM call_rows WHERE id = $1', [id]);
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
