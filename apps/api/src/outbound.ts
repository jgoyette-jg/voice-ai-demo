import { type Contact, gate, normalize, retryDelayMs } from '@desk/domain';
import type pg from 'pg';

export interface DueJob {
  id: string;
  reason: string;
  attempts: number;
  maxAttempts: number;
  contact: Contact & { id: string; label: string; language: 'en' | 'es' };
}

/** What the one dialing intake is told. The number goes to it alone, never into LiveKit metadata. */
export interface DialTarget {
  jobId: string;
  phone: string;
  language: 'en' | 'es';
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
  language: 'en' | 'es';
  us_state: string | null;
  consent: boolean;
  do_not_call: boolean;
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
}

/** The outbound queue. Plain SQL on purpose: SKIP LOCKED and the dial compare-and-set are the point. */
export class Outbound {
  constructor(private readonly pool: pg.Pool) {}

  async addContact(c: { label: string; phone: string; language: 'en' | 'es'; usState?: string | null; consent: boolean; doNotCall?: boolean }): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      'INSERT INTO contacts (label, phone, language, us_state, consent, do_not_call) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [c.label, normalize(c.phone), c.language, c.usState ?? null, c.consent, c.doNotCall ?? false],
    );
    return rows[0]!.id;
  }

  async enqueue(contactId: string, reason: string, notBefore = new Date()): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>('INSERT INTO outbound_jobs (contact_id, reason, not_before) VALUES ($1, $2, $3) RETURNING id', [
      contactId,
      reason,
      notBefore,
    ]);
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
                c.us_state, c.consent, c.do_not_call
           FROM outbound_jobs j JOIN contacts c ON c.id = j.contact_id
          WHERE j.status = 'queued' AND j.not_before <= $1
          ORDER BY j.not_before
          LIMIT $2
          FOR UPDATE OF j SKIP LOCKED`,
        [now, limit],
      );
      const toCall: DueJob[] = [];
      const refused: Array<{ id: string; reason: string; deferred: boolean }> = [];
      for (const r of rows) {
        const contact = { id: r.contact_id, label: r.label, phone: r.phone, language: r.language, usState: r.us_state, consent: r.consent, doNotCall: r.do_not_call };
        const verdict = gate(contact, now, allowlist);
        if (verdict.ok) {
          await c.query("UPDATE outbound_jobs SET status = 'calling', attempts = attempts + 1, dialed_at = NULL, call_id = NULL, updated_at = $2 WHERE id = $1", [r.id, now]);
          toCall.push({ id: r.id, reason: r.reason, attempts: r.attempts + 1, maxAttempts: r.max_attempts, contact });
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
    const { rows } = await this.pool.query<{ id: string; reason: string; phone: string; language: 'en' | 'es'; label: string }>(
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
  async jobs(): Promise<OutboundJob[]> {
    const { rows } = await this.pool.query(
      `SELECT j.id, c.label, j.status, j.attempts, j.outcome, j.call_id AS "callId", k.room, k.state AS "callState",
              k.end_reason AS "endReason", j.not_before AS "notBefore"
         FROM outbound_jobs j JOIN contacts c ON c.id = j.contact_id LEFT JOIN calls k ON k.id = j.call_id
        ORDER BY j.updated_at DESC LIMIT 50`,
    );
    return rows as OutboundJob[];
  }
}
