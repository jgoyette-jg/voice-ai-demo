import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILT_IN } from '@desk/packs';
import { Outbound } from '../src/outbound.ts';
import { Packs } from '../src/packs.ts';
import type { Store } from '../src/store.ts';
import { testStore } from './db.ts';

// Fictional numbers (555-01xx is reserved for fiction). 15:00 UTC in November is 10:00 in New York.
const PHONE = '+12125550123';
const allow = new Set([PHONE]);
const OPEN = new Date('2026-11-26T15:00:00Z');

let store: Store;
let drop: () => Promise<void>;
let q: Outbound;
beforeAll(async () => {
  ({ store, drop } = await testStore());
  q = new Outbound(store.pool);
});
afterAll(() => drop());

const patient = (over: Record<string, unknown> = {}) =>
  q.addContact({ label: 'Test patient', phone: PHONE, language: 'es', usState: 'NY', consent: true, ...over });

describe('taking due jobs', () => {
  it('ten parallel takers share 20 jobs: every job taken exactly once', async () => {
    const contact = await patient();
    const ids = await Promise.all(Array.from({ length: 20 }, () => q.enqueue(contact, 'appointment_reminder', new Date(OPEN.getTime() - 1000))));
    const taken = (await Promise.all(Array.from({ length: 10 }, () => q.takeDue(OPEN, allow, 3)))).flatMap((r) => r.toCall.map((j) => j.id));
    // Parallel takers can finish before every job is taken; whatever is left goes to the next pass.
    const rest = (await q.takeDue(OPEN, allow, 50)).toCall.map((j) => j.id);
    const all = [...taken, ...rest];
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(all)).toEqual(new Set(ids));
  });

  it('the gate settles refusals in the same pass: blocked for who, deferred for when', async () => {
    const dnc = await q.enqueue(await patient({ doNotCall: true }), 'r', OPEN);
    const early = await q.enqueue(await patient(), 'r', new Date('2026-11-26T11:00:00Z'));
    const r = await q.takeDue(new Date('2026-11-26T11:00:00Z'), allow, 50); // 6:00 in New York
    expect(r.refused).toEqual(expect.arrayContaining([expect.objectContaining({ id: early, deferred: true })]));
    expect(r.toCall.map((j) => j.id)).not.toContain(early);
    const after = await q.takeDue(OPEN, allow, 50);
    expect(after.refused).toEqual(expect.arrayContaining([expect.objectContaining({ id: dnc, deferred: false })]));
    expect(after.toCall.map((j) => j.id)).toContain(early); // the deferred job comes back at 8:00
  });
});

describe('dialing', () => {
  async function callingJob() {
    const id = await q.enqueue(await patient(), 'appointment_reminder', OPEN);
    const { toCall } = await q.takeDue(OPEN, allow, 50);
    expect(toCall.map((j) => j.id)).toContain(id);
    const call = await store.create('outbound');
    await q.attachCall(id, call.id);
    return { id, callId: call.id };
  }

  it('twenty intakes ask to dial one call at once: exactly one gets the number', async () => {
    const { callId } = await callingJob();
    const got = await Promise.all(Array.from({ length: 20 }, () => q.claimDial(callId, OPEN)));
    expect(got.filter(Boolean)).toHaveLength(1);
    expect(got.find(Boolean)).toMatchObject({ phone: PHONE, language: 'es' });
  });

  it('no answer goes back in the queue later, until the attempts run out', async () => {
    const { id, callId } = await callingJob();
    expect(await q.settle(callId, 'no_answer', OPEN)).toBe('retry');
    expect(await q.settle(callId, 'no_answer', OPEN)).toBe('unchanged'); // settled once
    const jobs = await q.jobs();
    const job = jobs.find((j) => j.id === id)!;
    expect(job).toMatchObject({ status: 'queued', outcome: 'no_answer' });
    expect(job.notBefore.getTime()).toBe(OPEN.getTime() + 5 * 60_000);
  });

  it('a voicemail left or a person reached is done', async () => {
    const { callId } = await callingJob();
    expect(await q.settle(callId, 'voicemail', OPEN)).toBe('done');
  });
});

describe("a job's pack", () => {
  it("the gate applies the calling policy of the job's pack", async () => {
    const packs = new Packs(store.pool);
    await packs.seed();
    const body = structuredClone(BUILT_IN.clinic!);
    body.outbound.policy = 'us-business-hours';
    await packs.publish('daytime', body);
    // Drain anything earlier tests left due, so this pass sees only these two.
    await q.takeDue(new Date('2027-01-01T00:00:00Z'), new Set(), 500);
    const at = new Date('2026-12-01T13:30:00Z'); // 8:30 in New York
    const desk = await q.enqueue(await patient(), 'appointment_reminder', at);
    const daytime = await q.enqueue(await patient(), 'appointment_reminder', at, 'daytime');
    const r = await q.takeDue(at, allow, 50);
    expect(r.toCall.map((j) => j.id)).toEqual([desk]);
    expect(r.toCall[0]!.packId).toBeNull();
    expect(r.refused).toEqual([expect.objectContaining({ id: daytime, deferred: true })]);
    expect((await q.job(daytime, at, allow))?.policy).toMatch(/business hours/);
  });
});
