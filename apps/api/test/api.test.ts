import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, describe } from 'vitest';
import { buildApp } from '../src/app.ts';
import { Desk, DRAIN_SETTLE_MS } from '../src/desk.ts';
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
let world: { exists: boolean; callerPresent: boolean; operatorPresent: boolean; interpreters: Array<{ identity: string; attempt: number }> } | undefined;
let evicted: Array<{ room: string; identity: string }> = [];

const fakeLiveKit: LiveKit = {
  url: 'wss://example.invalid',
  dispatchInterpreter: async (room, meta) => void dispatched.push({ room, ...meta }),
  operatorToken: async (room, operatorId, opts) => `token:${room}:${operatorId}${opts?.tablet ? ':tablet' : ''}`,
  observe: async () => world,
  deleteRoom: async (room) => void deleted.push(room),
  removeParticipant: async (room, identity) => void evicted.push({ room, identity }),
  callRooms: async () => callRooms,
  dispatchIntake: async (room, meta) => void intakeSent.push(meta ? `${room}#${meta.callId}${meta.state ? `@${meta.state}` : ''}` : room),
};

beforeAll(async () => ({ store, drop } = await testStore()));
afterAll(async () => drop());
beforeEach(() => {
  clock = Date.now();
  dispatched = [];
  deleted = [];
  callRooms = [];
  intakeSent = [];
  world = { exists: true, callerPresent: true, operatorPresent: true, interpreters: [] };
  evicted = [];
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
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1 })).json()).toMatchObject({ stay: true });
  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 7 })).json()).toMatchObject({ stay: false });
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

  expect((await internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1 })).json()).toMatchObject({ stay: false });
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
  world = { exists: true, callerPresent: false, operatorPresent: false, interpreters: [] };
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
  expect(mine()).toEqual([`${room}#${id}@offered`]); // the replacement waits for a person with the caller
  await desk.reconcile(); // asked recently: not again
  expect(mine()).toHaveLength(1);
});

it('a replacement for an intake that died before anyone was asked for resumes the conversation', async () => {
  const room = `call-test-${Math.random().toString(36).slice(2)}`;
  const { id } = (await internal('/internal/calls', { room })).json();
  await internal(`/internal/calls/${id}/events`, { eventId: 'ai-joined', type: 'ai_joined' });
  await desk.reconcile(); // starts watching
  clock += LIMITS.beatMs + 1;
  await desk.reconcile();
  expect(intakeSent.filter((s) => s.startsWith(room))).toEqual([`${room}#${id}@ai_active`]);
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

describe('planned handover: make before break', () => {
  const beat = (id: string, attempt: number, workerId = 'W1') =>
    internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt, workerId }).then((r) => r.json());
  async function liveOn(workerId: string) {
    const id = await offeredCall();
    await claim(id, 'ana');
    await beat(id, 1, workerId);
    await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
    return id;
  }

  it('a draining worker gets a standby first, and its interpreter leaves only once the standby is up', async () => {
    const id = await liveOn('W1');
    expect(await beat(id, 1)).toMatchObject({ stay: true, active: true, release: false });
    await internal('/internal/workers/W1/drain', {});
    clock += DRAIN_SETTLE_MS;

    await beat(id, 1); // the next beat from the draining worker asks for a standby
    expect(dispatched.at(-1)).toMatchObject({ attempt: 2, standby: true, language: 'es' });
    expect(await store.get(id)).toMatchObject({ state: 'live', bridgeAttempt: 1, pendingAttempt: 2 });
    expect(await beat(id, 1)).toMatchObject({ active: true, release: false }); // standby not up yet

    expect(await beat(id, 2, 'W2')).toMatchObject({ stay: true, active: false, release: false });
    expect(await beat(id, 1)).toMatchObject({ active: true, release: true }); // now it may go, at a pause

    await internal(`/internal/calls/${id}/handover-context`, { lines: ['caller: Tomo metformina.'] });
    await internal(`/internal/calls/${id}/events`, { eventId: 'handover-completed-2', type: 'handover_completed', attempt: 2 });
    expect(await store.get(id)).toMatchObject({ state: 'live', bridgeAttempt: 2, pendingAttempt: null });
    expect(await beat(id, 1)).toMatchObject({ stay: false });
    expect(await beat(id, 2, 'W2')).toMatchObject({ stay: true, active: true });
    // The context is handed over once, then gone.
    expect((await app.inject({ method: 'GET', url: `/internal/calls/${id}/handover-context`, headers: { 'x-internal-token': TOKEN } })).json()).toEqual({ lines: ['caller: Tomo metformina.'] });
    expect((await app.inject({ method: 'GET', url: `/internal/calls/${id}/handover-context`, headers: { 'x-internal-token': TOKEN } })).json()).toEqual({ lines: [] });
    expect(dispatched.filter((d) => d.attempt === 2)).toHaveLength(1); // no second standby
  });

  it('the server evicts the old interpreter if it does not leave by itself', async () => {
    const id = await liveOn('W1');
    await internal('/internal/workers/W1/drain', {});
    clock += DRAIN_SETTLE_MS;
    await beat(id, 1);
    await beat(id, 2, 'W2');
    await internal(`/internal/calls/${id}/events`, { eventId: 'handover-completed-2', type: 'handover_completed', attempt: 2 });
    world!.interpreters = [{ identity: 'agent-old', attempt: 1 }, { identity: 'agent-new', attempt: 2 }];
    const room = (await store.get(id)).room;
    const here = () => evicted.filter((e) => e.room === room).map((e) => e.identity);
    await desk.reconcile();
    expect(here()).toEqual([]); // a moment to leave by itself first
    clock += 2_500;
    await beat(id, 2, 'W2');
    await desk.reconcile();
    expect(here()).toEqual(['agent-old']);
  });

  it('a standby that never checks in is cancelled, and the retry gets a new attempt number', async () => {
    const id = await liveOn('W1');
    await internal('/internal/workers/W1/drain', {});
    clock += DRAIN_SETTLE_MS;
    await beat(id, 1);
    clock += LIMITS.joinMs + 1;
    await beat(id, 1); // interpreter 1 is alive throughout
    await desk.reconcile();
    expect(await store.get(id)).toMatchObject({ bridgeAttempt: 1, pendingAttempt: null, lastAttempt: 2 });
    await beat(id, 1); // still draining: asks again
    expect(dispatched.at(-1)).toMatchObject({ attempt: 3, standby: true });
    // The late standby 2 is neither active nor pending: told to go, and evicted if it lingers.
    expect(await beat(id, 2, 'W2')).toMatchObject({ stay: false });
  });

  it('if the active interpreter dies mid-handover, the standby is promoted', async () => {
    const id = await liveOn('W1');
    await internal('/internal/workers/W1/drain', {});
    clock += DRAIN_SETTLE_MS;
    await beat(id, 1);
    await beat(id, 2, 'W2');
    clock += LIMITS.beatMs + 1; // interpreter 1 dies
    await beat(id, 2, 'W2');
    await desk.reconcile();
    expect(await store.get(id)).toMatchObject({ state: 'degraded', bridgeAttempt: 2, pendingAttempt: null });
    expect(await beat(id, 2, 'W2')).toMatchObject({ stay: true, active: true });
    expect((await internal(`/internal/calls/${id}/events`, { eventId: 'bridge-ready-2', type: 'bridge_ready', attempt: 2 })).json().state).toBe('live');
  });
});

it('just after a handover, the new interpreter is not mistaken for silent before its first active beat', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  const beat = (attempt: number, workerId = 'W1') => internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt, workerId });
  await beat(1);
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  await desk.reconcile(); // the reconciler has been watching this call...
  clock += LIMITS.beatMs + 1; // ...for longer than the beat limit, with interpreter 1 beating throughout
  await beat(1);
  await internal('/internal/workers/W1/drain', {});
    clock += DRAIN_SETTLE_MS;
  await beat(1);
  await beat(2, 'W2'); // standby beats
  await internal(`/internal/calls/${id}/events`, { eventId: 'handover-completed-2', type: 'handover_completed', attempt: 2 });
  // The reconciler runs before interpreter 2's first beat as the active one.
  await desk.reconcile();
  expect(await store.get(id)).toMatchObject({ state: 'live', bridgeAttempt: 2 });
});

it('a fresh drain waits before handing over, so the worker can first tell LiveKit it is full', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  const beat = () => internal(`/internal/calls/${id}/heartbeat`, { role: 'interpreter', attempt: 1, workerId: 'W9' });
  await beat();
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  await internal('/internal/workers/W9/drain', {});
  await beat();
  expect((await store.get(id)).pendingAttempt).toBeNull();
  clock += DRAIN_SETTLE_MS;
  await beat();
  expect((await store.get(id)).pendingAttempt).toBe(2);
});

it('an interpreter that reports itself lost is replaced at once, and the reconciler does not double it', async () => {
  const id = await offeredCall();
  await claim(id, 'ana');
  await internal(`/internal/calls/${id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
  expect((await store.get(id)).state).toBe('live');
  const mine = () => dispatched.filter((d) => d.callId === id);
  const before = mine().length;
  // Its job ended unexpectedly (a full reconnect of its own connection): it says so on the way out.
  const r = await internal(`/internal/calls/${id}/events`, { eventId: 'bridge-lost-1', type: 'bridge_lost', attempt: 1 });
  expect(r.json()).toMatchObject({ status: 'applied' });
  expect(mine().slice(before)).toMatchObject([{ callId: id, attempt: 2 }]); // no wait for missed heartbeats
  expect((await store.get(id))).toMatchObject({ state: 'degraded', bridgeAttempt: 2 });
  await desk.reconcile();
  expect(mine().slice(before)).toHaveLength(1); // asked for already: not again
  // A late duplicate (the reconciler's own, same event id) changes nothing.
  expect((await internal(`/internal/calls/${id}/events`, { eventId: 'bridge-lost-1', type: 'bridge_lost', attempt: 1 })).json().status).not.toBe('applied');
  expect(mine().slice(before)).toHaveLength(1);
});

describe('in person (docs/in-person.md)', () => {
  const open = (payload: object = { language: 'es', operatorId: 'ana' }) => app.inject({ method: 'POST', url: '/api/in-person', payload });

  it('a tablet opens a session held by its staff member, and an in-person interpreter is sent with the language', async () => {
    const res = await open();
    expect(res.statusCode).toBe(200);
    const { call, token } = res.json();
    expect(call).toMatchObject({ direction: 'in_person', state: 'bridging', operatorId: 'ana', brief: { language: 'es' } });
    expect(token).toMatch(/^token:inperson-/);
    expect(dispatched).toEqual([expect.objectContaining({ callId: call.id, attempt: 1, language: 'es', inPerson: true })]);
  });

  it('there is no phone leg: the tablet being there keeps the session open', async () => {
    const { call } = (await open()).json();
    await internal(`/internal/calls/${call.id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
    await internal(`/internal/calls/${call.id}/heartbeat`, { role: 'interpreter', attempt: 1 });
    clock += LIMITS.roomGraceMs + 1;
    world = { exists: true, callerPresent: false, operatorPresent: true, interpreters: [] };
    await internal(`/internal/calls/${call.id}/heartbeat`, { role: 'interpreter', attempt: 1 });
    await desk.reconcile();
    expect((await store.get(call.id)).state).toBe('live');
  });

  it('a lost interpreter is replaced by another in-person one', async () => {
    const { call } = (await open()).json();
    await internal(`/internal/calls/${call.id}/heartbeat`, { role: 'interpreter', attempt: 1 });
    await internal(`/internal/calls/${call.id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
    world = { exists: true, callerPresent: false, operatorPresent: true, interpreters: [] };
    clock += LIMITS.beatMs + 1;
    await desk.reconcile(); // live -> degraded
    await desk.reconcile(); // degraded -> interpreter 2
    expect(dispatched.map((d) => [d.attempt, (d as { inPerson?: boolean }).inPerson])).toEqual([[1, true], [2, true]]);
  });

  it('a tablet that drops briefly keeps its session; one that stays gone ends it, never queued', async () => {
    const { call } = (await open()).json();
    clock += LIMITS.roomGraceMs + 1;
    await internal(`/internal/calls/${call.id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
    await internal(`/internal/calls/${call.id}/heartbeat`, { role: 'interpreter', attempt: 1 });
    world = { exists: true, callerPresent: false, operatorPresent: false, interpreters: [] };
    const pass = async (ms: number, operatorPresent: boolean) => {
      clock += ms;
      world = { exists: true, callerPresent: false, operatorPresent, interpreters: [] };
      await internal(`/internal/calls/${call.id}/heartbeat`, { role: 'interpreter', attempt: 1 });
      await desk.reconcile();
      return (await store.get(call.id)).state;
    };
    expect(await pass(3_600_000, true)).toBe('live'); // an hour in, then it drops
    expect(await pass(1_000, false)).toBe('live');
    expect(await pass(LIMITS.operatorGraceMs - 1, false)).toBe('live');
    expect(await pass(1_000, true)).toBe('live'); // back: the next drop has a whole grace of its own
    expect(await pass(1_000, false)).toBe('live');
    expect(await pass(LIMITS.operatorGraceMs - 1, false)).toBe('live');
    expect(await pass(2, false)).toBe('ended');
    const ended = await store.get(call.id);
    expect(ended).toMatchObject({ state: 'ended', endReason: 'tablet_left' });
    expect(intakeSent).toEqual([]);
    expect(deleted).toContain(ended.room);
  });

  it('a reloaded tablet comes back with a token of its own; another operator cannot take it', async () => {
    const { call } = (await open()).json();
    await internal(`/internal/calls/${call.id}/events`, { eventId: 'ready-1', type: 'bridge_ready', attempt: 1 });
    const back = await app.inject({ method: 'POST', url: `/api/calls/${call.id}/claim`, payload: { operatorId: 'ana' } });
    expect(back.statusCode).toBe(200);
    expect(back.json()).toMatchObject({ call: { state: 'live' }, token: expect.stringMatching(/^token:inperson-.*:tablet$/) });
    const other = await app.inject({ method: 'POST', url: `/api/calls/${call.id}/claim`, payload: { operatorId: 'ben' } });
    expect(other.statusCode).toBe(409);
    expect(dispatched).toHaveLength(1);
  });

  it('a language nobody interprets is refused', async () => {
    expect((await open({ language: 'xx', operatorId: 'ana' })).statusCode).toBe(400);
  });
});
