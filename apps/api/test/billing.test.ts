/**
 * Billing against real Postgres: call time metered in the transitions themselves, tools, dials, both
 * seat codes, $0 tracking, price changes that never rewrite the past, and duplicates billed once.
 */
import type { CallEventBody } from '@desk/domain';
import { BUILT_IN } from '@desk/packs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Billing, type UsageEvent } from '../src/billing.ts';
import { Desk } from '../src/desk.ts';
import type { LiveKit } from '../src/livekit.ts';
import { memoryBus, memoryLiveness } from '../src/shared.ts';
import { Packs } from '../src/packs.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

let store: Store;
let drop: () => Promise<void>;
let billing: Billing;
const announced: UsageEvent[] = [];
const T0 = new Date('2026-11-10T15:00:00Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);

beforeAll(async () => {
  ({ store, drop } = await testStore());
  await new Packs(store.pool).seed();
  billing = new Billing(store.pool, async (e) => void announced.push(...e));
  await billing.seed();
});
afterAll(() => drop());

const brief = (language: string) => ({ reason: 'a refill', language, facts: [], openQuestions: [], details: [] });

/** An inbound clinic call taken by an operator and interpreted for `talk` seconds, then hung up. */
async function interpretedCall(language: string, talk: number) {
  const call = await store.createForRoom('inbound', `room-${Math.random()}`, at(0));
  await store.pool.query("UPDATE calls SET pack_id = 'clinic', pack_version = 1 WHERE id = $1", [call.id]);
  const steps: Array<[number, CallEventBody]> = [
    [5, { type: 'ai_joined' }], // 5 s ringing: not billed
    [35, { type: 'person_requested', brief: brief(language) }], // 30 s with the AI
    [45, { type: 'claimed', operatorId: 'ana.demo' }], // 10 s waiting for a person, still the AI
    [48, { type: 'bridge_requested', attempt: 1 }], // 3 s claimed: AI and operator
    [55, { type: 'bridge_ready', attempt: 1 }], // 7 s bridging: AI and operator
    [55 + talk, { type: 'hangup', reason: 'caller' }], // live
  ];
  for (const [s, e] of steps) await store.apply(call.id, e, `${e.type}-${s}`, at(s));
  return call.id;
}
const usageOf = async (callId: string) =>
  (await store.pool.query<{ code: string; q: number }>('SELECT item_code AS code, sum(quantity)::float8 AS q FROM usage_events WHERE call_id = $1 GROUP BY 1 ORDER BY 1', [callId])).rows;

describe('call time', () => {
  it('is metered as each state ends: the AI until the interpreter takes over, the operator from the claim', async () => {
    const id = await interpretedCall('es', 120);
    expect(await usageOf(id)).toEqual([
      { code: 'CALL-AI-SEC', q: 50 },
      { code: 'CALL-INTERP-SEC', q: 120 },
      { code: 'CALL-OPERATOR-SEC', q: 130 },
    ]);
    expect(announced.filter((e) => e.callId === id)).toHaveLength(0); // the store commits; the desk announces
  });

  it('a caller in the staff language is passed through: no interpretation billed', async () => {
    const id = await interpretedCall('en', 60);
    expect((await usageOf(id)).map((r) => r.code)).toEqual(['CALL-AI-SEC', 'CALL-OPERATOR-SEC']);
  });

  it('a duplicate event bills nothing more', async () => {
    const id = await interpretedCall('es', 30);
    await store.apply(id, { type: 'hangup', reason: 'caller' }, 'hangup-85', at(90));
    expect((await usageOf(id)).find((r) => r.code === 'CALL-OPERATOR-SEC')?.q).toBe(40);
  });

  it('bills to the org that owns the pack', async () => {
    const id = await interpretedCall('es', 10);
    const { rows } = await store.pool.query('SELECT DISTINCT org_id FROM usage_events WHERE call_id = $1', [id]);
    expect(rows).toEqual([{ org_id: 'riverside' }]);
  });
});

describe('tools and dials', () => {
  it('each successful tool call once, as built-in or webhook by the pack; a failed one is not billed', async () => {
    const id = await interpretedCall('es', 10);
    await billing.toolUsed(id, { tool: 'request_person', ok: true, seq: 9001 }, at(30));
    await billing.toolUsed(id, { tool: 'request_person', ok: true, seq: 9001 }, at(30)); // a retry
    await billing.toolUsed(id, { tool: 'schedule_callback', ok: false, seq: 9002 }, at(31));
    const tools = (await usageOf(id)).filter((r) => r.code.startsWith('TOOL'));
    expect(tools).toEqual([{ code: 'TOOL-BUILTIN', q: 1 }]);
  });

  it('a webhook tool is billed as one', async () => {
    const body = structuredClone(BUILT_IN.clinic!);
    body.tools.push({ ...body.tools[0]!, name: 'check_policy', handler: { kind: 'webhook', url: 'https://hooks.example.com/x', secret: 'some-hook', auth: 'hmac' } });
    await store.pool.query("INSERT INTO pack_versions (pack_id, version, body) VALUES ('clinic', 99, $1)", [JSON.stringify(body)]);
    const id = await interpretedCall('es', 10);
    await store.pool.query('UPDATE calls SET pack_version = 99 WHERE id = $1', [id]);
    await billing.toolUsed(id, { tool: 'check_policy', ok: true, seq: 9100 }, at(30));
    expect((await usageOf(id)).find((r) => r.code === 'TOOL-WEBHOOK')).toEqual({ code: 'TOOL-WEBHOOK', q: 1 });
  });

  it('an outbound dial once per call', async () => {
    const id = await interpretedCall('es', 10);
    await billing.dialed(id, at(1));
    await billing.dialed(id, at(2));
    expect((await usageOf(id)).find((r) => r.code === 'CALL-OUTBOUND-ATTEMPT')?.q).toBe(1);
  });
});

describe('seats', () => {
  const seats = async (code: string, operatorId: string) =>
    (await store.pool.query('SELECT detail, occurred_at FROM usage_events WHERE item_code = $1 AND operator_id = $2 ORDER BY occurred_at', [code, operatorId])).rows;

  it('a new account is a provisioned seat this month, and again each new month', async () => {
    await billing.addOperator({ id: 'sam.demo', orgId: 'bayview', name: 'Sam' }, at(0));
    await billing.provisionSeats(at(60));
    expect(await seats('SEAT-PROVISIONED', 'sam.demo')).toHaveLength(1);
    await billing.provisionSeats(new Date('2026-12-01T00:00:30Z'));
    expect(await seats('SEAT-PROVISIONED', 'sam.demo')).toHaveLength(2);
  });

  it('active: once a month however often they sign in or take calls; a disabled account is no seat', async () => {
    await billing.addOperator({ id: 'lee.demo', orgId: 'bayview', name: 'Lee' }, at(0));
    await billing.activeSeat('lee.demo', at(10), 'sign-in');
    await billing.activeSeat('lee.demo', at(20), 'claim');
    expect(await seats('SEAT-ACTIVE', 'lee.demo')).toEqual([expect.objectContaining({ detail: { first: 'sign-in' } })]);
    await billing.setDisabled('lee.demo', true, at(30));
    await billing.activeSeat('lee.demo', new Date('2026-12-02T00:00:00Z'), 'sign-in');
    await billing.provisionSeats(new Date('2026-12-02T00:00:00Z'));
    expect(await seats('SEAT-ACTIVE', 'lee.demo')).toHaveLength(1);
    expect(await seats('SEAT-PROVISIONED', 'lee.demo')).toHaveLength(1);
  });
});

describe('who may take a call', () => {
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

  it('only an enabled account: its time and its seat are billed; the first claim is its active seat', async () => {
    const desk = new Desk(store, fakeLiveKit, () => at(5000).getTime(), memoryLiveness(), memoryBus(), undefined, undefined, undefined, billing);
    const offered = async () => {
      const call = await store.createForRoom('inbound', `room-${Math.random()}`, at(4990));
      await store.apply(call.id, { type: 'ai_joined' });
      await store.apply(call.id, { type: 'person_requested', brief: brief('es') });
      return call.id;
    };
    expect(await desk.claim(await offered(), 'nobody.here')).toMatchObject({ status: 'conflict', reason: 'no operator account "nobody.here": sign in with an account' });
    await billing.addOperator({ id: 'kim.demo', orgId: 'riverside', name: 'Kim' }, at(4000));
    await billing.setDisabled('kim.demo', true, at(4001));
    expect(await desk.claim(await offered(), 'kim.demo')).toMatchObject({ status: 'conflict', reason: 'this operator account is disabled' });
    await billing.setDisabled('kim.demo', false, at(4002));
    expect(await desk.claim(await offered(), 'kim.demo')).toMatchObject({ status: 'ok' });
    const { rows } = await store.pool.query("SELECT detail FROM usage_events WHERE item_code = 'SEAT-ACTIVE' AND operator_id = 'kim.demo'");
    expect(rows).toEqual([{ detail: { first: 'claim' } }]);
  });
});

describe('prices and statements', () => {
  it('everything is tracked at $0 until priced; every code shows on the statement', async () => {
    const s = await billing.statement('bayview', '2026-11');
    expect(s.lines.map((l) => l.code)).toHaveLength(8);
    expect(s.totalMicros).toBe(0);
    // sam and lee, and the org's two built-in demo accounts.
    expect(s.lines.find((l) => l.code === 'SEAT-PROVISIONED')).toMatchObject({ quantity: 4, amountMicros: 0, unitMicros: 0 });
  });

  it('a new price applies from now on; usage already recorded keeps its price', async () => {
    const before = await interpretedCall('es', 30); // operator: 10 + 30 = 40 s
    await billing.setPrice('riverside', { code: 'CALL-OPERATOR-SEC', unitMicros: 100_000, per: 60, rounding: 'call' }, at(200));
    const after = await store.createForRoom('inbound', `room-${Math.random()}`, at(300));
    await store.pool.query("UPDATE calls SET pack_id = 'clinic', pack_version = 1 WHERE id = $1", [after.id]);
    for (const [s, e] of [[301, { type: 'ai_joined' }], [302, { type: 'claimed', operatorId: 'ana.demo' }], [363, { type: 'hangup', reason: 'caller' }]] as Array<[number, CallEventBody]>) {
      await store.apply(after.id, e, `${e.type}-${s}`, at(s));
    }
    const priced = (await store.pool.query('SELECT call_id, price_id IS NOT NULL AND (SELECT unit_micros FROM prices WHERE id = price_id) > 0 AS charged FROM usage_events WHERE item_code = $1 AND call_id = ANY($2)', ['CALL-OPERATOR-SEC', [before, after.id]])).rows;
    expect(priced).toEqual(expect.arrayContaining([{ call_id: before, charged: false }, { call_id: after.id, charged: true }]));
    const line = (await billing.statement('riverside', '2026-11')).lines.find((l) => l.code === 'CALL-OPERATOR-SEC')!;
    // The new call's 61 s round up to 2 minutes at $0.10; everything before stays at $0.
    expect(line.amountMicros).toBe(200_000);
  });

  it('the ledger export has every event of the period', async () => {
    const rows = await billing.ledger('riverside', '2026-11');
    expect(rows.length).toBeGreaterThan(10);
    expect(new Set(rows.map((r) => r.eventId)).size).toBe(rows.length);
  });
});
