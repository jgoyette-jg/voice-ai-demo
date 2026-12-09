/**
 * Access per org (docs/decisions.md, 21): who is asking (Descope, standing in with a fake that returns
 * the claims a real session carries), and that everything an operator sees or changes is their own org's.
 */
import type { AuthenticationInfo } from '@descope/node-sdk';
import { BUILT_IN } from '@desk/packs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, descopeProvider, type DescopeSessions, Forbidden, type IdentityProvider, Unauthenticated } from '../src/access.ts';
import { buildApp } from '../src/app.ts';
import { Billing } from '../src/billing.ts';
import { Desk } from '../src/desk.ts';
import type { LiveKit } from '../src/livekit.ts';
import { Packs } from '../src/packs.ts';
import { memoryBus, memoryLiveness } from '../src/shared.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

let store: Store;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ store, drop } = await testStore());
  await new Packs(store.pool).seed();
  await new Billing(store.pool).seed();
});
afterAll(() => drop());

const req = (headers: Record<string, string>) => ({ headers });

describe('Descope sessions', () => {
  const PROJECT = 'P-test';
  // A session token is a key into these claims; the real SDK checks signature, expiry and audience.
  const claims: Record<string, Record<string, unknown>> = {
    'one-tenant': { sub: 'U1Admin', email: 'admin@riverside.test', tenants: { riverside: { roles: ['admin'] } } },
    'two-tenants': { sub: 'U2Both', email: 'both@example.test', tenants: { riverside: { roles: ['operator'] }, bayview: { roles: ['admin'] } } },
    'two-chosen': { sub: 'U2Both', email: 'both@example.test', dct: 'bayview', tenants: { riverside: { roles: ['operator'] }, bayview: { roles: ['admin'] } } },
    'no-tenant': { sub: 'U3None', email: 'none@example.test' },
    'no-role': { sub: 'U4NoRole', tenants: { riverside: { roles: ['Tenant Admin'] } } },
    'unknown-org': { sub: 'U5Elsewhere', tenants: { elsewhere: { roles: ['admin'] } } },
    'named': { sub: 'U7Named', name: 'Dana Reyes', email: 'dana@riverside.test', tenants: { riverside: { roles: ['operator'] } } },
    'access-key': { sub: 'K6Sims', dct: 'riverside', tenants: { riverside: { roles: ['admin'] }, bayview: { roles: ['admin'] } } },
  };
  let audience: unknown;
  const fake: DescopeSessions = {
    validateSession: async (token, options) => {
      audience = options?.audience;
      const c = claims[token];
      if (!c) throw new Error('invalid');
      return { jwt: token, token: c } as AuthenticationInfo;
    },
  };
  const descope = () => descopeProvider(store.pool, PROJECT, fake);
  const as = (t: string) => req({ authorization: `Bearer ${t}` });

  it('reads the org and role from the tenant, checks the audience, and mirrors the person into operators', async () => {
    expect(await descope().resolve(as('one-tenant'))).toEqual({ operatorId: 'U1Admin', orgId: 'riverside', role: 'admin', via: 'descope' });
    expect(audience).toBe(PROJECT);
    const { rows } = await store.pool.query("SELECT org_id, name, role FROM operators WHERE id = 'U1Admin'");
    expect(rows).toEqual([{ org_id: 'riverside', name: 'admin@riverside.test', role: 'admin' }]);
  });

  it("names the account from the token's name claim, else its email, else its id", async () => {
    await descope().resolve(as('named'));
    await descope().resolve(as('access-key'));
    const { rows } = await store.pool.query("SELECT id, name FROM operators WHERE id IN ('U7Named', 'K6Sims') ORDER BY id");
    expect(rows).toEqual([
      { id: 'K6Sims', name: 'K6Sims' },
      { id: 'U7Named', name: 'Dana Reyes' },
    ]);
  });

  it("the browser's DS cookie works as well as a bearer; no credentials is no principal; a bad token is refused", async () => {
    expect(await descope().resolve(req({ cookie: 'other=1; DS=one-tenant' }))).toMatchObject({ operatorId: 'U1Admin' });
    expect(await descope().resolve(req({}))).toBeNull();
    await expect(descope().resolve(as('forged'))).rejects.toThrow(Unauthenticated);
  });

  it('a person in several tenants works in the one chosen at sign-in (dct), and the mirror follows', async () => {
    await expect(descope().resolve(as('two-tenants'))).rejects.toThrow(/several orgs/);
    expect(await descope().resolve(as('two-chosen'))).toMatchObject({ orgId: 'bayview', role: 'admin' });
    const { rows } = await store.pool.query("SELECT org_id, role FROM operators WHERE id = 'U2Both'");
    expect(rows).toEqual([{ org_id: 'bayview', role: 'admin' }]);
    expect(await descope().resolve(as('access-key'))).toMatchObject({ operatorId: 'K6Sims', orgId: 'riverside', role: 'admin' });
  });

  it('refuses no org, no desk role, an org the desk does not have, and an account disabled here', async () => {
    await expect(descope().resolve(as('no-tenant'))).rejects.toThrow(/no org/);
    await expect(descope().resolve(as('no-role'))).rejects.toThrow(/no desk role/);
    await expect(descope().resolve(as('unknown-org'))).rejects.toThrow(Forbidden);
    await store.pool.query("UPDATE operators SET disabled_at = now() WHERE id = 'U1Admin'");
    await expect(descope().resolve(as('one-tenant'))).rejects.toThrow(/disabled/);
  });
});

describe('the API, per org', () => {
  let app: FastifyInstance;
  // The API only sees principals: a stand-in provider whose bearer token is the account id.
  const accounts: IdentityProvider = {
    name: 'test',
    resolve: async (r) => {
      const id = bearer(r);
      if (!id) return null;
      const { rows } = await store.pool.query<{ org_id: string; role: 'operator' | 'admin' }>('SELECT org_id, role FROM operators WHERE id = $1', [id]);
      if (!rows[0]) throw new Unauthenticated('no such account');
      return { operatorId: id, orgId: rows[0].org_id, role: rows[0].role, via: 'test' };
    },
  };
  const as = (operatorId: string) => ({ authorization: `Bearer ${operatorId}` });
  const fakeLiveKit: LiveKit = {
    url: 'wss://example.invalid',
    dispatchInterpreter: async () => {},
    operatorToken: async (room, operatorId) => `token:${room}:${operatorId}`,
    observe: async () => ({ exists: true, callerPresent: true, operatorPresent: true, interpreters: [] }),
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    callRooms: async () => [],
    dispatchIntake: async () => {},
  };
  const offeredCall = async (packId: string) => {
    const call = await store.createForRoom('inbound', `room-${Math.random()}`);
    await new Packs(store.pool).pin(call.id, packId);
    await store.apply(call.id, { type: 'ai_joined' });
    await store.apply(call.id, { type: 'person_requested', brief: { reason: 'x', language: 'es', facts: [], openQuestions: [], details: [] } });
    return call.id;
  };
  let clinicCall: string;
  let claimsCall: string;

  beforeAll(async () => {
    const packs = new Packs(store.pool);
    const billing = new Billing(store.pool);
    const desk = new Desk(store, fakeLiveKit, Date.now, memoryLiveness(), memoryBus(), undefined, { store: packs, packId: 'clinic' }, undefined, billing);
    app = buildApp(desk, 'internal', { env: {}, identity: accounts });
    clinicCall = await offeredCall('clinic');
    claimsCall = await offeredCall('claims');
  });

  it('without a session, nothing; health and config stay public', async () => {
    expect((await app.inject({ url: '/api/calls' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });

  it("an operator sees only their org's calls, in the queue and in history", async () => {
    const queue = (await app.inject({ url: '/api/calls', headers: as('ana') })).json() as Array<{ id: string }>;
    expect(queue.map((c) => c.id)).toContain(clinicCall);
    expect(queue.map((c) => c.id)).not.toContain(claimsCall);
    const page = (await app.inject({ url: '/api/calls?include=ended', headers: as('bayview-ops') })).json() as { calls: Array<{ id: string }> };
    expect(page.calls.map((c) => c.id)).toEqual([claimsCall]);
  });

  it("another org's call does not exist: no detail, no events, no claim", async () => {
    expect((await app.inject({ url: `/api/calls/${claimsCall}`, headers: as('ana') })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/calls/${claimsCall}/events`, headers: as('ana') })).statusCode).toBe(404);
    const claim = await app.inject({ method: 'POST', url: `/api/calls/${claimsCall}/claim`, headers: as('ana'), payload: {} });
    expect(claim.statusCode).toBe(404);
  });

  it('a claim acts as the signed-in operator, whatever the body says', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/calls/${clinicCall}/claim`, headers: as('ana'), payload: { operatorId: 'riverside-admin' } });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { call: { operatorId: string } }).call.operatorId).toBe('ana');
    // The holder's name comes with the call (one join in call_rows), for the queue and history.
    const queue = (await app.inject({ url: '/api/calls', headers: as('ana') })).json() as Array<{ id: string; operatorName: string | null }>;
    expect(queue.find((c) => c.id === clinicCall)?.operatorName).toBe('Ana (simulations)');
  });

  it("packs: an org sees and edits its own; another org's is not found; only admins publish", async () => {
    const list = (await app.inject({ url: '/api/packs', headers: as('bayview-ops') })).json() as Array<{ id: string }>;
    expect(list.map((p) => p.id)).toEqual(['claims']);
    expect((await app.inject({ url: '/api/packs/clinic', headers: as('bayview-admin') })).statusCode).toBe(404);
    const body = BUILT_IN.claims!;
    expect((await app.inject({ method: 'POST', url: '/api/packs/claims', headers: as('bayview-ops'), payload: { body } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/packs/claims', headers: as('bayview-admin'), payload: { body } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/packs/clinic', headers: as('bayview-admin'), payload: { body } })).statusCode).toBe(422);
  });

  it('transcripts: a read is logged with who read it; only an admin deletes one, sees the log or sets retention', async () => {
    await store.recordTranscriptLine(clinicCall, { captionId: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Hola.' });
    expect((await app.inject({ url: `/api/calls/${clinicCall}/transcript`, headers: as('ana') })).json()).toHaveLength(1);
    expect((await app.inject({ url: `/api/calls/${claimsCall}/transcript`, headers: as('ana') })).statusCode).toBe(404); // another org's
    expect((await app.inject({ method: 'DELETE', url: `/api/calls/${clinicCall}/transcript`, headers: as('ana') })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/calls/${clinicCall}/transcript/access`, headers: as('ana') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/retention', headers: as('ana'), payload: { transcriptDays: 7 } })).statusCode).toBe(403);
    const log = (await app.inject({ url: `/api/calls/${clinicCall}/transcript/access`, headers: as('riverside-admin') })).json() as Array<{ actor: string; action: string }>;
    expect(log.map((a) => `${a.actor} ${a.action}`)).toEqual(['ana read']);
    expect((await app.inject({ method: 'PUT', url: '/api/retention', headers: as('riverside-admin'), payload: { transcriptDays: 0 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/retention', headers: as('riverside-admin'), payload: { transcriptDays: 14 } })).json()).toEqual({ transcriptDays: 14 });
    expect((await app.inject({ url: '/api/retention', headers: as('ana') })).json()).toEqual({ transcriptDays: 14 });
    expect((await app.inject({ url: '/api/retention', headers: as('bayview-ops') })).json()).toEqual({ transcriptDays: 30 }); // per org
    expect((await app.inject({ method: 'DELETE', url: `/api/calls/${clinicCall}/transcript`, headers: as('riverside-admin') })).json()).toEqual({ deleted: 1 });
  });

  it('a new pack belongs to the org that published it', async () => {
    const body = BUILT_IN.claims!;
    expect((await app.inject({ method: 'POST', url: '/api/packs/claims-west', headers: as('bayview-admin'), payload: { body } })).statusCode).toBe(200);
    const { rows } = await store.pool.query("SELECT org_id FROM packs WHERE pack_id = 'claims-west'");
    expect(rows).toEqual([{ org_id: 'bayview' }]);
  });

  it('GET /api/me says who and which org', async () => {
    expect((await app.inject({ url: '/api/me', headers: as('bayview-admin') })).json()).toMatchObject({ operatorId: 'bayview-admin', orgId: 'bayview', role: 'admin', via: 'test' });
  });

  it('/admin needs an org admin, and shows only their org', async () => {
    expect((await app.inject({ url: '/admin/workers' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/admin/workers', headers: as('ana') })).statusCode).toBe(403);
    expect((await app.inject({ url: '/%61dmin/workers', headers: as('ana') })).statusCode).toBe(403); // decoded before the check
    expect((await app.inject({ url: '/admin/workers', headers: as('riverside-admin') })).statusCode).toBe(200);
    const orgs = (await app.inject({ url: '/admin/billing/orgs', headers: as('riverside-admin') })).json() as Array<{ id: string }>;
    expect(orgs.map((o) => o.id)).toEqual(['riverside']);
    expect((await app.inject({ url: '/admin/billing/orgs/riverside/statement', headers: as('riverside-admin') })).statusCode).toBe(200);
    for (const url of ['statement', 'usage', 'prices', 'ledger.csv']) {
      expect((await app.inject({ url: `/admin/billing/orgs/bayview/${url}`, headers: as('riverside-admin') })).statusCode).toBe(403);
    }
    const put = { method: 'PUT' as const, url: '/admin/billing/orgs/bayview/prices/SEAT-ACTIVE', payload: { unitMicros: 0, per: 1, rounding: 'exact' } };
    expect((await app.inject({ ...put, headers: as('riverside-admin') })).statusCode).toBe(403);
    const people = (await app.inject({ url: '/admin/operators', headers: as('riverside-admin') })).json() as Array<{ orgId: string }>;
    expect(new Set(people.map((p) => p.orgId))).toEqual(new Set(['riverside']));
    const disable = (id: string) => app.inject({ method: 'PATCH', url: `/admin/operators/${id}`, headers: as('riverside-admin'), payload: { disabled: true } });
    expect((await disable('bayview-ops')).statusCode).toBe(404); // another org's account does not exist
    expect((await disable('riverside-admin')).statusCode).toBe(403); // nor can an admin lock themselves out
  });

  it("the first request of a month counts the account's active seat, once", async () => {
    await app.inject({ url: '/api/me', headers: as('bayview-ops') });
    await app.inject({ url: '/api/calls', headers: as('bayview-ops') });
    const { rows } = await store.pool.query("SELECT count(*)::int n FROM usage_events WHERE item_code = 'SEAT-ACTIVE' AND operator_id = 'bayview-ops'");
    expect(rows[0].n).toBe(1);
  });
});
