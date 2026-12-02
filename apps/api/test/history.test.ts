/**
 * The read side for the redesigned screens (docs/ui-spec.json, newApi): history, the call record, callbacks,
 * outbound job detail, config and the admin routes. Plus the claim and hangup fixes.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { memoryInference } from '../src/inference.ts';
import { Desk } from '../src/desk.ts';
import type { LiveKit } from '../src/livekit.ts';
import { Outbound } from '../src/outbound.ts';
import { type Liveness, memoryBus, memoryLiveness } from '../src/shared.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

const TOKEN = 'test-internal-token';
const ADMIN = 'test-admin-token';
// Fictional (555-01xx is reserved for fiction). 15:00 UTC in November is 10:00 in New York.
const PHONE = '+12125550142';
const OPEN = new Date('2026-11-26T15:00:00Z').getTime();

let store: Store;
let drop: () => Promise<void>;
let app: FastifyInstance;
let desk: Desk;
let liveness: Liveness;
let clock: number;
let dispatched: Array<{ callId: string; attempt: number }>;

const fakeLiveKit: LiveKit = {
  url: 'wss://example.invalid',
  dispatchInterpreter: async (_room, meta) => void dispatched.push(meta),
  operatorToken: async (room, operatorId) => `token:${room}:${operatorId}`,
  observe: async () => ({ exists: true, callerPresent: true, operatorPresent: true, interpreters: [] }),
  deleteRoom: async () => {},
  removeParticipant: async () => {},
  callRooms: async () => [{ name: 'call-nobody-answered', createdAt: 0, hasCaller: true, hasAgent: false }],
  dispatchIntake: async () => {},
};

const build = (env: NodeJS.ProcessEnv = { ADMIN_TOKEN: ADMIN }) => buildApp(desk, TOKEN, { env });

beforeAll(async () => ({ store, drop } = await testStore()));
afterAll(async () => drop());
beforeEach(() => {
  clock = OPEN;
  dispatched = [];
  liveness = memoryLiveness();
  desk = new Desk(store, fakeLiveKit, () => clock, liveness, memoryBus(), { queue: new Outbound(store.pool), allowlist: new Set([PHONE]) });
  app = build();
});

const internal = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: { 'x-internal-token': TOKEN } });
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });
const event = (id: string, eventId: string, body: object) => internal(`/internal/calls/${id}/events`, { eventId, ...body });

async function offeredCall(language = 'es'): Promise<string> {
  const { id } = (await internal('/internal/calls', { room: `call-h-${Math.random().toString(36).slice(2)}` })).json();
  await event(id, 'ai-joined', { type: 'ai_joined' });
  await event(id, 'person-requested', { type: 'person_requested', brief: { reason: 'Refill question', language, facts: ['takes metformin 500 mg'], openQuestions: [] } });
  return id;
}

describe('the call summary', () => {
  it('carries the offer, the attempts and, once ended, when and how long', async () => {
    const id = await offeredCall();
    const open = (await get(`/api/calls/${id}`)).json();
    expect(open).toMatchObject({ id, state: 'offered', lastAttempt: 0, offerRound: 1, offeredAt: new Date(OPEN).toISOString(), outbound: null, endedAt: null, durationMs: null });
    expect(open.version).toBeGreaterThan(0);
    clock += 90_000;
    await event(id, 'hangup', { type: 'hangup', reason: 'caller' });
    const ended = (await get(`/api/calls/${id}`)).json();
    expect(ended).toMatchObject({ state: 'ended', endReason: 'caller', endedAt: new Date(OPEN + 90_000).toISOString() });
    expect(ended.durationMs).toBeGreaterThan(0);
  });

  it('a call that does not exist is a 404, whatever the id looks like', async () => {
    expect((await get('/api/calls/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await get('/api/calls/not-a-uuid')).statusCode).toBe(404);
    expect((await get('/api/calls/not-a-uuid/events')).statusCode).toBe(404);
  });
});

describe('claim and hangup', () => {
  it('an operator who released a call can claim it again, and a new interpreter is sent', async () => {
    const id = await offeredCall();
    expect((await post(`/api/calls/${id}/claim`, { operatorId: 'ana' })).statusCode).toBe(200);
    expect((await post(`/api/calls/${id}/release`, { operatorId: 'ana' })).statusCode).toBe(200);
    const again = await post(`/api/calls/${id}/claim`, { operatorId: 'ana' });
    expect(again.statusCode).toBe(200);
    expect(again.json().call).toMatchObject({ state: 'bridging', operatorId: 'ana', bridgeAttempt: 2 });
    expect(dispatched.filter((d) => d.callId === id).map((d) => d.attempt)).toEqual([1, 2]);
  });

  it('a claim that repeats an earlier accepted claim id, after a release, is a conflict, not a token', async () => {
    const id = await offeredCall();
    // An earlier accepted claim, released before any interpreter was requested: the next claim has the same id.
    await event(id, 'claim-ana-1-0', { type: 'claimed', operatorId: 'ana' });
    await post(`/api/calls/${id}/release`, { operatorId: 'ana' });
    expect((await store.get(id)).state).toBe('offered');
    const again = await post(`/api/calls/${id}/claim`, { operatorId: 'ana' });
    expect(again.statusCode).toBe(409);
    expect(again.json().token).toBeUndefined();
  });

  it('nobody can end a call another operator holds; the holder can, and is recorded', async () => {
    const id = await offeredCall();
    await post(`/api/calls/${id}/claim`, { operatorId: 'ana' });
    const theirs = await post(`/api/calls/${id}/hangup`, { operatorId: 'ben' });
    expect(theirs.statusCode).toBe(409);
    expect(theirs.json()).toEqual({ error: 'you do not hold this call' });
    expect((await store.get(id)).state).toBe('bridging');
    expect((await post(`/api/calls/${id}/hangup`, { operatorId: 'ana' })).json()).toEqual({ ok: true });
    const events = (await get(`/api/calls/${id}/events`)).json() as Array<{ type: string; accepted: boolean; fields: object }>;
    expect(events.filter((e) => e.type === 'hangup')).toEqual([
      expect.objectContaining({ accepted: false, fields: { reason: 'operator', operatorId: 'ben' } }),
      expect.objectContaining({ accepted: true, fields: { reason: 'operator', operatorId: 'ana' } }),
    ]);
    // Ending an ended call is fine.
    expect((await post(`/api/calls/${id}/hangup`, { operatorId: 'ana' })).statusCode).toBe(200);
  });
});

describe('history', () => {
  it('no query is still the open calls, as an array; any query is a page', async () => {
    expect(Array.isArray((await get('/api/calls')).json())).toBe(true);
    const page = (await get('/api/calls?include=ended')).json();
    expect(page).toEqual({ calls: expect.any(Array), nextCursor: null });
  });

  it('pages through every call exactly once, newest first, with filters', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      clock += 1000;
      const id = await offeredCall();
      await post(`/api/calls/${id}/claim`, { operatorId: 'pager' });
      await post(`/api/calls/${id}/hangup`, { operatorId: 'pager' });
      ids.push(id);
    }
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page = (await get(`/api/calls?include=ended&operatorId=pager&endReason=operator&state=&limit=2${cursor ? `&cursor=${cursor}` : ''}`)).json() as { calls: Array<{ id: string }>; nextCursor: string | null };
      expect(page.calls.length).toBeLessThanOrEqual(2);
      seen.push(...page.calls.map((c) => c.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([...ids].reverse());
    expect((await get('/api/calls?include=ended&operatorId=pager&direction=outbound')).json().calls).toEqual([]);
    // Without include=ended, the ended calls are left out.
    expect((await get('/api/calls?operatorId=pager')).json().calls).toEqual([]);
    expect((await get('/api/calls?include=ended&cursor=garbage')).statusCode).toBe(400);
  });
});

describe('the call record', () => {
  it('a timeline without raw event ids, with the phone cut to four digits and health details on request', async () => {
    const id = await offeredCall();
    await event(id, 'offer-expired', { type: 'offer_expired' });
    await event(id, 'callback-12125550142', { type: 'callback_requested', phone: '12125550142', when: 'mañana por la tarde' });
    const body = (await get(`/api/calls/${id}/events`)).body;
    expect(body).not.toContain('5550142');
    expect(body).not.toContain('callback-1');
    expect(body).not.toContain('metformin');
    const events = JSON.parse(body) as Array<{ seq: number; displayId: string; type: string; fields: Record<string, unknown>; hasDetail: boolean }>;
    const cb = events.find((e) => e.type === 'callback_requested')!;
    expect(cb).toMatchObject({ displayId: `callback_requested-${cb.seq}`, hasDetail: true, fields: { when: 'mañana por la tarde', phoneLast4: '0142' } });
    expect(events.find((e) => e.type === 'person_requested')).toMatchObject({ fields: {}, hasDetail: true });
    const detailed = (await get(`/api/calls/${id}/events?detail=1`)).body;
    expect(detailed).toContain('metformin');
    expect(detailed).not.toContain('5550142');
  });

  it('tool calls and stage timings, with medians and the 95th percentile per direction', async () => {
    const id = await offeredCall();
    await internal(`/internal/calls/${id}/tool-calls`, { tool: 'request_person', argNames: ['reason', 'facts'], ok: true, durationMs: 4 });
    for (const total of [800, 900, 1000]) await internal(`/internal/calls/${id}/stages`, { direction: 'caller', stt: 200, total });
    expect((await get(`/api/calls/${id}/tool-calls`)).json()).toEqual([{ tool: 'request_person', argNames: ['reason', 'facts'], ok: true, reason: null, durationMs: 4, recordedAt: expect.any(String) }]);
    const stages = (await get(`/api/calls/${id}/stages`)).json();
    expect(stages.rows).toHaveLength(6);
    expect(stages.medians.caller).toEqual({ stt: 200, commit: null, llm: null, tts: null, queue: null, total: 900 });
    expect(stages.p95.caller.total).toBe(990);
    expect(stages.medians.operator.total).toBeNull();
  });

  it('keeps the transcript: finished lines in order, never interim ones', async () => {
    const id = await offeredCall();
    const line = (captionId: string, kind: string, language: string, text: string) =>
      internal(`/internal/calls/${id}/transcript`, { captionId, speaker: 'caller', kind, language, text });
    await line('1:1', 'source', 'es', 'Tomo 20 miligramos.');
    await line('1:1', 'translation', 'en', 'I take 20 milligrams.');
    expect((await line('1:0', 'interim', 'es', 'Tomo')).statusCode).toBe(400);
    const lines = (await get(`/api/calls/${id}/transcript`)).json();
    expect(lines).toEqual([
      { captionId: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Tomo 20 miligramos.', voice: null, recordedAt: expect.any(String) },
      { captionId: '1:1', speaker: 'caller', kind: 'translation', language: 'en', text: 'I take 20 milligrams.', voice: null, recordedAt: expect.any(String) },
    ]);
    expect((await get('/api/calls/not-a-call/transcript')).statusCode).toBe(404);
  });

  it("keeps the conversation with the AI intake: the AI's turns and the caller's", async () => {
    const id = await offeredCall();
    const turn = (n: number, speaker: string, text: string) =>
      internal(`/internal/calls/${id}/transcript`, { captionId: `intake:AJ_test:${n}`, speaker, kind: 'source', language: 'es', text });
    expect((await turn(1, 'ai', 'Hola, gracias por llamar.')).statusCode).toBe(200);
    expect((await turn(2, 'caller', 'Necesito una cita.')).statusCode).toBe(200);
    expect((await turn(3, 'robot', 'x')).statusCode).toBe(400);
    const lines = (await get(`/api/calls/${id}/transcript`)).json() as Array<{ speaker: string; text: string }>;
    expect(lines.map((l) => `${l.speaker}: ${l.text}`)).toEqual(['ai: Hola, gracias por llamar.', 'caller: Necesito una cita.']);
  });
});

describe('transcript retention', () => {
  const DAY = 86_400_000;
  async function endedCallWithLines(n: number): Promise<string> {
    const id = await offeredCall();
    for (let i = 1; i <= n; i++) await internal(`/internal/calls/${id}/transcript`, { captionId: `1:${i}`, speaker: 'caller', kind: 'source', language: 'es', text: `Línea ${i}.` });
    await event(id, 'hangup', { type: 'hangup', reason: 'caller' });
    return id;
  }
  const lines = async (id: string) => (await get(`/api/calls/${id}/transcript`)).json().length;
  const access = async (id: string) => (await get(`/api/calls/${id}/transcript/access`)).json().map((a: { actor: string; action: string; lines: number }) => `${a.actor} ${a.action} ${a.lines}`);

  it('keeps an ended call\'s transcript 30 days by default, then deletes it and logs the expiry', async () => {
    const id = await endedCallWithLines(2);
    clock = OPEN + 30 * DAY - 1000;
    await desk.expireTranscripts();
    expect(await lines(id)).toBe(2);
    clock = OPEN + 30 * DAY + 1000;
    await desk.expireTranscripts();
    expect(await lines(id)).toBe(0);
    // Two reads by the tests (no identity here: 'internal'), and the expiry. Never the text.
    expect(await access(id)).toEqual(['internal read 2', 'retention expired 2', 'internal read 0']);
  });

  it('follows the org\'s own retention, and never touches a call still open', async () => {
    await store.pool.query("INSERT INTO orgs (id, name) VALUES ('retention-test', 'Retention test') ON CONFLICT DO NOTHING");
    await store.pool.query("UPDATE orgs SET transcript_retention_days = 7 WHERE id = 'retention-test'");
    const ended = await endedCallWithLines(1);
    const open = await offeredCall();
    await internal(`/internal/calls/${open}/transcript`, { captionId: '1:1', speaker: 'caller', kind: 'source', language: 'es', text: 'Hola.' });
    await store.pool.query("UPDATE calls SET org_id = 'retention-test' WHERE id = ANY($1)", [[ended, open]]);
    clock = OPEN + 8 * DAY;
    await desk.expireTranscripts();
    expect(await lines(ended)).toBe(0);
    expect(await lines(open)).toBe(1);
  });

  it('an admin deletes a transcript on request; the deletion is logged', async () => {
    const id = await endedCallWithLines(3);
    const r = await app.inject({ method: 'DELETE', url: `/api/calls/${id}/transcript` });
    expect(r.json()).toEqual({ deleted: 3 });
    expect(await lines(id)).toBe(0);
    expect(await access(id)).toEqual(['internal deleted 3', 'internal read 0']);
  });
});

describe('callbacks', () => {
  it('lists requests with the last four digits only, and staff mark them done and open again', async () => {
    const id = await offeredCall();
    await event(id, 'offer-expired', { type: 'offer_expired' });
    await event(id, 'callback-12125550142', { type: 'callback_requested', phone: '12125550142', when: 'tomorrow morning' });
    const res = await get('/api/callbacks?status=open');
    expect(res.body).not.toContain('5550142');
    const mine = (res.json() as Array<{ callId: string; seq: number }>).find((c) => c.callId === id)!;
    expect(mine).toMatchObject({ when: 'tomorrow morning', language: 'es', phoneLast4: '0142', status: 'open', doneAt: null });
    const done = (await app.inject({ method: 'PATCH', url: `/api/callbacks/${mine.seq}`, payload: { status: 'done' } })).json();
    expect(done).toEqual({ status: 'done', doneAt: expect.any(String) });
    expect((await get('/api/callbacks?status=open')).json().map((c: { seq: number }) => c.seq)).not.toContain(mine.seq);
    expect((await get('/api/callbacks?status=done')).json().map((c: { seq: number }) => c.seq)).toContain(mine.seq);
    expect((await app.inject({ method: 'PATCH', url: `/api/callbacks/${mine.seq}`, payload: { status: 'open' } })).json()).toEqual({ status: 'open', doneAt: null });
    expect((await app.inject({ method: 'PATCH', url: '/api/callbacks/999999999', payload: { status: 'done' } })).statusCode).toBe(404);
  });
});

describe('outbound', () => {
  it('a job shows why it waits, the gate rule by rule, and the calls it placed, never the phone', async () => {
    const { jobId } = (await post('/api/outbound', { label: 'Test patient', phone: PHONE, language: 'es', usState: 'NY', consent: true, reason: 'lab_results_ready' })).json();
    const queued = (await get('/api/outbound')).json().find((j: { id: string }) => j.id === jobId);
    expect(queued).toMatchObject({ reason: 'lab_results_ready', language: 'es', usState: 'NY', maxAttempts: 3, dialedAt: null, statusCode: 'due' });
    await desk.dialDue();
    const res = await get(`/api/outbound/${jobId}`);
    expect(res.body).not.toContain('5550142');
    const job = res.json();
    expect(job).toMatchObject({ id: jobId, status: 'calling', statusCode: 'calling', gate: { allowlist: 'pass', dnc: 'pass', consent: 'pass', timezone: 'pass', window: 'pass' } });
    expect(job.calls).toHaveLength(1);
    expect(job.calls[0].outbound).toEqual({ jobId, label: 'Test patient', reason: 'lab_results_ready', language: 'es', attempt: 1, maxAttempts: 3 });
    // The call it placed says so in its own summary too.
    expect((await get(`/api/calls/${job.calls[0].id}`)).json().outbound).toMatchObject({ jobId, attempt: 1 });
    // Unanswered: a retry is scheduled.
    await internal(`/internal/calls/${job.calls[0].id}/outcome`, { outcome: 'no_answer' });
    expect((await get(`/api/outbound/${jobId}`)).json()).toMatchObject({ status: 'queued', statusCode: 'retry_scheduled', outcome: 'no_answer' });
    expect((await get('/api/outbound/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('a job refused for who it calls shows which rule, and the ones after it unchecked', async () => {
    const { jobId } = (await post('/api/outbound', { label: 'Refused', phone: PHONE, language: 'en', usState: 'NY', consent: true, doNotCall: true, reason: 'appointment_reminder' })).json();
    await desk.dialDue();
    expect((await get(`/api/outbound/${jobId}`)).json()).toMatchObject({
      statusCode: 'blocked',
      gate: { allowlist: 'pass', dnc: 'block', consent: 'unchecked', timezone: 'unchecked', window: 'unchecked' },
      calls: [],
    });
  });
});

describe('config', () => {
  it('reports what this deployment can do, with no secret values', async () => {
    app = build({ ADMIN_TOKEN: ADMIN, DIAL_ALLOWLIST: `${PHONE}, +12125550143`, SIM_DIAL: '1', WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com', SECRETS_KEY: 'c2VjcmV0' });
    const res = await get('/api/config');
    expect(res.json()).toEqual({
      deskPack: 'clinic',
      simDial: true,
      outboundConfigured: true,
      allowlistCount: 2,
      webhookHosts: ['hooks.example.com'],
      secretsStoreReady: false, // this desk has no Secrets store, whatever the environment says
      features: { history: true, callbacks: true, ops: true },
      recorder: false, // CALL_RECORDER is off unless set to 1
      inference: null, // nobody has reported a refusal
    });
    expect(res.body).not.toContain(ADMIN);
    expect(res.body).not.toContain('5550142');
    app = build({});
    expect((await get('/api/config')).json().features.ops).toBe(false);
  });
});

describe('admin', () => {
  const admin = (method: 'GET' | 'POST', url: string, token = ADMIN) => app.inject({ method, url, headers: { 'x-admin-token': token } });

  it('is off without ADMIN_TOKEN, and refuses a wrong token', async () => {
    app = build({});
    const off = await admin('GET', '/admin/health');
    expect(off.statusCode).toBe(503);
    expect(off.json().error).toMatch(/ADMIN_TOKEN/);
    app = build();
    expect((await admin('GET', '/admin/health', 'nope')).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/workers' })).statusCode).toBe(401);
  });

  it('a percent-encoded path does not get past the token checks', async () => {
    for (const url of ['/%61dmin/health', '/%61dmin/workers', '/admin%2Fhealth']) {
      expect([401, 404]).toContain((await app.inject({ method: 'GET', url })).statusCode);
    }
    for (const url of ['/%69nternal/secrets/x', '/%69nternal/calls']) {
      const res = await app.inject({ method: url.endsWith('calls') ? 'POST' : 'GET', url, payload: url.endsWith('calls') ? { room: 'x' } : undefined });
      expect([401, 404]).toContain(res.statusCode);
    }
    expect((await app.inject({ method: 'GET', url: '/%61dmin/health' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/%69nternal/secrets/x' })).statusCode).toBe(401);
  });

  it('health: services and counts only', async () => {
    await offeredCall();
    const h = (await admin('GET', '/admin/health')).json();
    expect(h).toMatchObject({
      ok: true,
      services: { postgres: { status: 'up' }, redis: { status: 'up' }, livekit: { status: 'up', rooms: 1 }, telemetry: { status: 'off' } },
      unansweredRooms: 1,
    });
    expect(h.calls.byState.offered).toBeGreaterThan(0);
  });

  it('preflight: presence only, never a value', async () => {
    app = build({ ADMIN_TOKEN: ADMIN, SIM_DIAL: '1', LIVEKIT_API_SECRET: 'super-secret-value' });
    const res = await admin('POST', '/admin/preflight');
    expect(res.body).not.toContain('super-secret-value');
    expect(res.body).not.toContain(ADMIN);
    const p = res.json();
    expect(p.ok).toBe(false); // SIM_DIAL blocks a real demo
    expect(p.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SIM_DIAL', status: 'block' }),
      expect.objectContaining({ name: 'LIVEKIT_API_SECRET', status: 'ok', message: 'LIVEKIT_API_SECRET set' }),
      expect.objectContaining({ name: 'postgres', status: 'ok' }),
    ]));
  });

  it('workers from their own reports and heartbeats; a drain', async () => {
    const id = await offeredCall();
    await post(`/api/calls/${id}/claim`, { operatorId: 'ana' });
    await app.inject({ method: 'GET', url: '/internal/workers/AW_1?role=interpreter&slots=4&load=0.25', headers: { 'x-internal-token': TOKEN } });
    await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1, workerId: 'AW_1' });
    const workers = (await admin('GET', '/admin/workers')).json();
    expect(workers).toEqual([{ id: 'AW_1', role: 'interpreter', slots: 4, load: 0.25, drainingSince: null, reportedAt: expect.any(String), calls: [{ callId: id, attempt: 1, role: 'interpreter' }] }]);
    const drained = (await admin('POST', '/admin/workers/AW_1/drain')).json();
    expect(drained).toEqual({ workerId: 'AW_1', drainingSince: new Date(clock).toISOString() });
    expect((await admin('GET', '/admin/workers')).json()[0].drainingSince).toBe(drained.drainingSince);
  });
});

describe('whether models answer (inference)', () => {
  const report = (app: FastifyInstance, payload: Record<string, unknown>, token = TOKEN) => app.inject({ method: 'POST', url: '/internal/inference', payload, headers: { 'x-internal-token': token } });
  const config = async (app: FastifyInstance) => (await app.inject({ method: 'GET', url: '/api/config' })).json().inference;

  it('a worker refusal shows on the public config and admin health, and preflight clears it', async () => {
    const app = buildApp(desk, TOKEN, { env: { ADMIN_TOKEN: ADMIN }, inference: memoryInference() });
    expect(await config(app)).toBeNull();
    expect((await report(app, { status: 'credits_exhausted', source: 'worker', detail: 'MaxGatewayCredits: monthly credits used' })).statusCode).toBe(200);
    expect(await config(app)).toMatchObject({ status: 'credits_exhausted', source: 'worker', detail: 'MaxGatewayCredits: monthly credits used' });
    const health = (await app.inject({ method: 'GET', url: '/admin/health', headers: { 'x-admin-token': ADMIN } })).json();
    expect(health.inference).toMatchObject({ status: 'credits_exhausted', lastResult: 'MaxGatewayCredits: monthly credits used' });
    await report(app, { status: 'ok', source: 'preflight' });
    expect(await config(app)).toBeNull();
  });

  it('only workers can report, and a report expires on its own', async () => {
    let t = 0;
    const app = buildApp(desk, TOKEN, { inference: memoryInference(1000, () => t) });
    expect((await report(app, { status: 'credits_exhausted', source: 'worker' }, 'nope')).statusCode).toBe(401);
    expect((await report(app, { status: 'nonsense', source: 'worker' })).statusCode).toBe(400);
    await report(app, { status: 'credits_exhausted', source: 'worker' });
    expect(await config(app)).not.toBeNull();
    t = 1000;
    expect(await config(app)).toBeNull();
  });
});
