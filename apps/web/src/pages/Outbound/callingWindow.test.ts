import { describe, expect, it } from 'vitest';
import { callingWindow, effectiveState, estimateGate, isSimulatedNumber, zonesOf } from './callingWindow.ts';

// 2026-11-25 is a Wednesday. 15:00 UTC is 09:00 Central, 08:00 Mountain, 10:00 Eastern.
const at = (iso: string) => new Date(iso);

describe('callingWindow', () => {
  it('names every zone of a two-zone state and says open now', () => {
    const w = callingWindow('TX', at('2026-11-25T15:00:00Z'))!;
    expect(w.sentence).toBe('Texas: 08:00-21:00 in both Central and Mountain time.');
    expect(w.openNow).toBe(true);
    expect(w.status).toBe('Open now.');
  });

  it('waits for the latest zone to open, as the gate does', () => {
    // 14:30 UTC: 08:30 Central but 07:30 Mountain, so Texas is closed until 15:00 UTC.
    const w = callingWindow('TX', at('2026-11-25T14:30:00Z'))!;
    expect(w.openNow).toBe(false);
    expect(w.nextOpen?.toISOString()).toBe('2026-11-25T15:00:00.000Z');
    expect(w.status).toContain('(09:00 Central · 08:00 Mountain)');
  });

  it('uses the earlier state end hour for FL', () => {
    const w = callingWindow('FL', at('2026-11-25T15:00:00Z'))!;
    expect(w.endHour).toBe(20);
    expect(w.stateRule).toBe(true);
    expect(w.sentence).toBe('Florida: 08:00-20:00 in both Eastern and Central time.');
  });

  it('is null for an unknown state', () => {
    expect(callingWindow('ZZ', new Date())).toBeNull();
    expect(callingWindow(null, new Date())).toBeNull();
  });

  it('merges zones that share a label', () => {
    expect(zonesOf('MI').map((z) => z.label)).toEqual(['Eastern', 'Central']);
    expect(zonesOf('NY').map((z) => z.label)).toEqual(['Eastern']);
  });
});

describe('estimateGate', () => {
  const now = at('2026-11-25T15:00:00Z');
  const base = { phone: '212-555-0142', usState: null, consent: true, doNotCall: false, simDial: true };

  it('guesses the state from the area code', () => {
    expect(effectiveState(null, '212-555-0142')).toEqual({ state: 'NY', guessed: true });
    expect(effectiveState('tx', '212-555-0142')).toEqual({ state: 'TX', guessed: false });
  });

  it('blocks do-not-call before consent, in gate order', () => {
    const e = estimateGate({ ...base, doNotCall: true, consent: false }, now);
    expect(e.headline).toBe('Will be blocked: never dialed (do-not-call)');
    expect(e.rules.consent).toBe('unchecked');
  });

  it('blocks without consent', () => {
    expect(estimateGate({ ...base, consent: false }, now).headline).toBe('Will be blocked: no consent');
  });

  it('blocks an unknown time zone', () => {
    const e = estimateGate({ ...base, phone: '555-555-0142' }, now);
    expect(e.headline).toBe('Will be blocked: choose a state');
    expect(e.rules.timezone).toBe('block');
  });

  it('knows simulated numbers only when SIM_DIAL is on', () => {
    expect(isSimulatedNumber('+1 (212) 555-0199')).toBe(true);
    expect(isSimulatedNumber('212-000-0199')).toBe(false);
    expect(estimateGate(base, now).rules.allowlist).toBe('pass');
    expect(estimateGate({ ...base, simDial: false }, now).rules.allowlist).toBe('unknown');
  });

  it('defers outside the window', () => {
    const e = estimateGate({ ...base, usState: 'CA' }, at('2026-11-25T15:00:00Z')); // 07:00 Pacific
    expect(e.rules.window).toBe('defer');
    expect(e.tone).toBe('check');
  });
});
