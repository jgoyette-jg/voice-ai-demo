/**
 * Access per org (docs/decisions.md, 21): who is asking (the desk's sign-in), and that everything an
 * operator sees or changes is their own org's.
 */
import { BUILT_IN } from '@desk/packs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type IdentityProvider, sessionProvider, Unauthenticated } from '../src/access.ts';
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

describe('the desk sign-in (sessions)', () => {
  const sessions = () => sessionProvider(store.pool, 'test-secret');

  it("resolves to the account's org and role, read fresh", async () => {
    const p = await sessions().resolve(req({ authorization: `Bearer ${sessions().issue('bayview-admin')}` }));
    expect(p).toEqual({ operatorId: 'bayview-admin', orgId: 'bayview', role: 'admin', via: 'session' });
    const viaCookie = await sessions().resolve(req({ cookie: `other=1; desk_session=${sessions().issue('ana')}` }));
    expect(viaCookie).toMatchObject({ operatorId: 'ana', orgId: 'riverside', role: 'operator' });
  });

  it('no credentials is no principal; a tampered, expired or disabled one is refused', async () => {
    expect(await sessions().resolve(req({}))).toBeNull();
    const token = sessions().issue('ana');
    await expect(sessions().resolve(req({ authorization: `Bearer ${token.slice(0, -2)}xx` }))).rejects.toThrow(Unauthenticated);
    await expect(sessionProvider(store.pool, 'another-secret').resolve(req({ authorization: `Bearer ${token}` }))).rejects.toThrow(Unauthenticated);
    const old = sessions().issue('ana', Date.now() - 13 * 3600_000);
    await expect(sessions().resolve(req({ authorization: `Bearer ${old}` }))).rejects.toThrow(/expired/);
    await store.pool.query("INSERT INTO operators (id, org_id, name, disabled_at) VALUES ('gone', 'riverside', 'Gone', now())");
    await expect(sessions().resolve(req({ authorization: `Bearer ${sessions().issue('gone')}` }))).rejects.toThrow(/disabled/);
  });
});

describe('the API, per org', () => {
  let app: FastifyInstance;
  const sessions = sessionProvider({ query: (...a: Parameters<Store['pool']['query']>) => store.pool.query(...a) } as never, 'api-secret');
  const as = (operatorId: string) => ({ authorization: `Bearer ${sessions.issue(operatorId)}` });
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
    app = buildApp(desk, 'internal', { env: {}, identity: sessions });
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

  it('a new pack belongs to the org that published it', async () => {
    const body = BUILT_IN.claims!;
    expect((await app.inject({ method: 'POST', url: '/api/packs/claims-west', headers: as('bayview-admin'), payload: { body } })).statusCode).toBe(200);
    const { rows } = await store.pool.query("SELECT org_id FROM packs WHERE pack_id = 'claims-west'");
    expect(rows).toEqual([{ org_id: 'bayview' }]);
  });

  it('GET /api/me says who and which org', async () => {
    expect((await app.inject({ url: '/api/me', headers: as('bayview-admin') })).json()).toMatchObject({ operatorId: 'bayview-admin', orgId: 'bayview', role: 'admin', via: 'session' });
  });

  it('signing in sets an HttpOnly session cookie', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/operators/ana/sign-in', payload: {} });
    expect(r.statusCode).toBe(200);
    expect(String(r.headers['set-cookie'])).toMatch(/^desk_session=[^;]+; Path=\/; HttpOnly; SameSite=Strict/);
  });
});

describe('swapping the identity provider', () => {
  // What a later Auth0 or Descope provider looks like to the API: resolve() only, its own sign-in page.
  const external: IdentityProvider = {
    name: 'external',
    resolve: async (r) => (r.headers.authorization === 'Bearer ok' ? { operatorId: 'bayview-ops', orgId: 'bayview', role: 'operator', via: 'external' } : null),
  };
  let app: FastifyInstance;
  beforeAll(() => {
    const desk = new Desk(store, {} as LiveKit, Date.now, memoryLiveness(), memoryBus(), undefined, { store: new Packs(store.pool), packId: 'clinic' }, undefined, new Billing(store.pool));
    app = buildApp(desk, 'internal', { env: {}, identity: external });
  });

  it("the API scopes by whatever principal it returns, and the desk's account picker is off", async () => {
    expect((await app.inject({ url: '/api/me', headers: { authorization: 'Bearer ok' } })).json()).toMatchObject({ operatorId: 'bayview-ops', orgId: 'bayview', via: 'external' });
    expect((await app.inject({ url: '/api/calls' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/operators' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/operators/ana/sign-in', payload: {} })).statusCode).toBe(404);
  });
});
