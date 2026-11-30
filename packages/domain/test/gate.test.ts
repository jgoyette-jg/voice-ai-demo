import { describe, expect, it } from 'vitest';
import { type Contact, gate, gateChecks, normalize, POLICIES, policyOf, stateOf } from '../src/gate.ts';

// Fictional numbers (555-01xx is reserved for fiction).
const PHONE = '+12125550123';
const allow = new Set([PHONE]);
const contact = (over: Partial<Contact> = {}): Contact => ({ phone: PHONE, consent: true, doNotCall: false, usState: 'NY', ...over });
/** A UTC instant. 15:00 UTC in November is 10:00 in New York and 9:00 in Chicago. */
const at = (iso: string) => new Date(iso);

describe('who may be called', () => {
  it('only numbers on the allowlist, whatever else is true', () => {
    expect(gate(contact({ phone: '+12125550199' }), at('2026-11-26T15:00:00Z'), allow)).toMatchObject({ ok: false, final: true, reason: 'not on the dial allowlist' });
  });
  it('never someone on the do-not-call list, or without consent', () => {
    expect(gate(contact({ doNotCall: true }), at('2026-11-26T15:00:00Z'), allow)).toMatchObject({ ok: false, final: true });
    expect(gate(contact({ consent: false }), at('2026-11-26T15:00:00Z'), allow)).toMatchObject({ ok: false, final: true });
  });
  it('never when the time zone is unknown', () => {
    expect(gate(contact({ usState: null, phone: PHONE.replace('212', '555') }), at('2026-11-26T15:00:00Z'), new Set([PHONE.replace('212', '555')]))).toMatchObject({
      ok: false,
      final: true,
      reason: expect.stringMatching(/time zone unknown/),
    });
  });
});

describe('when', () => {
  it('inside 8:00 to 21:00 local time, it calls', () => {
    expect(gate(contact(), at('2026-11-26T15:00:00Z'), allow)).toMatchObject({ ok: true });
  });
  it('at 7:30 local it waits until 8:00', () => {
    const r = gate(contact(), at('2026-11-26T12:30:00Z'), allow); // 7:30 in New York
    expect(r).toMatchObject({ ok: false, final: false });
    expect(r.ok === false && !r.final && r.notBefore.toISOString()).toBe('2026-11-26T13:00:00.000Z');
  });
  it('at 21:00 local it waits until 8:00 the next day', () => {
    const r = gate(contact(), at('2026-11-27T02:00:00Z'), allow); // 21:00 in New York
    expect(r.ok === false && !r.final && r.notBefore.toISOString()).toBe('2026-11-27T13:00:00.000Z');
  });
  it('a state across two zones waits for the later one: 8:30 in Miami is 7:30 in Pensacola', () => {
    const r = gate(contact({ usState: 'FL' }), at('2026-11-26T13:30:00Z'), allow);
    expect(r.ok === false && !r.final && r.notBefore.toISOString()).toBe('2026-11-26T14:00:00.000Z');
  });
  it('a stricter state ends earlier: 20:30 is fine in New York, not in Florida', () => {
    expect(gate(contact(), at('2026-11-27T01:30:00Z'), allow)).toMatchObject({ ok: true });
    expect(gate(contact({ usState: 'FL' }), at('2026-11-27T01:30:00Z'), allow)).toMatchObject({ ok: false, final: false });
  });
  it('follows daylight saving: 12:30 UTC is 8:30 in New York in July', () => {
    expect(gate(contact(), at('2026-07-15T12:30:00Z'), allow)).toMatchObject({ ok: true });
  });
});

describe('numbers', () => {
  it('normalizes formats to one key', () => {
    expect(normalize('(212) 555-0123')).toBe(PHONE);
    expect(normalize('+1 212 555 0123')).toBe(PHONE);
  });
  it('guesses the state from the area code only when it knows it', () => {
    expect(stateOf(contact({ usState: null }))).toBe('NY');
    expect(stateOf(contact({ usState: null, phone: '+15555550123' }))).toBeNull();
  });
});

describe('the gate rule by rule', () => {
  it('stops at the deciding rule, like the gate', () => {
    const open = at('2026-11-26T15:00:00Z');
    expect(gateChecks(contact(), open, allow)).toEqual({ allowlist: 'pass', dnc: 'pass', consent: 'pass', timezone: 'pass', window: 'pass' });
    expect(gateChecks(contact({ doNotCall: true }), open, allow)).toEqual({ allowlist: 'pass', dnc: 'block', consent: 'unchecked', timezone: 'unchecked', window: 'unchecked' });
    expect(gateChecks(contact({ phone: '+12125550199' }), open, allow).allowlist).toBe('block');
    expect(gateChecks(contact(), at('2026-11-26T11:00:00Z'), allow)).toMatchObject({ timezone: 'pass', window: 'defer' });
  });
});

describe("a pack's calling policy", () => {
  const hours = POLICIES['us-business-hours'];

  it('a stricter policy defers a call the federal rule would place', () => {
    // 8:30 in New York: open under the federal rule, before 9 under business hours.
    expect(gate(contact(), at('2026-11-26T13:30:00Z'), allow)).toMatchObject({ ok: true });
    const r = gate(contact(), at('2026-11-26T13:30:00Z'), allow, hours);
    expect(r.ok === false && !r.final && r.notBefore.toISOString()).toBe('2026-11-26T14:00:00.000Z');
    expect(gateChecks(contact(), at('2026-11-26T13:30:00Z'), allow, hours).window).toBe('defer');
  });

  it('ends at the earlier of the policy and the state', () => {
    // 19:30 in Florida (Eastern): past business hours; under the federal rule Florida still allows it.
    expect(gate(contact({ usState: 'FL' }), at('2026-11-27T00:30:00Z'), allow).ok).toBe(true);
    expect(gate(contact({ usState: 'FL' }), at('2026-11-27T00:30:00Z'), allow, hours).ok).toBe(false);
  });

  it('an unknown policy id is the federal rule', () => {
    expect(policyOf('mars-local')).toBe(POLICIES['us-federal']);
    expect(policyOf(undefined)).toBe(POLICIES['us-federal']);
  });
});
