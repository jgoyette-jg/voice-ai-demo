/**
 * Access per org (docs/decisions.md, 21): who is asking (the desk's sign-in, or an OIDC issuer such as
 * Auth0 or Descope), and that everything an operator sees or changes is their own org's.
 */
import { createSign, generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import { BUILT_IN } from '@desk/packs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Forbidden, oidcProvider, oidcWithSessions, sessionProvider, Unauthenticated } from '../src/access.ts';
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
    const old = sessions().issue('ana', 'session', Date.now() - 13 * 3600_000);
    await expect(sessions().resolve(req({ authorization: `Bearer ${old}` }))).rejects.toThrow(/expired/);
    await store.pool.query("INSERT INTO operators (id, org_id, name, disabled_at) VALUES ('gone', 'riverside', 'Gone', now())");
    await expect(sessions().resolve(req({ authorization: `Bearer ${sessions().issue('gone')}` }))).rejects.toThrow(/disabled/);
  });
});

describe('an OIDC issuer (Auth0, Descope, ...)', () => {
  const ISSUER = 'https://tenant.example-idp.com/';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'k1', alg: 'RS256', use: 'sig' };
  const fakeFetch = (async (url: string) => {
    const body = url.endsWith('/.well-known/openid-configuration') ? { jwks_uri: `${ISSUER}jwks` } : { keys: [jwk] };
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  const token = (claims: Record<string, unknown>, kid = 'k1', key = privateKey) => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = enc({ alg: 'RS256', typ: 'JWT', kid });
    const body = enc({ iss: ISSUER, aud: 'desk-api', exp: Math.floor(Date.now() / 1000) + 600, sub: 'auth0|123', org_id: 'org_bayview', ...claims });
    return `${head}.${body}.${createSign('RSA-SHA256').update(`${head}.${body}`).sign(key, 'base64url')}`;
  };
  const provider = () => oidcProvider(store.pool, { issuer: ISSUER, audience: 'desk-api', orgClaim: 'org_id', fetch: fakeFetch });
  const bearer = (t: string) => req({ authorization: `Bearer ${t}` });

  beforeAll(async () => {
    await store.pool.query("UPDATE orgs SET external_id = 'org_bayview' WHERE id = 'bayview'");
    await store.pool.query("INSERT INTO operator_identities (issuer, subject, operator_id) VALUES ($1, 'auth0|123', 'bayview-ops')", [ISSUER]);
  });

  it("maps the provider's person to our account, with our org and role", async () => {
    expect(await provider().resolve(bearer(token({})))).toEqual({ operatorId: 'bayview-ops', orgId: 'bayview', role: 'operator', via: ISSUER });
  });

  it('refuses tokens for another audience or issuer, expired, or not signed by the issuer', async () => {
    await expect(provider().resolve(bearer(token({ aud: 'someone-else' })))).rejects.toThrow(/audience/);
    await expect(provider().resolve(bearer(token({ iss: 'https://evil.example/' })))).rejects.toThrow(/issuer/);
    await expect(provider().resolve(bearer(token({ exp: Math.floor(Date.now() / 1000) - 120 })))).rejects.toThrow(/expired/);
    const forged = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    await expect(provider().resolve(bearer(token({}, 'k1', forged)))).rejects.toThrow(/signature/);
    await expect(provider().resolve(bearer(token({}, 'unknown-key')))).rejects.toThrow(Unauthenticated);
  });

  it("refuses a person with no account, and a token for another org's tenant", async () => {
    await expect(provider().resolve(bearer(token({ sub: 'auth0|nobody' })))).rejects.toThrow(Forbidden);
    await expect(provider().resolve(bearer(token({ org_id: 'org_riverside' })))).rejects.toThrow(/not this account's org/);
  });

  it('turns the desk sign-in off', () => expect(provider().localSignIn).toBe(false));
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

describe("exchanging the provider's token for a desk session", () => {
  const ISSUER = 'https://exchange.example-idp.com/';
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'x1', alg: 'RS256', use: 'sig' };
  const fakeFetch = (async (url: string) =>
    new Response(JSON.stringify(url.endsWith('/.well-known/openid-configuration') ? { jwks_uri: `${ISSUER}jwks` } : { keys: [jwk] }))) as unknown as typeof fetch;
  const token = (claims: Record<string, unknown> = {}) => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = enc({ alg: 'RS256', typ: 'JWT', kid: 'x1' });
    const body = enc({ iss: ISSUER, aud: 'desk-api', exp: Math.floor(Date.now() / 1000) + 600, sub: 'descope|77', tenant: 'T-riverside', ...claims });
    return `${head}.${body}.${createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey, 'base64url')}`;
  };
  let app: FastifyInstance;
  const cookieOf = (setCookie: unknown) => String(setCookie).split(';')[0]!;

  beforeAll(async () => {
    await store.pool.query("UPDATE orgs SET external_id = 'T-riverside' WHERE id = 'riverside'");
    await store.pool.query("INSERT INTO operator_identities (issuer, subject, operator_id) VALUES ($1, 'descope|77', 'riverside-admin')", [ISSUER]);
    const packs = new Packs(store.pool);
    const desk = new Desk(store, {} as LiveKit, Date.now, memoryLiveness(), memoryBus(), undefined, { store: packs, packId: 'clinic' }, undefined, new Billing(store.pool));
    const identity = oidcWithSessions(store.pool, { issuer: ISSUER, audience: 'desk-api', orgClaim: 'tenant', fetch: fakeFetch }, 'exchange-secret', 1800);
    app = buildApp(desk, 'internal', { env: {}, identity });
  });

  it('a valid token becomes an HttpOnly session cookie that lasts the configured time, and the cookie alone then works', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/exchange', headers: { authorization: `Bearer ${token()}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ operatorId: 'riverside-admin', orgId: 'riverside', role: 'admin', via: ISSUER, expiresIn: 1800 });
    expect(String(r.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict; Max-Age=1800/);
    const me = await app.inject({ url: '/api/me', headers: { cookie: cookieOf(r.headers['set-cookie']) } });
    expect(me.json()).toMatchObject({ operatorId: 'riverside-admin', orgId: 'riverside', via: ISSUER });
  });

  it("a bad token, another tenant's, or none is refused, and no cookie is set", async () => {
    const expired = await app.inject({ method: 'POST', url: '/api/auth/exchange', headers: { authorization: `Bearer ${token({ exp: 1 })}` } });
    expect(expired.statusCode).toBe(401);
    expect(expired.headers['set-cookie']).toBeUndefined();
    const tenant = await app.inject({ method: 'POST', url: '/api/auth/exchange', headers: { authorization: `Bearer ${token({ tenant: 'T-bayview' })}` } });
    expect(tenant.statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/exchange' })).statusCode).toBe(401);
  });

  it("scripts may still send the provider's token on each request instead", async () => {
    const r = await app.inject({ url: '/api/me', headers: { authorization: `Bearer ${token()}` } });
    expect(r.json()).toMatchObject({ operatorId: 'riverside-admin', via: ISSUER });
  });

  it("the desk's own account picker is off", async () => {
    expect((await app.inject({ url: '/api/operators' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/operators/ana/sign-in', payload: {} })).statusCode).toBe(404);
  });
});

