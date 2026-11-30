/**
 * Billing in Postgres: orgs, operator accounts, price books and the usage ledger (docs/decisions.md, 20).
 *
 * Usage is written as it happens: call time in the same transaction as the state change that ends a
 * stretch of the call (store.ts), tool calls as workers report them, a dial as it is placed, seats on
 * sign-in, claim, account creation and each new month. Every event has a deterministic id, so a retry,
 * a duplicate report or a second API instance records it once.
 */
import { type Code, CODES, isCode, ITEM_CODES, periodBounds, type Price, rate, segmentCodes, type StatementLine, type CallState } from '@desk/domain';
import { defaultPackId } from '@desk/packs';
import type pg from 'pg';

type Q = Pick<pg.Pool, 'query'> | pg.PoolClient;

export interface UsageEvent {
  id: number;
  eventId: string;
  orgId: string;
  code: string;
  quantity: number;
  callId: string | null;
  operatorId: string | null;
  packId: string | null;
  priceId: number | null;
  occurredAt: Date;
  detail: Record<string, unknown>;
}

export interface UsageInput {
  eventId: string;
  orgId: string;
  code: Code;
  quantity: number;
  at: Date;
  callId?: string | null;
  operatorId?: string | null;
  packId?: string | null;
  detail?: Record<string, unknown>;
}

const USAGE_COLUMNS = `id::int, event_id AS "eventId", org_id AS "orgId", item_code AS code, quantity::float8 AS quantity, call_id AS "callId",
  operator_id AS "operatorId", pack_id AS "packId", price_id::int AS "priceId", occurred_at AS "occurredAt", detail`;

/**
 * Records one chargeable fact at the price in force when it happened. Returns it, or null when an event
 * with the same id was already recorded (a retry).
 */
export async function recordUsage(q: Q, u: UsageInput): Promise<UsageEvent | null> {
  const { rows } = await q.query<UsageEvent>(
    `INSERT INTO usage_events (event_id, org_id, item_code, quantity, call_id, operator_id, pack_id, occurred_at, detail, price_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
             (SELECT id FROM prices WHERE org_id = $2 AND item_code = $3 AND effective_from <= $8 ORDER BY effective_from DESC, id DESC LIMIT 1))
     ON CONFLICT (event_id) DO NOTHING
     RETURNING ${USAGE_COLUMNS}`,
    [u.eventId, u.orgId, u.code, u.quantity, u.callId ?? null, u.operatorId ?? null, u.packId ?? null, u.at, JSON.stringify(u.detail ?? {})],
  );
  return rows[0] ?? null;
}

/** The org and pack a call bills to, and the pack's staff language: from its pin, else the desk's pack. */
export async function callAccount(q: Q, callId: string): Promise<{ orgId: string | null; packId: string; staff: string; callerLanguage: string | null } | null> {
  const { rows } = await q.query<{ org_id: string | null; pack_id: string; staff: string | null; lang: string | null }>(
    `SELECT p.org_id, p.pack_id, v.body->'languages'->>'staff' AS staff, k.brief->>'language' AS lang
       FROM calls k
       JOIN packs p ON p.pack_id = coalesce(k.pack_id, $2)
       LEFT JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = coalesce(k.pack_version, p.active_version)
      WHERE k.id = $1`,
    [callId, defaultPackId()],
  );
  const r = rows[0];
  // Pack versions from before packs named languages: English staff (packages/packs/src/schema.ts).
  return r ? { orgId: r.org_id, packId: r.pack_id, staff: r.staff ?? 'en', callerLanguage: r.lang } : null;
}

/**
 * The stretch a call spent in `from`, metered as it leaves that state: one usage event per code the
 * state bills (segmentCodes), for the whole seconds of the stretch. Runs inside the transition's own
 * transaction, so the time is recorded exactly when, and only if, the state change is.
 */
export async function meterTransition(c: pg.PoolClient, callId: string, from: CallState, to: CallState, at: Date): Promise<UsageEvent[]> {
  if (from === to) return [];
  const { rows } = await c.query<{ since: Date }>('UPDATE calls k SET state_since = $2 FROM (SELECT coalesce(state_since, created_at) AS since FROM calls WHERE id = $1) old WHERE k.id = $1 RETURNING old.since', [callId, at]);
  const since = rows[0]?.since;
  if (!since) return [];
  const seconds = Math.max(0, Math.round((at.getTime() - since.getTime()) / 1000));
  const account = await callAccount(c, callId);
  if (!seconds || !account?.orgId) return [];
  // A caller in the staff's language is passed through; unknown means the interpreter is translating.
  const interpreted = account.callerLanguage !== account.staff;
  const out: UsageEvent[] = [];
  for (const code of segmentCodes(from, { interpreted })) {
    const ev = await recordUsage(c, {
      eventId: `call:${callId}:${from}:${since.toISOString()}:${code}`,
      orgId: account.orgId,
      code,
      quantity: seconds,
      at,
      callId,
      packId: account.packId,
      detail: { state: from },
    });
    if (ev) out.push(ev);
  }
  return out;
}

export interface Operator {
  id: string;
  orgId: string;
  name: string;
  role: 'operator' | 'admin';
  createdAt: Date;
  disabledAt: Date | null;
}
export class OperatorNotFound extends Error {}

export interface PriceRow extends Price {
  orgId: string;
  effectiveFrom: Date;
  note: string | null;
}

/** What the demo's built-in packs belong to. A real deployment creates orgs through the admin API. */
const BUILT_IN_ORGS: Array<{ id: string; name: string; packs: string[]; operators: Array<[id: string, name: string, role: 'operator' | 'admin']> }> = [
  // The simulations take calls as these (eval/sim/conversation.ts, handover.ts).
  {
    id: 'riverside',
    name: 'Riverside Clinic',
    packs: ['clinic'],
    operators: [['ana', 'Ana (simulations)', 'operator'], ['sim-operator', 'Simulated operator', 'operator'], ['riverside-admin', 'Riverside admin (demo)', 'admin']],
  },
  { id: 'bayview', name: 'Bayview Demo Insurance', packs: ['claims'], operators: [['bayview-admin', 'Bayview admin (demo)', 'admin'], ['bayview-ops', 'Bayview operator (demo)', 'operator']] },
];

export class Billing {
  constructor(
    private readonly pool: pg.Pool,
    /** Every recorded usage event, after it is committed: the live billing view's feed. */
    private readonly onUsage: (events: UsageEvent[]) => Promise<void> = async () => {},
  ) {}

  /** Tells the live view; called by whoever committed the events. */
  async published(events: UsageEvent[]): Promise<void> {
    if (events.length) await this.onUsage(events);
  }

  private async record(u: UsageInput): Promise<UsageEvent | null> {
    const ev = await recordUsage(this.pool, u);
    if (ev) await this.published([ev]);
    return ev;
  }

  /**
   * The built-in orgs, their packs, and a $0 price for every code an org has no price for: everything is
   * tracked from the start, and charging is a price change. Idempotent; run after packs are seeded.
   */
  async seed(): Promise<void> {
    for (const o of BUILT_IN_ORGS) {
      await this.pool.query('INSERT INTO orgs (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [o.id, o.name]);
      await this.pool.query('UPDATE packs SET org_id = $1 WHERE pack_id = ANY($2) AND org_id IS NULL', [o.id, o.packs]);
      for (const [id, name, role] of o.operators) await this.pool.query('INSERT INTO operators (id, org_id, name, role) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [id, o.id, name, role]);
    }
    // Operators who took calls before accounts existed belong to the org whose pack their calls used.
    await this.pool.query(
      `INSERT INTO operators (id, org_id, name)
       SELECT DISTINCT ON (k.operator_id) k.operator_id, p.org_id, k.operator_id
         FROM calls k JOIN packs p ON p.pack_id = coalesce(k.pack_id, $1)
        WHERE k.operator_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND p.org_id IS NOT NULL
        ORDER BY k.operator_id, k.created_at DESC
       ON CONFLICT DO NOTHING`,
      [defaultPackId()],
    );
    await this.pool.query(
      `INSERT INTO prices (org_id, item_code, unit_micros, per, rounding, effective_from, note)
       SELECT o.id, c.code, 0, c.per, c.rounding, '-infinity', 'tracked at no charge until priced'
         FROM orgs o CROSS JOIN unnest($1::text[], $2::numeric[], $3::text[]) AS c(code, per, rounding)
        WHERE NOT EXISTS (SELECT 1 FROM prices p WHERE p.org_id = o.id AND p.item_code = c.code)`,
      [CODES, CODES.map((c) => (c.endsWith('-SEC') ? 60 : 1)), CODES.map((c) => (c.endsWith('-SEC') ? 'call' : 'exact'))],
    );
  }

  async orgs(): Promise<Array<{ id: string; name: string; packs: string[]; operators: number }>> {
    const { rows } = await this.pool.query(
      `SELECT o.id, o.name, coalesce(array_agg(DISTINCT p.pack_id) FILTER (WHERE p.pack_id IS NOT NULL), '{}') AS packs,
              (SELECT count(*)::int FROM operators x WHERE x.org_id = o.id AND x.disabled_at IS NULL) AS operators
         FROM orgs o LEFT JOIN packs p ON p.org_id = o.id GROUP BY o.id ORDER BY o.name`,
    );
    return rows as Array<{ id: string; name: string; packs: string[]; operators: number }>;
  }

  // ---- Operators and seats ----

  async operators(orgId?: string): Promise<Operator[]> {
    const { rows } = await this.pool.query(
      `SELECT id, org_id AS "orgId", name, role, created_at AS "createdAt", disabled_at AS "disabledAt" FROM operators
        WHERE ($1::text IS NULL OR org_id = $1) ORDER BY name`,
      [orgId ?? null],
    );
    return rows as Operator[];
  }

  async operator(id: string): Promise<Operator> {
    const { rows } = await this.pool.query('SELECT id, org_id AS "orgId", name, role, created_at AS "createdAt", disabled_at AS "disabledAt" FROM operators WHERE id = $1', [id]);
    if (!rows[0]) throw new OperatorNotFound(id);
    return rows[0] as Operator;
  }

  /** A new account is a provisioned seat from this month on. */
  async addOperator(o: { id: string; orgId: string; name: string }, at: Date): Promise<Operator> {
    await this.pool.query('INSERT INTO operators (id, org_id, name, created_at) VALUES ($1, $2, $3, $4)', [o.id, o.orgId, o.name, at]);
    await this.provisionSeats(at);
    return this.operator(o.id);
  }

  async setDisabled(id: string, disabled: boolean, at: Date): Promise<Operator> {
    const { rowCount } = await this.pool.query('UPDATE operators SET disabled_at = CASE WHEN $2 THEN $3::timestamptz ELSE NULL END WHERE id = $1', [id, disabled, at]);
    if (!rowCount) throw new OperatorNotFound(id);
    if (!disabled) await this.provisionSeats(at);
    return this.operator(id);
  }

  async setRole(id: string, role: 'operator' | 'admin'): Promise<void> {
    const { rowCount } = await this.pool.query('UPDATE operators SET role = $2 WHERE id = $1', [id, role]);
    if (!rowCount) throw new OperatorNotFound(id);
  }

  /** Maps an identity provider's subject to an account (access.ts, oidcProvider). */
  async linkIdentity(operatorId: string, issuer: string, subject: string): Promise<void> {
    await this.operator(operatorId);
    await this.pool.query(
      'INSERT INTO operator_identities (issuer, subject, operator_id) VALUES ($1, $2, $3) ON CONFLICT (issuer, subject) DO UPDATE SET operator_id = excluded.operator_id',
      [issuer, subject, operatorId],
    );
  }

  /** The identity provider's id for an org (Auth0 organization, Descope tenant); tokens must carry it. */
  async setExternalId(orgId: string, externalId: string | null): Promise<void> {
    await this.pool.query('UPDATE orgs SET external_id = $2 WHERE id = $1', [orgId, externalId]);
  }

  /** Each enabled account, once per month. Run on account changes and by the leader each minute. */
  async provisionSeats(at: Date): Promise<number> {
    const month = at.toISOString().slice(0, 7);
    const ops = (await this.operators()).filter((o) => !o.disabledAt);
    let n = 0;
    for (const o of ops) if (await this.record({ eventId: `seat-provisioned:${o.id}:${month}`, orgId: o.orgId, code: 'SEAT-PROVISIONED', quantity: 1, at, operatorId: o.id })) n++;
    return n;
  }

  /** An operator who signs in or takes a call is an active seat for the month, once. */
  async activeSeat(operatorId: string, at: Date, why: 'sign-in' | 'claim'): Promise<void> {
    const o = await this.operator(operatorId).catch(() => null);
    if (!o || o.disabledAt) return;
    await this.record({ eventId: `seat-active:${o.id}:${at.toISOString().slice(0, 7)}`, orgId: o.orgId, code: 'SEAT-ACTIVE', quantity: 1, at, operatorId: o.id, detail: { first: why } });
  }

  // ---- Other usage ----

  /** A tool the AI ran. Only successful runs: a refused or failed call did nothing billable. */
  async toolUsed(callId: string, t: { tool: string; ok: boolean; seq: number }, at: Date): Promise<void> {
    if (!t.ok) return;
    const account = await callAccount(this.pool, callId);
    if (!account?.orgId) return;
    const { rows } = await this.pool.query<{ kind: string | null }>(
      `SELECT t->'handler'->>'kind' AS kind FROM calls k JOIN pack_versions v ON v.pack_id = $2 AND v.version = coalesce(k.pack_version, (SELECT active_version FROM packs WHERE pack_id = $2)),
              jsonb_array_elements(v.body->'tools') t
        WHERE k.id = $1 AND t->>'name' = $3`,
      [callId, account.packId, t.tool],
    );
    const code: Code = rows[0]?.kind === 'webhook' ? 'TOOL-WEBHOOK' : 'TOOL-BUILTIN';
    await this.record({ eventId: `tool:${callId}:${t.seq}`, orgId: account.orgId, code, quantity: 1, at, callId, packId: account.packId, detail: { tool: t.tool } });
  }

  /** An outbound dial, once per call. */
  async dialed(callId: string, at: Date): Promise<void> {
    const account = await callAccount(this.pool, callId);
    if (!account?.orgId) return;
    await this.record({ eventId: `dial:${callId}`, orgId: account.orgId, code: 'CALL-OUTBOUND-ATTEMPT', quantity: 1, at, callId, packId: account.packId });
  }

  // ---- Prices and statements ----

  async prices(orgId: string): Promise<PriceRow[]> {
    const { rows } = await this.pool.query(
      `SELECT id::int, org_id AS "orgId", item_code AS code, unit_micros::float8 AS "unitMicros", per::float8 AS per, rounding, effective_from AS "effectiveFrom", note
         FROM prices WHERE org_id = $1 ORDER BY item_code, effective_from DESC, id DESC`,
      [orgId],
    );
    return rows as PriceRow[];
  }

  /** The price book as of now: the latest row per code. */
  async currentPrices(orgId: string, at: Date): Promise<PriceRow[]> {
    const all = await this.prices(orgId);
    const seen = new Set<string>();
    return all.filter((p) => new Date(p.effectiveFrom) <= at && !seen.has(p.code) && (seen.add(p.code), true));
  }

  /** A new price from `at` on. Past usage keeps the price it was recorded at. */
  async setPrice(orgId: string, p: { code: string; unitMicros: number; per: number; rounding: 'exact' | 'call'; note?: string }, at: Date): Promise<void> {
    if (!isCode(p.code)) throw new Error(`no item code ${p.code}`);
    await this.pool.query('INSERT INTO prices (org_id, item_code, unit_micros, per, rounding, effective_from, note) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
      orgId,
      p.code,
      p.unitMicros,
      p.per,
      p.rounding,
      at,
      p.note ?? null,
    ]);
  }

  /** One org's period: every code, rated, with the totals; codes with no usage show as zero lines. */
  async statement(orgId: string, period: string): Promise<{ orgId: string; period: string; lines: StatementLine[]; totalMicros: number; events: number }> {
    const { from, to } = periodBounds(period);
    const { rows } = await this.pool.query<{ code: string; quantity: number; callId: string | null; priceId: number | null }>(
      `SELECT item_code AS code, quantity::float8 AS quantity, call_id AS "callId", price_id::int AS "priceId" FROM usage_events
        WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3`,
      [orgId, from, to],
    );
    const prices = new Map((await this.prices(orgId)).map((p) => [p.id, p]));
    const rated = rate(rows, prices);
    const lines = ITEM_CODES.map(
      (item) =>
        rated.find((l) => l.code === item.code) ?? { code: item.code, name: item.name, unit: item.unit, quantity: 0, billedUnits: 0, unitMicros: null, per: null, amountMicros: 0, events: 0 },
    );
    return { orgId, period, lines, totalMicros: lines.reduce((s, l) => s + l.amountMicros, 0), events: rows.length };
  }

  /** The latest usage events for an org, newest first. */
  async recent(orgId: string, limit = 50): Promise<UsageEvent[]> {
    const { rows } = await this.pool.query(`SELECT ${USAGE_COLUMNS} FROM usage_events WHERE org_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT $2`, [orgId, limit]);
    return rows as UsageEvent[];
  }

  /** Every usage event of a period, for export. Never call content: codes, quantities, ids. */
  async ledger(orgId: string, period: string): Promise<UsageEvent[]> {
    const { from, to } = periodBounds(period);
    const { rows } = await this.pool.query(`SELECT ${USAGE_COLUMNS} FROM usage_events WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3 ORDER BY occurred_at, id`, [
      orgId,
      from,
      to,
    ]);
    return rows as UsageEvent[];
  }
}
