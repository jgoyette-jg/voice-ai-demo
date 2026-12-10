import { describe, expect, it } from 'vitest';
import { formatMoney, periodBounds, periodOf, type Price, rate, segmentCodes, type Usage } from '../src/billing.ts';

const perMinute = (id: number, cents: number): Price => ({ id, code: 'CALL-AI-SEC', unitMicros: cents * 10_000, per: 60, rounding: 'call' });
const prices = (...list: Price[]) => new Map(list.map((p) => [p.id, p]));
const use = (code: string, quantity: number, callId: string | null, priceId: number | null): Usage => ({ code, quantity, callId, priceId });

describe('what a stretch of a call is billed as', () => {
  it('the AI until the interpreter takes over; the operator from the claim to the end', () => {
    expect(segmentCodes('ai_active', { interpreted: true })).toEqual(['CALL-AI-SEC']);
    expect(segmentCodes('claimed', { interpreted: true })).toEqual(['CALL-AI-SEC', 'CALL-OPERATOR-SEC']);
    expect(segmentCodes('live', { interpreted: true })).toEqual(['CALL-OPERATOR-SEC', 'CALL-INTERP-SEC']);
    expect(segmentCodes('degraded', { interpreted: true })).toEqual(['CALL-OPERATOR-SEC']);
  });

  it('a caller in the staff language is passed through: no interpretation billed', () => {
    expect(segmentCodes('live', { interpreted: false })).toEqual(['CALL-OPERATOR-SEC']);
    // In person: no AI intake, so the moments before live are the staff member's time only.
    expect(segmentCodes('claimed', { interpreted: true, inPerson: true })).toEqual(['CALL-OPERATOR-SEC']);
    expect(segmentCodes('bridging', { interpreted: true, inPerson: true })).toEqual(['CALL-OPERATOR-SEC']);
    expect(segmentCodes('live', { interpreted: true, inPerson: true })).toEqual(['CALL-OPERATOR-SEC', 'CALL-INTERP-SEC']);
  });

  it('nothing while ringing or after the end', () => {
    expect(segmentCodes('dialing', { interpreted: true })).toEqual([]);
    expect(segmentCodes('ended', { interpreted: true })).toEqual([]);
  });
});

describe('rating', () => {
  it('rounds each call up to the minute, not the total', () => {
    // Two calls of 61 s and 30 s: 2 + 1 billed minutes, not ceil(91 / 60) = 2.
    const lines = rate([use('CALL-AI-SEC', 40, 'a', 1), use('CALL-AI-SEC', 21, 'a', 1), use('CALL-AI-SEC', 30, 'b', 1)], prices(perMinute(1, 6)));
    expect(lines[0]).toMatchObject({ quantity: 91, billedUnits: 3, amountMicros: 180_000, unitMicros: 60_000, per: 60, events: 3 });
  });

  it('a $0 price is tracked in full and costs nothing', () => {
    const free: Price = { id: 2, code: 'CALL-OPERATOR-SEC', unitMicros: 0, per: 60, rounding: 'call' };
    expect(rate([use('CALL-OPERATOR-SEC', 125, 'a', 2)], prices(free))[0]).toMatchObject({ quantity: 125, billedUnits: 3, amountMicros: 0, unitMicros: 0 });
  });

  it('usage with no price is still a line, at $0', () => {
    expect(rate([use('TOOL-WEBHOOK', 1, 'a', null)], prices())[0]).toMatchObject({ quantity: 1, amountMicros: 0, unitMicros: 0, events: 1 });
  });

  it('a price change mid-period: each part at the price in force when it was used', () => {
    const lines = rate([use('CALL-AI-SEC', 60, 'a', 1), use('CALL-AI-SEC', 60, 'b', 3)], prices(perMinute(1, 6), perMinute(3, 10)));
    expect(lines[0]).toMatchObject({ billedUnits: 2, amountMicros: 160_000, unitMicros: null });
  });

  it('exact pricing for requests: no rounding, money in whole micro-dollars', () => {
    const hook: Price = { id: 4, code: 'TOOL-WEBHOOK', unitMicros: 2_000, per: 1, rounding: 'exact' };
    expect(rate([use('TOOL-WEBHOOK', 1, 'a', 4), use('TOOL-WEBHOOK', 1, 'b', 4)], prices(hook))[0]).toMatchObject({ billedUnits: 2, amountMicros: 4_000 });
  });

  it('lines come in catalog order', () => {
    const lines = rate([use('SEAT-ACTIVE', 1, null, null), use('CALL-AI-SEC', 5, 'a', null)], prices());
    expect(lines.map((l) => l.code)).toEqual(['CALL-AI-SEC', 'SEAT-ACTIVE']);
  });
});

describe('periods and money', () => {
  it('a period is a UTC month', () => {
    expect(periodOf(new Date('2026-11-30T23:59:59Z'))).toBe('2026-11');
    expect(periodBounds('2026-12')).toEqual({ from: new Date('2026-12-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') });
  });

  it('formats money, keeping sub-cent prices visible', () => {
    expect(formatMoney(1_250_000)).toBe('$1.25');
    expect(formatMoney(2_000)).toBe('$0.0020');
    expect(formatMoney(0)).toBe('$0.00');
  });
});
