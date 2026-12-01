import { normalize } from '@desk/domain';
import { allowedWebhookHosts, BUILT_IN, type Pack, type PackBody, secretsUsed, validatePack } from '@desk/packs';
import type pg from 'pg';

export interface PackSummary {
  id: string;
  name: string;
  /** The newest published version: what editors build on, and what `pnpm eval:pack` measures. */
  activeVersion: number;
  /** The version new calls get: the last one whose eval passed. Null while the pack is not enabled. */
  liveVersion: number | null;
  versions: number;
  updatedAt: Date;
  /** Whether it may take calls: routed to a number, named by an outbound job. Set once its eval passed. */
  enabled: boolean;
  enabledAt: Date | null;
  orgId: string | null;
}

/** One eval run of a pack version, as `pnpm eval:pack` reports it. */
export interface PackEval {
  version: number;
  passed: boolean;
  cases: number;
  failures: number;
  report: Array<{ id: string; passed: boolean; why?: string }>;
  createdAt: Date;
}

/** Built-in packs whose eval predates recorded eval runs (docs/decisions.md, 19). */
const MEASURED_BEFORE_EVALS = new Set(['clinic']);

/**
 * The version a new call gets. An enabled pack's live version moves only to a version whose eval
 * passed; a pack that takes no calls has none, and its active version stands in (nothing pins it).
 */
const LIVE = 'coalesce(p.enabled_version, p.active_version)';

/** A pack that may not take calls yet. */
export class PackNotEnabled extends Error {}

export class PackInvalid extends Error {
  constructor(readonly issues: string[]) {
    super(`pack is not valid: ${issues.join('; ')}`);
  }
}
export class PackNotFound extends Error {}
/** A publish based on a version that is no longer the active one: someone else published or rolled back. */
export class PackConflict extends Error {
  constructor(
    readonly activeVersion: number,
    readonly latestVersion: number,
  ) {
    super(`the pack changed since this edit began: version ${activeVersion} is active, ${latestVersion} is the latest`);
  }
}

/**
 * Packs in Postgres: immutable versions. Two pointers per pack: `active_version`, the newest published
 * (or rolled back to), which editors build on and the eval measures; and `enabled_version`, the live one
 * that new calls get, which only ever points at a version whose eval passed. A publish therefore reaches
 * calls only after `pnpm eval:pack` passes for it; until then calls keep the last approved version.
 * `onChange` announces a new live version, so workers fetch it before the next call needs it.
 */
export class Packs {
  constructor(
    private readonly pool: pg.Pool,
    private readonly onChange: (id: string, version: number) => Promise<void> = async () => {},
    private readonly allowedHosts: ReadonlySet<string> = allowedWebhookHosts(),
    /** Which of these secret names exist in an org; a pack may only refer to its own org's stored secrets. */
    private readonly secretsExist: (orgId: string | null, names: string[]) => Promise<Set<string>> = async () => new Set(),
  ) {}

  /** Everything validatePack checks, plus that every secret a webhook tool names is stored. */
  async check(body: unknown, orgId: string | null = null): Promise<string[]> {
    const issues = this.validate(body);
    if (issues.length) return issues;
    const names = secretsUsed(body as PackBody);
    const have = await this.secretsExist(orgId, names);
    return names.filter((n) => !have.has(n)).map((n) => `secret "${n}" does not exist: add it under Secrets before publishing`);
  }

  /** The packs the code ships with, as version 1, if the database has none yet. Idempotent. */
  async seed(): Promise<void> {
    for (const [id, body] of Object.entries(BUILT_IN)) {
      const c = await this.pool.connect();
      try {
        await c.query('BEGIN');
        const { rowCount } = await c.query(
          "INSERT INTO pack_versions (pack_id, version, body, note) VALUES ($1, 1, $2, 'built-in') ON CONFLICT DO NOTHING",
          [id, JSON.stringify(body)],
        );
        // A built-in pack starts enabled only if it was measured before eval runs were recorded (the
        // clinic: eval:interp, 24 of 24). Any other takes calls once its own eval passes.
        const measured = MEASURED_BEFORE_EVALS.has(id);
        if (rowCount)
          await c.query(
            `INSERT INTO packs (pack_id, active_version, enabled_at, enabled_version) VALUES ($1, 1, ${measured ? 'now(), 1' : 'NULL, NULL'}) ON CONFLICT DO NOTHING`,
            [id],
          );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    }
  }

  validate(body: unknown): string[] {
    return validatePack(body, this.allowedHosts);
  }

  /** A pack, only if in scope: another org's pack does not exist (PackNotFound). */
  async assertIn(id: string, scope: string | 'all'): Promise<void> {
    const org = await this.orgOf(id);
    if (scope !== 'all' && org !== scope) throw new PackNotFound(id);
  }

  async list(scope: string | 'all' = 'all'): Promise<PackSummary[]> {
    const { rows } = await this.pool.query(
      `SELECT p.pack_id AS id, v.body->>'name' AS name, p.active_version AS "activeVersion",
              (SELECT count(*)::int FROM pack_versions x WHERE x.pack_id = p.pack_id) AS versions, p.updated_at AS "updatedAt",
              p.enabled_version AS "liveVersion", p.enabled_at IS NOT NULL AS enabled, p.enabled_at AS "enabledAt", p.org_id AS "orgId"
         FROM packs p JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = p.active_version WHERE ($1::text IS NULL OR p.org_id = $1) ORDER BY p.pack_id`,
      [scope === 'all' ? null : scope],
    );
    return rows as PackSummary[];
  }

  /** The version new calls get (LIVE). Workers read this; editors read `active`. */
  async live(id: string): Promise<Pack> {
    const { rows } = await this.pool.query<{ version: number; body: PackBody }>(
      `SELECT v.version, v.body FROM packs p JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = ${LIVE} WHERE p.pack_id = $1`,
      [id],
    );
    if (!rows[0]) throw new PackNotFound(id);
    return { id, version: rows[0].version, body: rows[0].body };
  }

  /** The newest published version, live or not. */
  async active(id: string): Promise<Pack> {
    const { rows } = await this.pool.query<{ version: number; body: PackBody }>(
      'SELECT v.version, v.body FROM packs p JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = p.active_version WHERE p.pack_id = $1',
      [id],
    );
    if (!rows[0]) throw new PackNotFound(id);
    return { id, version: rows[0].version, body: rows[0].body };
  }

  async version(id: string, version: number): Promise<Pack> {
    const { rows } = await this.pool.query<{ body: PackBody }>('SELECT body FROM pack_versions WHERE pack_id = $1 AND version = $2', [id, version]);
    if (!rows[0]) throw new PackNotFound(`${id}@${version}`);
    return { id, version, body: rows[0].body };
  }

  async versions(id: string): Promise<Array<{ version: number; note: string | null; createdAt: Date; active: boolean; live: boolean }>> {
    const { rows } = await this.pool.query(
      `SELECT v.version, v.note, v.created_at AS "createdAt", (p.active_version = v.version) AS active,
              (p.enabled_version IS NOT DISTINCT FROM v.version) AS live
         FROM pack_versions v JOIN packs p ON p.pack_id = v.pack_id WHERE v.pack_id = $1 ORDER BY v.version DESC`,
      [id],
    );
    return rows as Array<{ version: number; note: string | null; createdAt: Date; active: boolean; live: boolean }>;
  }

  /**
   * Makes the active version live, if the pack takes calls and the latest eval of that version passed
   * (or it is a built-in measured before evals were recorded). Returns the live version, and announces
   * it when it changed. Called after anything that moves the active version or records an eval.
   */
  private async promote(id: string): Promise<number | null> {
    const { rows } = await this.pool.query<{ enabled_version: number }>(
      `UPDATE packs p SET enabled_version = p.active_version
        WHERE p.pack_id = $1 AND p.enabled_at IS NOT NULL AND p.enabled_version IS DISTINCT FROM p.active_version
          AND (coalesce((SELECT e.passed FROM pack_evals e WHERE e.pack_id = p.pack_id AND e.version = p.active_version
                         ORDER BY e.created_at DESC LIMIT 1), false)
               OR (p.pack_id = ANY($2::text[]) AND p.active_version = 1))
        RETURNING p.enabled_version`,
      [id, [...MEASURED_BEFORE_EVALS]],
    );
    if (rows[0]) {
      await this.onChange(id, rows[0].enabled_version);
      return rows[0].enabled_version;
    }
    const { rows: now } = await this.pool.query<{ enabled_version: number | null }>('SELECT enabled_version FROM packs WHERE pack_id = $1', [id]);
    return now[0]?.enabled_version ?? null;
  }

  /**
   * Validates, writes the next version and makes it active (the one editors and the eval see). It goes
   * live for calls once its eval passes (`promote`); `live` says which version calls get now. A new pack
   * id starts at 1.
   * With `baseVersion` (the active version the edit began from), refuses with PackConflict if the active
   * version is no longer that one, so one editor never silently replaces another's publish or rollback.
   */
  /**
   * `scope`: the publishing org. An existing pack must be its own; a new pack id becomes its. A pack id
   * another org uses is refused as taken, without saying whose.
   */
  async publish(id: string, body: unknown, note?: string, baseVersion?: number, scope: string | 'all' = 'all'): Promise<{ version: number; live: number | null }> {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new PackInvalid(['pack id: lowercase letters, digits and dashes']);
    const owner = await this.orgOf(id).catch(() => undefined);
    if (scope !== 'all' && owner !== undefined && owner !== scope) throw new PackInvalid(['pack id: taken; choose another']);
    const issues = await this.check(body, owner ?? (scope === 'all' ? null : scope));
    if (issues.length) throw new PackInvalid(issues);
    const c = await this.pool.connect();
    let version: number;
    try {
      await c.query('BEGIN');
      // Serialize publishes of one pack, so two editors cannot both write version N.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pack:${id}`]);
      const { rows } = await c.query<{ next: number; active: number | null }>(
        `SELECT coalesce(max(version), 0) + 1 AS next, (SELECT active_version FROM packs WHERE pack_id = $1) AS active
           FROM pack_versions WHERE pack_id = $1`,
        [id],
      );
      version = rows[0]!.next;
      const active = rows[0]!.active ?? 0;
      if (baseVersion !== undefined && active !== baseVersion) throw new PackConflict(active, version - 1);
      await c.query('INSERT INTO pack_versions (pack_id, version, body, note) VALUES ($1, $2, $3, $4)', [id, version, JSON.stringify(body), note ?? null]);
      await c.query(
        `INSERT INTO packs (pack_id, active_version, org_id) VALUES ($1, $2, $3)
         ON CONFLICT (pack_id) DO UPDATE SET active_version = excluded.active_version, updated_at = now()`,
        [id, version, scope === 'all' ? null : scope],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    return { version, live: await this.promote(id) };
  }

  /**
   * Rolls back (or forward) to a version that exists. Calls in progress keep theirs. The version is checked
   * as a publish would check it today (a secret it names may since have been deleted); PackInvalid unless
   * `force`. It goes live at once if its eval passed; otherwise calls keep the live version until it does.
   */
  async activate(id: string, version: number, force = false): Promise<{ live: number | null }> {
    const target = await this.version(id, version); // must exist
    if (!force) {
      const issues = await this.check(target.body);
      if (issues.length) throw new PackInvalid(issues);
    }
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // The same lock as publish: a rollback and a publish of one pack never interleave.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pack:${id}`]);
      const { rowCount } = await c.query('UPDATE packs SET active_version = $2, updated_at = now() WHERE pack_id = $1', [id, version]);
      if (!rowCount) throw new PackNotFound(id);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    return { live: await this.promote(id) };
  }

  /**
   * Records an eval run. The version must exist; the result is whatever the runner measured. A pass of
   * the active version of an enabled pack makes it live.
   */
  async recordEval(id: string, version: number, run: Omit<PackEval, 'version' | 'createdAt'>): Promise<{ live: number | null }> {
    await this.version(id, version);
    await this.pool.query('INSERT INTO pack_evals (pack_id, version, passed, cases, failures, report) VALUES ($1, $2, $3, $4, $5, $6)', [
      id,
      version,
      run.passed,
      run.cases,
      run.failures,
      JSON.stringify(run.report),
    ]);
    return { live: await this.promote(id) };
  }

  async evals(id: string): Promise<PackEval[]> {
    const { rows } = await this.pool.query(
      'SELECT version, passed, cases, failures, report, created_at AS "createdAt" FROM pack_evals WHERE pack_id = $1 ORDER BY created_at DESC LIMIT 20',
      [id],
    );
    return rows as PackEval[];
  }

  /**
   * Lets a pack take calls. Only if the latest eval of its active version passed: a pack's world (its
   * terms, units, identifiers) is checked against real translations before any caller depends on it.
   */
  async enable(id: string): Promise<void> {
    const { rows } = await this.pool.query<{ active_version: number; passed: boolean | null }>(
      `SELECT p.active_version, (SELECT e.passed FROM pack_evals e WHERE e.pack_id = p.pack_id AND e.version = p.active_version
                                  ORDER BY e.created_at DESC LIMIT 1) AS passed
         FROM packs p WHERE p.pack_id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) throw new PackNotFound(id);
    if (r.passed !== true) {
      throw new PackNotEnabled(
        r.passed === null
          ? `version ${r.active_version} has no eval yet: run pnpm eval:pack ${id}`
          : `the latest eval of version ${r.active_version} failed: fix the pack or its eval cases, and run it again`,
      );
    }
    await this.pool.query('UPDATE packs SET enabled_at = now(), enabled_version = active_version WHERE pack_id = $1', [id]);
    await this.onChange(id, r.active_version);
  }

  /** Takes a pack off calls: its routes go too, so no number is left pointing at it. */
  async disable(id: string): Promise<void> {
    await this.pool.query('DELETE FROM pack_routes WHERE pack_id = $1', [id]);
    await this.pool.query('UPDATE packs SET enabled_at = NULL, enabled_version = NULL WHERE pack_id = $1', [id]);
  }

  /** The org a pack belongs to; PackNotFound when there is no such pack. */
  async orgOf(id: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ org_id: string | null }>('SELECT org_id FROM packs WHERE pack_id = $1', [id]);
    if (!rows[0]) throw new PackNotFound(id);
    return rows[0].org_id;
  }

  /** Refuses a pack that may not take calls. */
  async assertEnabled(id: string): Promise<void> {
    const { rows } = await this.pool.query<{ enabled: boolean }>('SELECT enabled_at IS NOT NULL AS enabled FROM packs WHERE pack_id = $1', [id]);
    if (!rows[0]) throw new PackNotFound(id);
    if (!rows[0].enabled) throw new PackNotEnabled(`pack ${id} is not enabled: its eval has not passed`);
  }

  /** The pack that answers a dialed number, if one is routed and enabled. */
  async routeFor(dialed: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ pack_id: string }>(
      'SELECT r.pack_id FROM pack_routes r JOIN packs p ON p.pack_id = r.pack_id WHERE r.number = $1 AND p.enabled_at IS NOT NULL',
      [normalize(dialed)],
    );
    return rows[0]?.pack_id;
  }

  /** Every route, with only the last 4 digits of each number. */
  async routes(scope: string | 'all' = 'all'): Promise<Array<{ last4: string; packId: string; updatedAt: Date }>> {
    const { rows } = await this.pool.query<{ number: string; pack_id: string; updated_at: Date }>(
      'SELECT r.number, r.pack_id, r.updated_at FROM pack_routes r JOIN packs p ON p.pack_id = r.pack_id WHERE ($1::text IS NULL OR p.org_id = $1) ORDER BY r.pack_id, r.number',
      [scope === 'all' ? null : scope],
    );
    return rows.map((r) => ({ last4: r.number.slice(-4), packId: r.pack_id, updatedAt: r.updated_at }));
  }

  /**
   * Routes one of our numbers to a pack of the caller's org. A number another org has routed is
   * refused as taken: numbers are shared infrastructure, and one org never re-routes another's.
   */
  async setRoute(number: string, packId: string, scope: string | 'all' = 'all'): Promise<void> {
    await this.assertIn(packId, scope);
    await this.assertEnabled(packId);
    if (scope !== 'all') {
      const { rows } = await this.pool.query<{ org_id: string | null }>('SELECT p.org_id FROM pack_routes r JOIN packs p ON p.pack_id = r.pack_id WHERE r.number = $1', [normalize(number)]);
      if (rows[0] && rows[0].org_id !== scope) throw new PackNotEnabled('this number is taken');
    }
    await this.pool.query(
      'INSERT INTO pack_routes (number, pack_id) VALUES ($1, $2) ON CONFLICT (number) DO UPDATE SET pack_id = excluded.pack_id, updated_at = now()',
      [normalize(number), packId],
    );
  }

  /** Removes a route by its last 4 digits, as screens know it; refuses if that is not one number. */
  async deleteRoute(last4: string, scope: string | 'all' = 'all'): Promise<boolean> {
    const { rows } = await this.pool.query<{ number: string }>(
      'SELECT r.number FROM pack_routes r JOIN packs p ON p.pack_id = r.pack_id WHERE right(r.number, 4) = $1 AND ($2::text IS NULL OR p.org_id = $2)',
      [last4, scope === 'all' ? null : scope],
    );
    if (rows.length !== 1) return false;
    await this.pool.query('DELETE FROM pack_routes WHERE number = $1', [rows[0]!.number]);
    return true;
  }

  /** Pins a call to the live version of its pack, once. Returns the pin either way. */
  async pin(callId: string, packId: string): Promise<{ id: string; version: number }> {
    const { rows } = await this.pool.query<{ pack_id: string; pack_version: number }>(
      `UPDATE calls SET pack_id = $2, pack_version = (SELECT ${LIVE} FROM packs p WHERE p.pack_id = $2),
                        org_id = (SELECT org_id FROM packs WHERE pack_id = $2)
        WHERE id = $1 AND pack_id IS NULL RETURNING pack_id, pack_version`,
      [callId, packId],
    );
    if (rows[0]?.pack_version) return { id: rows[0].pack_id, version: rows[0].pack_version };
    const { rows: existing } = await this.pool.query<{ pack_id: string | null; pack_version: number | null }>('SELECT pack_id, pack_version FROM calls WHERE id = $1', [callId]);
    const e = existing[0];
    if (e?.pack_id && e.pack_version) return { id: e.pack_id, version: e.pack_version };
    throw new PackNotFound(packId);
  }
}
