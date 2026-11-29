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
    private readonly onChange: (name: string) => Promise<void> = async () => {},
  ) {}

  private key(): MasterKey {
    if (!this.master) throw new SecretsUnavailable('SECRETS_KEY is not set: secrets cannot be stored or read');
    return this.master;
  }

  /** Creates or rotates. The value is never stored or logged in the clear. */
  async set(name: string, value: string): Promise<void> {
    if (!SECRET_NAME.test(name)) throw new Error('secret names: lowercase letters, digits and dashes, 3 to 64 characters');
    if (!value || value.length > 4096) throw new Error('a secret value must be 1 to 4096 characters');
    const s = seal(this.key(), name, value);
    await this.pool.query(
      `INSERT INTO secrets (name, ciphertext, nonce, tag, key_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (name) DO UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag,
                                        key_id = excluded.key_id, rotated_at = now()`,
      [name, s.ciphertext, s.nonce, s.tag, s.keyId],
    );
    await this.onChange(name);
  }

  async delete(name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('DELETE FROM secrets WHERE name = $1', [name]);
    if (rowCount) await this.onChange(name);
    return !!rowCount;
  }

  /** Names and dates only: there is no way to read a value through this. */
  async list(): Promise<SecretInfo[]> {
    const { rows } = await this.pool.query(
      `SELECT s.name, s.created_at AS "createdAt", s.rotated_at AS "rotatedAt",
              (SELECT count(*)::int FROM secret_access a WHERE a.name = s.name AND a.at > now() - interval '24 hours') AS "recentUses"
         FROM secrets s ORDER BY s.name`,
    );
    return rows as SecretInfo[];
  }

  async exists(names: string[]): Promise<Set<string>> {
    if (!names.length) return new Set();
    const { rows } = await this.pool.query<{ name: string }>('SELECT name FROM secrets WHERE name = ANY($1)', [names]);
    return new Set(rows.map((r) => r.name));
  }

  /** For workers only (internal API): decrypts, and records who asked, for which call. */
  async retrieve(name: string, who: { callId?: string; worker?: string }): Promise<string> {
    const { rows } = await this.pool.query<{ ciphertext: Buffer; nonce: Buffer; tag: Buffer; key_id: string }>(
      'SELECT ciphertext, nonce, tag, key_id FROM secrets WHERE name = $1',
      [name],
    );
    const r = rows[0];
    if (!r) throw new SecretNotFound(name);
    const value = open(this.key(), name, { ciphertext: r.ciphertext, nonce: r.nonce, tag: r.tag, keyId: r.key_id });
    await this.pool.query('INSERT INTO secret_access (name, call_id, worker) VALUES ($1, $2, $3)', [name, who.callId ?? null, who.worker ?? null]);
    return value;
  }
}
