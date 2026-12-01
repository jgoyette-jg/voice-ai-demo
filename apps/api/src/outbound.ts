import { type Contact, type GateChecks, gate, gateChecks, type Lang, normalize, policyOf, retryDelayMs } from '@desk/domain';
import type pg from 'pg';

export interface DueJob {
  id: string;
  reason: string;
  attempts: number;
  maxAttempts: number;
  contact: Contact & { id: string; label: string; language: Lang };
  /** The pack the job named; null for the desk's. */
  packId: string | null;
}

/** What the one dialing intake is told. The number goes to it alone, never into LiveKit metadata. */
export interface DialTarget {
  jobId: string;
  phone: string;
  language: Lang;
  label: string;
  reason: string;
}

/** How a dial attempt ended, as the intake saw it. */
export const DIAL_OUTCOMES = ['human', 'uncertain', 'voicemail', 'ivr', 'unavailable', 'no_answer', 'busy', 'failed', 'refused'] as const;
export type DialOutcome = (typeof DIAL_OUTCOMES)[number];
/** Worth another try later. A voicemail was left and a menu will not change, so those are done. */
const RETRY: ReadonlySet<string> = new Set<DialOutcome>(['no_answer', 'busy', 'failed', 'unavailable']);

interface DueRow {
  id: string;
  reason: string;
  attempts: number;
  max_attempts: number;
  contact_id: string;
  label: string;
  phone: string;
  language: Lang;
  us_state: string | null;
  consent: boolean;
  do_not_call: boolean;
  pack_id: string | null;
  /** The calling policy of the job's pack (its active version), or null for the default. */
  policy: string | null;
}

export interface OutboundJob {
  id: string;
  label: string;
  status: string;
  attempts: number;
  outcome: string | null;
  callId: string | null;
  room: string | null;
  callState: string | null;
  endReason: string | null;
  notBefore: Date;
  reason: string;
  language: Lang;
  usState: string | null;
  maxAttempts: number;
  dialedAt: Date | null;
  /** The pack its calls use; null for the desk's. */
  packId: string | null;
  /** The org that queued it. */
  orgId: string | null;
  /** What the job is doing now, in one word: the stored status split by why a queued job is waiting. */
  statusCode: OutboundStatusCode;
}

export const OUTBOUND_STATUS_CODES = ['due', 'deferred', 'retry_scheduled', 'dispatch_retrying', 'calling', 'done', 'failed', 'blocked'] as const;
export type OutboundStatusCode = (typeof OUTBOUND_STATUS_CODES)[number];

/**
 * A queued job waits for one of four reasons: it is due now; the gate deferred it to the calling window;
 * an unanswered attempt scheduled a retry; or LiveKit refused the dispatch and it goes straight back.
 */
export function statusCode(j: { status: string; outcome: string | null; attempts: number; notBefore: Date }, now: Date): OutboundStatusCode {
  if (j.status !== 'queued') return j.status as OutboundStatusCode;
  if (j.outcome === 'dispatch_failed') return 'dispatch_retrying';
  if (j.notBefore.getTime() <= now.getTime()) return 'due';
  return j.attempts > 0 && j.outcome !== null && RETRY.has(j.outcome) ? 'retry_scheduled' : 'deferred';
}

/** One job for its detail view: the job, the gate rule by rule as of now, and every call it placed. */
export interface OutboundJobDetail extends OutboundJob {
  gate: GateChecks;
  /** The calling window the gate applied, in words. */
  policy: string;
  callIds: string[];
}

/** Every field a screen may see of a job. Never c.phone. */
const JOB_SELECT = `SELECT j.id, c.label, j.status, j.attempts, j.outcome, j.call_id AS "callId", k.room, k.state AS "callState",
         k.end_reason AS "endReason", j.not_before AS "notBefore", j.reason, c.language, c.us_state AS "usState",
         j.max_attempts AS "maxAttempts", j.dialed_at AS "dialedAt", j.pack_id AS "packId", j.org_id AS "orgId"
    FROM outbound_jobs j JOIN contacts c ON c.id = j.contact_id LEFT JOIN calls k ON k.id = j.call_id`;

/** The outbound queue. Plain SQL on purpose: SKIP LOCKED and the dial compare-and-set are the point. */
export class Outbound {
  constructor(
    private readonly pool: pg.Pool,
    /** The desk's pack, whose calling policy applies to jobs that name none. */
    private readonly deskPack = 'clinic',
  ) {}

  /** The calling policy a job's pack names, from its live version (the one the call will get). */
  private async policyOfJob(jobId: string) {
    const { rows } = await this.pool.query<{ policy: string | null }>(
      `SELECT v.body->'outbound'->>'policy' AS policy FROM outbound_jobs j
         JOIN packs p ON p.pack_id = coalesce(j.pack_id, $2) JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = coalesce(p.enabled_version, p.active_version)
        WHERE j.id = $1`,
      [jobId, this.deskPack],
    );
    return policyOf(rows[0]?.policy);
  }

  async addContact(c: { label: string; phone: string; language: Lang; usState?: string | null; consent: boolean; doNotCall?: boolean; orgId?: string | null }): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      'INSERT INTO contacts (label, phone, language, us_state, consent, do_not_call, org_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [c.label, normalize(c.phone), c.language, c.usState ?? null, c.consent, c.doNotCall ?? false, c.orgId ?? null],
    );
    return rows[0]!.id;
  }

  async enqueue(contactId: string, reason: string, notBefore = new Date(), packId: string | null = null, orgId: string | null = null): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      'INSERT INTO outbound_jobs (contact_id, reason, not_before, pack_id, org_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [contactId, reason, notBefore, packId, orgId],
    );
    return rows[0]!.id;
  }

  /**
   * Takes up to `limit` due jobs and runs each through the gate, in one transaction. SKIP LOCKED: two
   * API instances never take the same job, and neither waits on the other's rows. Refusals are settled
   * here; the rest come back marked `calling`.
   */
  async takeDue(
    now: Date,
    allowlist: ReadonlySet<string>,
    limit = 5,
  ): Promise<{ toCall: DueJob[]; refused: Array<{ id: string; reason: string; deferred: boolean }> }> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query<DueRow>(
        `SELECT j.id, j.reason, j.attempts, j.max_attempts, c.id AS contact_id, c.label, c.phone, c.language,
                c.us_state, c.consent, c.do_not_call, j.pack_id, v.body->'outbound'->>'policy' AS policy
           FROM outbound_jobs j JOIN contacts c ON c.id = j.contact_id
           LEFT JOIN packs p ON p.pack_id = coalesce(j.pack_id, $3)
           LEFT JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = coalesce(p.enabled_version, p.active_version)
          WHERE j.status = 'queued' AND j.not_before <= $1
          ORDER BY j.not_before
          LIMIT $2
          FOR UPDATE OF j SKIP LOCKED`,
        [now, limit, this.deskPack],
      );
      const toCall: DueJob[] = [];
      const refused: Array<{ id: string; reason: string; deferred: boolean }> = [];
      for (const r of rows) {
        const contact = { id: r.contact_id, label: r.label, phone: r.phone, language: r.language, usState: r.us_state, consent: r.consent, doNotCall: r.do_not_call };
        const verdict = gate(contact, now, allowlist, policyOf(r.policy));
        if (verdict.ok) {
          await c.query("UPDATE outbound_jobs SET status = 'calling', attempts = attempts + 1, dialed_at = NULL, call_id = NULL, updated_at = $2 WHERE id = $1", [r.id, now]);
          toCall.push({ id: r.id, reason: r.reason, attempts: r.attempts + 1, maxAttempts: r.max_attempts, contact, packId: r.pack_id });
        } else if (verdict.final) {
          await c.query("UPDATE outbound_jobs SET status = 'blocked', outcome = $2, updated_at = $3 WHERE id = $1", [r.id, verdict.reason, now]);
          refused.push({ id: r.id, reason: verdict.reason, deferred: false });
        } else {
          await c.query('UPDATE outbound_jobs SET not_before = $2, outcome = $3, updated_at = $4 WHERE id = $1', [r.id, verdict.notBefore, verdict.reason, now]);
          refused.push({ id: r.id, reason: verdict.reason, deferred: true });
        }
      }
      await c.query('COMMIT');
      return { toCall, refused };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  async attachCall(jobId: string, callId: string): Promise<void> {
    await this.pool.query('UPDATE outbound_jobs SET call_id = $2 WHERE id = $1', [jobId, callId]);
    // The attempt history: outbound_jobs.call_id only ever holds the latest call.
    await this.pool.query(
      'INSERT INTO outbound_attempts (call_id, job_id, attempt) SELECT $2, id, attempts FROM outbound_jobs WHERE id = $1 ON CONFLICT DO NOTHING',
      [jobId, callId],
    );
  }

  /** A job taken but not dispatched (LiveKit refused, say): straight back to the queue, not counted. */
  async putBack(jobId: string, why: string, at: Date): Promise<void> {
    await this.pool.query(
      "UPDATE outbound_jobs SET status = 'queued', attempts = attempts - 1, outcome = $2, updated_at = $3 WHERE id = $1 AND status = 'calling'",
      [jobId, why, at],
    );
  }

  /**
   * The dial compare-and-set: the first intake for this call gets the number, any other gets nothing.
   * A duplicate dispatch, a retried request or a resumed intake can never ring the patient twice.
   */
  async claimDial(callId: string, at: Date): Promise<DialTarget | null> {
    const { rows } = await this.pool.query<{ id: string; reason: string; phone: string; language: Lang; label: string }>(
      `UPDATE outbound_jobs j SET dialed_at = $2, updated_at = $2
         FROM contacts c
        WHERE j.call_id = $1 AND j.status = 'calling' AND j.dialed_at IS NULL AND c.id = j.contact_id
        RETURNING j.id, j.reason, c.phone, c.language, c.label`,
      [callId, at],
    );
    const r = rows[0];
    return r ? { jobId: r.id, phone: r.phone, language: r.language, label: r.label, reason: r.reason } : null;
  }

  /** Settles an attempt. Unanswered and failed attempts go back in the queue, further apart, up to the limit. */
  async settle(callId: string, outcome: string, at: Date): Promise<'done' | 'retry' | 'failed' | 'unchanged'> {
    const { rows } = await this.pool.query<{ id: string; attempts: number; max_attempts: number }>(
      "SELECT id, attempts, max_attempts FROM outbound_jobs WHERE call_id = $1 AND status = 'calling'",
      [callId],
    );
    const job = rows[0];
    if (!job) return 'unchanged';
    const next = !RETRY.has(outcome) ? 'done' : job.attempts < job.max_attempts ? 'retry' : 'failed';
    const { rowCount } = await this.pool.query(
      "UPDATE outbound_jobs SET status = $2, outcome = $3, not_before = $4, updated_at = $5 WHERE id = $1 AND status = 'calling'",
      [job.id, next === 'retry' ? 'queued' : next, outcome, next === 'retry' ? new Date(at.getTime() + retryDelayMs(job.attempts)) : at, at],
    );
    return rowCount ? next : 'unchanged';
  }

  /** For screens and tests: never the phone number. */
  async jobs(now = new Date(), scope: string | 'all' = 'all'): Promise<OutboundJob[]> {
    const { rows } =
      scope === 'all'
        ? await this.pool.query(`${JOB_SELECT} ORDER BY j.updated_at DESC LIMIT 50`)
        : await this.pool.query(`${JOB_SELECT} WHERE j.org_id = $1 ORDER BY j.updated_at DESC LIMIT 50`, [scope]);
    return (rows as Array<Omit<OutboundJob, 'statusCode'>>).map((r) => ({ ...r, statusCode: statusCode(r, now) }));
  }

  /**
   * One job, with the gate's verdict rule by rule as of `now` and the calls it placed, oldest first. The
   * phone is read to run the gate and never leaves this function. Null when there is no such job.
   */
  async job(id: string, now: Date, allowlist: ReadonlySet<string>): Promise<OutboundJobDetail | null> {
    const { rows } = await this.pool.query(`${JOB_SELECT} WHERE j.id = $1`, [id]);
    const row = rows[0] as Omit<OutboundJob, 'statusCode'> | undefined;
    if (!row) return null;
    const { rows: who } = await this.pool.query<{ phone: string; consent: boolean; do_not_call: boolean; us_state: string | null }>(
      'SELECT c.phone, c.consent, c.do_not_call, c.us_state FROM outbound_jobs j JOIN contacts c ON c.id = j.contact_id WHERE j.id = $1',
      [id],
    );
    const c = who[0]!;
    const policy = await this.policyOfJob(id);
    const { rows: calls } = await this.pool.query<{ call_id: string }>('SELECT call_id FROM outbound_attempts WHERE job_id = $1 ORDER BY attempt, created_at', [id]);
    return {
      ...row,
      statusCode: statusCode(row, now),
      gate: gateChecks({ phone: c.phone, consent: c.consent, doNotCall: c.do_not_call, usState: c.us_state }, now, allowlist, policy),
      policy: policy.name,
      callIds: calls.map((r) => r.call_id),
    };
  }
}
