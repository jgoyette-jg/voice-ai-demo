import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { Desk } from '../src/desk.ts';
import type { LiveKit } from '../src/livekit.ts';
import { LIMITS } from '../src/reconcile.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

const TOKEN = 'test-internal-token';
let store: Store;
let drop: () => Promise<void>;
let app: FastifyInstance;
let desk: Desk;
let clock: number;
let dispatched: Array<{ room: string; callId: string; attempt: number }>;
let deleted: string[];
let callRooms: Awaited<ReturnType<LiveKit['callRooms']>> = [];
let intakeSent: string[] = [];
let world: { exists: boolean; callerPresent: boolean; operatorPresent: boolean } | undefined;

const fakeLiveKit: LiveKit = {
  url: 'wss://example.invalid',
  dispatchInterpreter: async (room, meta) => void dispatched.push({ room, ...meta }),
  operatorToken: async (room, operatorId) => `token:${room}:${operatorId}`,
  observe: async () => world,
  deleteRoom: async (room) => void deleted.push(room),
  callRooms: async () => callRooms,
  dispatchIntake: async (room, meta) => void intakeSent.push(meta ? `${room}#${meta.callId}` : room),
};

beforeAll(async () => ({ store, drop } = await testStore()));
afterAll(async () => drop());
beforeEach(() => {
  clock = Date.now();
  dispatched = [];
  deleted = [];
  callRooms = [];
  intakeSent = [];
  world = { exists: true, callerPresent: true, operatorPresent: true };
  desk = new Desk(store, fakeLiveKit, () => clock);
  app = buildApp(desk, TOKEN);
  void desk.start();
});

const internal = (url: string, payload: object) =>
  app.inject({ method: 'POST', url, payload, headers: { 'x-internal-token': TOKEN } });
const claim = (id: string, operatorId: string) => app.inject({ method: 'POST', url: `/api/calls/${id}/claim`, payload: { operatorId } });

/** An inbound call the intake has answered and offered, as it reaches the desk. */
async function offeredCall(): Promise<string> {
  const room = `call-test-${Math.random().toString(36).slice(2)}`;
  const { id } = (await internal('/internal/calls', { room })).json();
  await internal(`/internal/calls/${id}/events`, { eventId: 'ai-joined', type: 'ai_joined' });
  await internal(`/internal/calls/${id}/events`, {
    eventId: 'person-requested',
    type: 'person_requested',
    brief: { reason: 'Refill question', language: 'es', facts: [], openQuestions: [] },
  });
  return id;
}

it('worker routes refuse a missing or wrong token', async () => {
  expect((await app.inject({ method: 'POST', url: '/internal/calls', payload: { room: 'x' } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/internal/calls', payload: { room: 'x' }, headers: { 'x-internal-token': 'nope' } })).statusCode).toBe(401);
});

it('registering the same room twice gives the same call', async () => {
  const a = (await internal('/internal/calls', { room: 'call-same' })).json();
  const b = (await internal('/internal/calls', { room: 'call-same' })).json();
  expect(a.id).toBe(b.id);
});

it('two operators claim at once: one gets a token, the other a 409, and one interpreter is sent', async () => {
  const id = await offeredCall();
  const [a, b] = await Promise.all([claim(id, 'ana'), claim(id, 'ben')]);
  const codes = [a.statusCode, b.statusCode].sort();
  expect(codes).toEqual([200, 409]);
  const winner = a.statusCode === 200 ? a.json() : b.json();
  expect(winner.token).toMatch(/^token:call-test-/);
  expect(winner.call.state).toBe('bridging');
  expect(dispatched).toEqual([{ room: expect.any(String), callId: id, attempt: 1, language: 'es' }]);
});

it('the same operator claiming again gets a new token and no second interpreter', async () => {
  const id = await offeredCall();
  expect((await claim(id, 'ana')).statusCode).toBe(200);
  const again = await claim(id, 'ana');
  expect(again.statusCode).toBe(200);
  expect(again.json().token).toBeDefined();
  expect(dispatched).toHaveLength(1);
});

it('a call that is not offered cannot be claimed', async () => {
  const { id } = (await internal('/internal/calls', { room: 'call-not-offered' })).json();
  expect((await claim(id, 'ana')).statusCode).toBe(409);
});

it('only the current interpreter is told to stay', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1 })).json()).toEqual({ stay: true });
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 7 })).json()).toEqual({ stay: false });
});

it('a dead interpreter is replaced, and the old one is fenced off if it comes back', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1 });
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  expect((await store.get(id)).state).toBe('live');

  clock += LIMITS.beatMs + 1; // interpreter 1 goes quiet
  await desk.reconcile(); // live -> degraded
  await desk.reconcile(); // degraded -> ask for interpreter 2
  expect(dispatched.map((d) => d.attempt)).toEqual([1, 2]);
  expect((await store.get(id)).bridgeAttempt).toBe(2);

  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1 })).json()).toEqual({ stay: false });
  // A late "ready" from the dead interpreter is refused by the state machine.
  expect((await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1b', type: 'bridge_ready', attempt: 1 })).json().status).toBe('rejected');
  expect((await internal(`/internal/calls/${id}/events`, { eventId: 'ready-2', type: 'bridge_ready', attempt: 2 })).json().state).toBe('live');

  await desk.reconcile();
  expect(dispatched).toHaveLength(2); // no third interpreter while 2 is fresh
});

it('the intake is told to leave once the call is live', async () => {
  const id = await offeredCall();
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'intake' })).json()).toMatchObject({ stay: true });
  await claim(id, 'ana');
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'intake' })).json()).toMatchObject({ stay: false });
});

it('the caller leaving ends the call and the API deletes the room', async () => {
  const id = await offeredCall();
  const { room } = await store.get(id);
  clock += LIMITS.roomGraceMs + 1;
  world = { exists: true, callerPresent: false, operatorPresent: false };
  await desk.reconcile();
  expect((await store.get(id)).state).toBe('ended');
  expect(deleted).toContain(room);
});

it('when LiveKit cannot be asked, nothing is ended', async () => {
  const id = await offeredCall();
  clock += LIMITS.roomGraceMs + 1;
  world = undefined;
  await desk.reconcile();
  expect((await store.get(id)).state).toBe('offered');
});

it('worker events are validated', async () => {
  const id = await offeredCall();
  expect((await internal(`/internal/calls/${id}/events`, { eventId: 'x', type: 'bridge_ready', attempt: 'one' })).statusCode).toBe(400);
  expect((await internal(`/internal/calls/${id}/events`, { type: 'hangup' })).statusCode).toBe(400);
});

it('a call room nobody answered gets the intake again; a registered one does not', async () => {
  const id = await offeredCall();
  const { room } = await store.get(id);
  callRooms = [
    { name: 'call-orphan', createdAt: clock - 10_000, hasCaller: true, hasAgent: false },
    { name: room, createdAt: clock - 10_000, hasCaller: true, hasAgent: false },
  ];
  await desk.answerUnanswered();
  await desk.answerUnanswered(); // too soon to retry
  expect(intakeSent).toEqual(['call-orphan']);
});

it('a call returned to the queue after the intake left gets an intake that resumes it', async () => {
  const id = await offeredCall();
  const { room } = await store.get(id);
  await claim(id, 'ana');
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'intake' })).json()).toMatchObject({ stay: false }); // intake leaves
  await internal(`/api/calls/${id}/release`, { operatorId: 'ana' }); // operator hands it back
  expect((await store.get(id)).state).toBe('offered');
  await desk.reconcile(); // starts watching
  clock += LIMITS.beatMs + 1;
  await desk.reconcile();
  // Other tests leave calls in the queue too; only this one matters here.
  const mine = () => intakeSent.filter((s) => s.startsWith(room));
  expect(mine()).toEqual([`${room}#${id}`]);
  await desk.reconcile(); // asked recently: not again
  expect(mine()).toHaveLength(1);
});

it('the intake learns the call state and language from its heartbeat; tool calls are audited', async () => {
  const id = await offeredCall();
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'intake' })).json()).toEqual({ stay: true, state: 'offered', language: 'es' });
  const r = await internal(`/internal/calls/${id}/tool-calls`, { tool: 'request_person', argNames: ['reason', 'facts'], ok: false, reason: 'already offered', durationMs: 3.2 });
  expect(r.statusCode).toBe(200);
  const { rows } = await store.pool.query('SELECT tool, arg_names, ok, reason FROM tool_calls WHERE call_id = $1', [id]);
  expect(rows).toEqual([{ tool: 'request_person', arg_names: ['reason', 'facts'], ok: false, reason: 'already offered' }]);
});

it('an interpreter gets the caller language with its dispatch, and its stage timings are stored', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  expect(dispatched.at(-1)).toMatchObject({ callId: id, attempt: 1, language: 'es' });
  const r = await internal(`/internal/calls/${id}/stages`, { direction: 'caller', stt: 250, llm: 210, tts: 180, total: 900 });
  expect(r.statusCode).toBe(200);
  const { rows } = await store.pool.query('SELECT stage, ms FROM stage_metrics WHERE call_id = $1 ORDER BY stage', [id]);
  expect(rows).toEqual([
    { stage: 'llm', ms: 210 },
    { stage: 'stt', ms: 250 },
    { stage: 'total', ms: 900 },
    { stage: 'tts', ms: 180 },
  ]);
});
