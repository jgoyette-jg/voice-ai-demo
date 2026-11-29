import { describe, expect, it } from 'vitest';
import { deriveAudibility, deriveBand, deriveOutboundStatus, endReasonWords, heldAnnouncement, languageShort, micLabel, parseHeld, translationFailing } from './derive.ts';
import { clock, maskPhone, phoneLast4, shortId } from './format.ts';
import { buildHash, parseHash } from './router.ts';
import { href, matchRoute, redirectFor } from './routes.ts';
import { applyCall, EMPTY_STREAM_STATE, isOlder, mergeSnapshot } from './stream.tsx';
import type { CallSummary } from './types.ts';

describe('format', () => {
  it('never shows more of a phone than its last four digits', () => {
    expect(maskPhone('+1 212 555 0142')).toBe('ending 0142');
    expect(maskPhone('0142')).toBe('ending 0142');
    expect(phoneLast4('12')).toBeNull();
    expect(maskPhone(null)).toBe('number not shown');
  });
  it('formats clocks and short ids', () => {
    expect(clock(252_000)).toBe('4:12');
    expect(clock(3_725_000)).toBe('1:02:05');
    expect(shortId('3f9a1c22-4b8e-4d1a-9f11-a0dbc2bde4ba')).toBe('3f9a1c22');
  });
});

describe('hash routing', () => {
  it('parses path, segments and query', () => {
    const loc = parseHash('#/desk/call/abc?tab=timeline');
    expect(loc.path).toBe('/desk/call/abc');
    expect(loc.query).toEqual({ tab: 'timeline' });
  });
  it('matches every area, most specific first', () => {
    const m = (h: string) => matchRoute(parseHash(h));
    expect(m('#/desk/call/abc')).toMatchObject({ name: 'call.live', area: 'LiveCall', params: { id: 'abc' } });
    expect(m('#/desk/call/abc/wrap-up')).toMatchObject({ name: 'call.wrapup', area: 'LiveCall', params: { id: 'abc' } });
    expect(m('#/desk/call/abc/live')).toBeNull();
    expect(m('#/outbound/new')?.name).toBe('outbound.new');
    expect(m('#/outbound/job-1')).toMatchObject({ name: 'outbound.job', params: { jobId: 'job-1' } });
    expect(m('#/packs/clinic/tools/check_appointment')).toMatchObject({ name: 'pack.tool', params: { id: 'clinic', name: 'check_appointment' } });
    expect(m('#/nowhere')).toBeNull();
  });
  it('redirects the old #packs tab and the empty hash', () => {
    expect(redirectFor('#packs')).toBe('#/packs/clinic');
    expect(redirectFor('')).toBe('#/desk');
    expect(redirectFor('#/desk')).toBeNull();
    expect(redirectFor('#/desk/call/abc/live')).toBe('#/desk/call/abc');
    expect(href.callPreview('abc')).toBe('#/desk?preview=abc');
  });
  it('builds hashes that round-trip', () => {
    expect(buildHash('/history', { tab: 'timeline', empty: '' })).toBe('#/history?tab=timeline');
    expect(href.packCompare('clinic', 5, 8)).toBe('#/packs/clinic/compare?from=5&to=8');
    expect(matchRoute(parseHash(href.liveCall('x y')))?.params.id).toBe('x y');
  });
});

describe('stream ordering', () => {
  const base = { id: 'a', updatedAt: '2026-11-28T10:00:01.000Z' } as CallSummary;
  it('drops an update older by version, else by updatedAt', () => {
    expect(isOlder({ ...base, version: 3 }, { ...base, version: 4 })).toBe(true);
    expect(isOlder({ ...base, version: 4 }, { ...base, version: 4 })).toBe(false);
    expect(isOlder({ ...base, updatedAt: '2026-11-28T10:00:00.000Z' }, base)).toBe(true);
  });
  const call = (id: string, version: number, state: CallSummary['state'] = 'live') => ({ ...base, id, version, state }) as CallSummary;
  it('a snapshot re-reads open calls it leaves out, instead of keeping their last live copy', () => {
    const before = mergeSnapshot(EMPTY_STREAM_STATE, [call('a', 3), call('b', 1)], new Set(), false);
    const after = mergeSnapshot({ ...before, recheck: [] }, [call('b', 1)], new Set(), false);
    expect([...after.open.keys()]).toEqual(['b']);
    expect(after.recheck).toEqual(['a']);
    expect(after.changed).toEqual([]);
    // The re-read answer (ended) applies like an update and closes it.
    const ended = applyCall(after, call('a', 4, 'ended'));
    expect(ended.ended.get('a')?.call.state).toBe('ended');
    expect(ended.seen.get('a')?.state).toBe('ended');
  });
  it('a snapshot keeps calls this connection already sent, and never reopens an ended call', () => {
    const s0 = applyCall(EMPTY_STREAM_STATE, call('new', 1, 'offered'));
    const s1 = applyCall(s0, call('gone', 5, 'ended'));
    const merged = mergeSnapshot(s1, [call('gone', 4)], new Set(['new']), false);
    expect(merged.open.has('new')).toBe(true);
    expect(merged.open.has('gone')).toBe(false);
    expect(merged.recheck).toEqual([]);
  });
});

describe('derive', () => {
  it('parses the interpreter held text into reasons and read-back values', () => {
    const h = parseHeld('Not spoken: numbers: heard [15], translated [50]; units: heard [mg], translated [ml]. Ask them to repeat it, or read it back.');
    expect(h.kind).toBe('dose');
    expect(h.reasons.map((r) => r.kind)).toEqual(['numbers', 'units']);
    expect(h.heard).toBe('15 mg');
    expect(h.translated).toBe('50 ml');
    expect(parseHeld('Not spoken: no translation came back. Ask them to repeat it.').kind).toBe('service');
    expect(heldAnnouncement('operator', parseHeld('Not spoken: numbers: heard [15], translated [50].'))).toBe('Not spoken, your sentence to the caller: numbers differ, 15 versus 50.');
  });
  it('says who hears whom', () => {
    expect(deriveAudibility('live', true, null, { callerLanguage: 'es' }).sentence).toBe('The caller hears you in Spanish through the interpreter.');
    expect(deriveAudibility('degraded', false).micAudience).toBe('nobody');
    expect(micLabel(true, 'nobody')).toBe('Mic on: nobody hears you');
    expect(micLabel(false, 'interpreter')).toBe('Muted');
  });
  it('orders bands by priority and hides recovery stopped without lastAttempt', () => {
    const b = deriveBand({ state: 'degraded', connection: 'connected', audioBlocked: true, voices: 2, bridgeAttempt: 3, pendingAttempt: null });
    expect(b.primary?.kind).toBe('degraded');
    expect(b.secondary.map((x) => x.kind)).toEqual(['audio_blocked', 'another_voice']);
    expect(deriveBand({ state: 'degraded', connection: 'connected', audioBlocked: false, voices: 1, bridgeAttempt: 20, pendingAttempt: null, lastAttempt: 20 }).primary?.kind).toBe('recovery_stopped');
  });
  it('derives outbound status from stored fields or statusCode', () => {
    expect(deriveOutboundStatus({ status: 'blocked', outcome: 'on the do-not-call list', attempts: 0 }).label).toBe('Blocked: never dialed');
    expect(deriveOutboundStatus({ status: 'queued', outcome: 'outside the calling window in TX', attempts: 0 }).kind).toBe('Deferred');
    expect(deriveOutboundStatus({ status: 'queued', outcome: 'no_answer', attempts: 2, statusCode: 'retry_scheduled' }).label).toBe('Retry scheduled');
    expect(deriveOutboundStatus({ status: 'failed', outcome: 'no_answer', attempts: 3, maxAttempts: 3 }).outcome).toBe('Not reached after 3 tries');
    expect(deriveOutboundStatus({ status: 'done', outcome: 'human', attempts: 1 }).outcome).toBe('A person answered: identity not confirmed');
  });
  it('words end reasons and languages', () => {
    expect(endReasonWords('caller')).toBe('Caller hung up');
    expect(endReasonWords('room_gone')).toBe('Room closed');
    expect(languageShort('und')).toBe('Language unknown');
    expect(languageShort('es-MX')).toBe('ES');
  });
  it('raises translation failing at 3 in 60 s', () => {
    expect(translationFailing([0, 10_000, 50_000], 55_000)).toBe(true);
    expect(translationFailing([0, 10_000, 50_000], 65_000)).toBe(false);
  });
});
