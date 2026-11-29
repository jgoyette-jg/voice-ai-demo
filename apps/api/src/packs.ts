import { allowedWebhookHosts, BUILT_IN, type Pack, type PackBody, secretsUsed, validatePack } from '@desk/packs';
import type pg from 'pg';

export interface PackSummary {
  id: string;
  name: string;
  activeVersion: number;
  versions: number;
  updatedAt: Date;
}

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
 * Packs in Postgres: immutable versions, one active per pack. `onChange` announces a publish or a
 * rollback, so workers fetch the new version before the next call needs it.
 */
export class Packs {
  constructor(
    private readonly pool: pg.Pool,
    private readonly onChange: (id: string, version: number) => Promise<void> = async () => {},
    private readonly allowedHosts: ReadonlySet<string> = allowedWebhookHosts(),
    /** Which of these secret names exist; a pack may only refer to stored secrets. */
    private readonly secretsExist: (names: string[]) => Promise<Set<string>> = async () => new Set(),
  ) {}

  /** Everything validatePack checks, plus that every secret a webhook tool names is stored. */
  async check(body: unknown): Promise<string[]> {
    const issues = this.validate(body);
    if (issues.length) return issues;
    const names = secretsUsed(body as PackBody);
    const have = await this.secretsExist(names);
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
        if (rowCount) await c.query('INSERT INTO packs (pack_id, active_version) VALUES ($1, 1) ON CONFLICT DO NOTHING', [id]);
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

  async list(): Promise<PackSummary[]> {
    const { rows } = await this.pool.query(
      `SELECT p.pack_id AS id, v.body->>'name' AS name, p.active_version AS "activeVersion",
              (SELECT count(*)::int FROM pack_versions x WHERE x.pack_id = p.pack_id) AS versions, p.updated_at AS "updatedAt"
         FROM packs p JOIN pack_versions v ON v.pack_id = p.pack_id AND v.version = p.active_version ORDER BY p.pack_id`,
    );
    return rows as PackSummary[];
  }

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

  async versions(id: string): Promise<Array<{ version: number; note: string | null; createdAt: Date; active: boolean }>> {
    const { rows } = await this.pool.query(
      `SELECT v.version, v.note, v.created_at AS "createdAt", (p.active_version = v.version) AS active
         FROM pack_versions v JOIN packs p ON p.pack_id = v.pack_id WHERE v.pack_id = $1 ORDER BY v.version DESC`,
      [id],
    );
    return rows as Array<{ version: number; note: string | null; createdAt: Date; active: boolean }>;
  }

  /**
   * Validates, writes the next version, makes it active, and announces it. A new pack id starts at 1.
   * With `baseVersion` (the active version the edit began from), refuses with PackConflict if the active
   * version is no longer that one, so one editor never silently replaces another's publish or rollback.
   */
  async publish(id: string, body: unknown, note?: string, baseVersion?: number): Promise<{ version: number }> {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new PackInvalid(['pack id: lowercase letters, digits and dashes']);
    const issues = await this.check(body);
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
        `INSERT INTO packs (pack_id, active_version) VALUES ($1, $2)
         ON CONFLICT (pack_id) DO UPDATE SET active_version = excluded.active_version, updated_at = now()`,
        [id, version],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
    await this.onChange(id, version);
    return { version };
  }

  /**
   * Rolls back (or forward) to a version that exists. Calls in progress keep theirs. The version is checked
   * as a publish would check it today (a secret it names may since have been deleted); PackInvalid unless
   * `force`.
   */
  async activate(id: string, version: number, force = false): Promise<void> {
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
    await this.onChange(id, version);
  }

  /** Pins a call to the active version of its pack, once. Returns the pin either way. */
  async pin(callId: string, packId: string): Promise<{ id: string; version: number }> {
    const { rows } = await this.pool.query<{ pack_id: string; pack_version: number }>(
      `UPDATE calls SET pack_id = $2, pack_version = (SELECT active_version FROM packs WHERE pack_id = $2)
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
