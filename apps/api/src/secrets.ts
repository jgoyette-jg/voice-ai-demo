import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Secrets for pack tools, encrypted at rest (docs/decisions.md, 15). People can set, rotate and delete a
 * secret and see that it exists; nobody can read a value back through the operator API. Workers retrieve
 * values through the internal API, and every retrieval is recorded.
 *
 * AES-256-GCM with a random 96-bit nonce per write. The secret's name is the associated data, so a
 * ciphertext copied onto another name fails to decrypt. The master key comes from SECRETS_KEY (32 bytes,
 * base64); in production it would come from a key management service. Its id is stored with each value
 * so the master key can be rotated: decrypt with the old, re-encrypt with the new.
 */

export class SecretNotFound extends Error {}
export class SecretsUnavailable extends Error {}
/** A create (If-None-Match: *) for a name that exists, or a replace (If-Match: *) for one that does not. */
export class SecretPrecondition extends Error {}

/** upsert: create or rotate. create: only if the name is free. replace: only if it exists. */
export type SetMode = 'upsert' | 'create' | 'replace';

export interface MasterKey {
  id: string;
  key: Buffer;
}

/** The master key from the environment; its id is a short fingerprint, so a stored value names its key without revealing it. */
export function masterKeyFromEnv(value = process.env.SECRETS_KEY): MasterKey | undefined {
  if (!value) return undefined;
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('SECRETS_KEY must be 32 bytes, base64-encoded (for example: openssl rand -base64 32)');
  return { id: createHash('sha256').update(key).digest('hex').slice(0, 12), key };
}

export function seal(master: MasterKey, name: string, value: string): { ciphertext: Buffer; nonce: Buffer; tag: Buffer; keyId: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', master.key, nonce);
  cipher.setAAD(Buffer.from(`secret:${name}`));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { ciphertext, nonce, tag: cipher.getAuthTag(), keyId: master.id };
}

export function open(master: MasterKey, name: string, sealed: { ciphertext: Buffer; nonce: Buffer; tag: Buffer; keyId: string }): string {
  if (sealed.keyId !== master.id) throw new SecretsUnavailable(`secret ${name} was sealed with master key ${sealed.keyId}, not the current one`);
  const decipher = createDecipheriv('aes-256-gcm', master.key, sealed.nonce);
  decipher.setAAD(Buffer.from(`secret:${name}`));
  decipher.setAuthTag(sealed.tag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
}

export interface SecretInfo {
  name: string;
  createdAt: Date;
  rotatedAt: Date;
  /** Retrievals by workers in the last 24 hours. */
  recentUses: number;
}

export const SECRET_NAME = /^[a-z][a-z0-9-]{2,63}$/;

export class Secrets {
  constructor(
    private readonly pool: pg.Pool,
    private readonly master: MasterKey | undefined,
    /** Announces a rotation or deletion, so workers drop a cached value at once. */
    private readonly onChange: (name: string, orgId: string) => Promise<void> = async () => {},
  ) {}

  /** Whether a master key is loaded, so secrets can be stored and read. */
  get ready(): boolean {
    return this.master !== undefined;
  }

  private key(): MasterKey {
    if (!this.master) throw new SecretsUnavailable('SECRETS_KEY is not set: secrets cannot be stored or read');
    return this.master;
  }

  /**
   * Creates or rotates. The value is never stored or logged in the clear. `mode` makes the write
   * conditional, in one statement, so a create can never silently rotate a secret someone else made.
   */
  /** An org's secret: each org has its own names, and never sees another's. */
  async set(orgId: string, name: string, value: string, mode: SetMode = 'upsert'): Promise<void> {
    if (!SECRET_NAME.test(name)) throw new Error('secret names: lowercase letters, digits and dashes, 3 to 64 characters');
    if (!value || value.length > 4096) throw new Error('a secret value must be 1 to 4096 characters');
    const s = seal(this.key(), name, value);
    const args = [name, s.ciphertext, s.nonce, s.tag, s.keyId, orgId];
    if (mode === 'replace') {
      const { rowCount } = await this.pool.query(
        'UPDATE secrets SET ciphertext = $2, nonce = $3, tag = $4, key_id = $5, rotated_at = now() WHERE name = $1 AND org_id = $6',
        args,
      );
      if (!rowCount) throw new SecretPrecondition(`no secret named ${name} to replace`);
    } else {
      const { rowCount } = await this.pool.query(
        `INSERT INTO secrets (name, ciphertext, nonce, tag, key_id, org_id) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, name) DO ${mode === 'create' ? 'NOTHING' : `UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag,
                                          key_id = excluded.key_id, rotated_at = now()`}`,
        args,
      );
      if (!rowCount) throw new SecretPrecondition(`a secret named ${name} already exists`);
    }
    await this.onChange(name, orgId);
  }

  async delete(orgId: string, name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('DELETE FROM secrets WHERE name = $1 AND org_id = $2', [name, orgId]);
    if (rowCount) await this.onChange(name, orgId);
    return !!rowCount;
  }

  /** Names and dates only: there is no way to read a value through this. */
  async list(orgId: string): Promise<SecretInfo[]> {
    const { rows } = await this.pool.query(
      `SELECT s.name, s.created_at AS "createdAt", s.rotated_at AS "rotatedAt",
              (SELECT count(*)::int FROM secret_access a WHERE a.name = s.name AND a.org_id = s.org_id AND a.at > now() - interval '24 hours') AS "recentUses"
         FROM secrets s WHERE s.org_id = $1 ORDER BY s.name`,
      [orgId],
    );
    return rows as SecretInfo[];
  }

  async exists(orgId: string | null, names: string[]): Promise<Set<string>> {
    if (!names.length || !orgId) return new Set();
    const { rows } = await this.pool.query<{ name: string }>('SELECT name FROM secrets WHERE name = ANY($1) AND org_id = $2', [names, orgId]);
    return new Set(rows.map((r) => r.name));
  }

  /**
   * For workers only (internal API): decrypts, and records who asked, for which call. The secret is the
   * call's org's: a tool on one org's call can never be handed another org's secret of the same name.
   */
  async retrieve(name: string, who: { callId: string; worker?: string }): Promise<{ value: string; orgId: string }> {
    const { rows } = await this.pool.query<{ ciphertext: Buffer; nonce: Buffer; tag: Buffer; key_id: string; org_id: string }>(
      'SELECT s.ciphertext, s.nonce, s.tag, s.key_id, s.org_id FROM secrets s JOIN calls k ON k.org_id = s.org_id WHERE s.name = $1 AND k.id = $2',
      [name, who.callId],
    );
    const r = rows[0];
    if (!r) throw new SecretNotFound(name);
    const value = open(this.key(), name, { ciphertext: r.ciphertext, nonce: r.nonce, tag: r.tag, keyId: r.key_id });
    await this.pool.query('INSERT INTO secret_access (name, call_id, worker, org_id) VALUES ($1, $2, $3, $4)', [name, who.callId, who.worker ?? null, r.org_id]);
    return { value, orgId: r.org_id };
  }
}
