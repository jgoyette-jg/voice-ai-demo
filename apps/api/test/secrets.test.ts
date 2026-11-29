import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MasterKey, masterKeyFromEnv, open, seal, SecretNotFound, SecretPrecondition, Secrets, SecretsUnavailable } from '../src/secrets.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

const master = masterKeyFromEnv(randomBytes(32).toString('base64'))!;
const other: MasterKey = masterKeyFromEnv(randomBytes(32).toString('base64'))!;

describe('sealing', () => {
  it('round-trips, with a fresh nonce every time', () => {
    const a = seal(master, 'claims-hook', 'sk_test_123');
    const b = seal(master, 'claims-hook', 'sk_test_123');
    expect(open(master, 'claims-hook', a)).toBe('sk_test_123');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.toString('utf8')).not.toContain('sk_test_123');
  });
  it('a changed byte fails to decrypt instead of returning garbage', () => {
    const s = seal(master, 'claims-hook', 'sk_test_123');
    s.ciphertext[0]! ^= 1;
    expect(() => open(master, 'claims-hook', s)).toThrow();
  });
  it('a ciphertext copied onto another name fails: the name is bound in', () => {
    const s = seal(master, 'claims-hook', 'sk_test_123');
    expect(() => open(master, 'billing-hook', s)).toThrow();
  });
  it('a value sealed with another master key is refused, by key id', () => {
    expect(() => open(other, 'claims-hook', seal(master, 'claims-hook', 'x'))).toThrow(SecretsUnavailable);
  });
  it('a master key of the wrong length is refused at startup', () => {
    expect(() => masterKeyFromEnv(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('the store', () => {
  let store: Store;
  let drop: () => Promise<void>;
  let secrets: Secrets;
  const changed: string[] = [];
  beforeAll(async () => {
    ({ store, drop } = await testStore());
    secrets = new Secrets(store.pool, master, async (name) => void changed.push(name));
  });
  afterAll(() => drop());

  it('keeps no plaintext anywhere in the table', async () => {
    await secrets.set('claims-hook', 'sk_live_do_not_leak');
    const { rows } = await store.pool.query('SELECT * FROM secrets');
    expect(JSON.stringify(rows)).not.toContain('sk_live_do_not_leak');
    expect(rows[0].ciphertext.toString('utf8')).not.toContain('sk_live_do_not_leak');
  });
  it('lists names and dates, never a value', async () => {
    const list = await secrets.list();
    expect(list.map((s) => s.name)).toEqual(['claims-hook']);
    expect(JSON.stringify(list)).not.toContain('sk_live_do_not_leak');
  });
  it('gives a worker the value, and records which call asked', async () => {
    const callId = (await store.create('inbound')).id;
    expect(await secrets.retrieve('claims-hook', { callId, worker: 'pid-1' })).toBe('sk_live_do_not_leak');
    const { rows } = await store.pool.query('SELECT name, call_id, worker FROM secret_access');
    expect(rows).toEqual([{ name: 'claims-hook', call_id: callId, worker: 'pid-1' }]);
    expect((await secrets.list())[0]!.recentUses).toBe(1);
  });
  it('a rotation replaces the value and is announced, so workers drop the old one', async () => {
    changed.length = 0;
    await secrets.set('claims-hook', 'sk_live_rotated');
    expect(await secrets.retrieve('claims-hook', {})).toBe('sk_live_rotated');
    expect(changed).toEqual(['claims-hook']);
  });
  it('a deleted secret is gone, and that is announced too', async () => {
    expect(await secrets.delete('claims-hook')).toBe(true);
    await expect(secrets.retrieve('claims-hook', {})).rejects.toThrow(SecretNotFound);
    expect(changed.at(-1)).toBe('claims-hook');
  });
  it('without a master key nothing can be stored or read', async () => {
    const none = new Secrets(store.pool, undefined);
    await expect(none.set('x-hook', 'v')).rejects.toThrow(/SECRETS_KEY is not set/);
  });
  it('a create-only write never rotates an existing secret; a replace-only write never creates one', async () => {
    await secrets.set('cond-hook', 'first', 'create');
    await expect(secrets.set('cond-hook', 'second', 'create')).rejects.toThrow(SecretPrecondition);
    expect(await secrets.retrieve('cond-hook', {})).toBe('first');
    await secrets.set('cond-hook', 'third', 'replace');
    expect(await secrets.retrieve('cond-hook', {})).toBe('third');
    await expect(secrets.set('missing-hook', 'x', 'replace')).rejects.toThrow(SecretPrecondition);
    expect(await secrets.exists(['missing-hook'])).toEqual(new Set());
  });
  it('rejects bad names and empty values', async () => {
    await expect(secrets.set('Bad Name', 'v')).rejects.toThrow(/secret names/);
    await expect(secrets.set('ok-name', '')).rejects.toThrow(/1 to 4096/);
  });
});
