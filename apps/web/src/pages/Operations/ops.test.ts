import { describe, expect, it } from 'vitest';
import type { AdminHealth, HealthCheck, PreflightResult, StageRow, WorkerInfo } from '../../lib/types.ts';
import { aggregateStages, inferenceView, loadShare, loadWords, mapLimited, othersTakingCalls, quantile, summarize, workerState } from './ops.ts';

const check = (group: HealthCheck['group'], name: string, status: HealthCheck['status'], message = ''): HealthCheck => ({ group, name, status, message });
const pre = (checks: HealthCheck[]): PreflightResult => ({ ok: !checks.some((c) => c.status === 'block'), problems: 0, checkedAt: '2026-11-28T10:00:00Z', checks });
const worker = (p: Partial<WorkerInfo> & { id: string }): WorkerInfo => ({ role: 'interpreter', slots: 4, load: 0.2, drainingSince: null, reportedAt: '2026-11-28T10:00:00Z', calls: [], ...p });

describe('readiness', () => {
  it('blocking wins over warnings, and no checks is unknown, never ready', () => {
    expect(summarize(null).verdict).toBe('unknown');
    expect(summarize(pre([])).verdict).toBe('unknown');
    expect(summarize(pre([check('switches', 'SIM_DIAL', 'block'), check('safety', 'X', 'warn')])).verdict).toBe('blocking');
    expect(summarize(pre([check('safety', 'X', 'warn'), check('models', 'inference', 'unchecked')])).verdict).toBe('warnings');
    const s = summarize(pre([check('services', 'redis', 'ok'), check('models', 'inference', 'unchecked')]));
    expect(s.verdict).toBe('ready');
    expect(s.unknown).toBe(1);
  });
});

describe('inference', () => {
  const health = (inference?: AdminHealth['inference']): AdminHealth => ({
    ok: true,
    checkedAt: '',
    services: { postgres: { status: 'up', ms: 1 }, redis: { status: 'up', ms: 1 }, livekit: { status: 'up', ms: 1 }, telemetry: { status: 'off' } },
    calls: null,
    unansweredRooms: null,
    workers: null,
    ...(inference ? { inference } : {}),
  });
  it('reads credits used up from health or a blocking models check', () => {
    expect(inferenceView(health({ status: 'credits_exhausted', lastProbeAt: null, lastResult: 'credit' }), null).state).toBe('exhausted');
    expect(inferenceView(null, pre([check('models', 'inference', 'block', 'Inference credits are used up')])).state).toBe('exhausted');
  });
  it("is unknown when the API only says 'unchecked'", () => {
    expect(inferenceView(health(), pre([check('models', 'inference', 'unchecked', 'not probed')])).state).toBe('unknown');
  });
});

describe('workers', () => {
  it('reads load as a share, and above 1 as a count of slots', () => {
    expect(loadShare({ load: 0.3, slots: 4 })).toBeCloseTo(0.3);
    expect(loadWords({ load: 0.3, slots: 4 })).toBe('30%');
    expect(loadWords({ load: 1, slots: 4 })).toBe('100% (full)');
    expect(loadShare({ load: 2, slots: 4 })).toBe(0.5);
    expect(loadWords({ load: 2, slots: 4 })).toBe('2 of 4 slots');
    expect(loadWords({ load: null, slots: null })).toBe('Not reported');
  });
  it('knows draining, full and unreported', () => {
    expect(workerState(worker({ id: 'a', drainingSince: 'x' }))).toBe('draining');
    expect(workerState(worker({ id: 'a', load: 1 }))).toBe('full');
    expect(workerState(worker({ id: 'a', reportedAt: null }))).toBe('unreported');
    expect(workerState(worker({ id: 'a' }))).toBe('accepting');
  });
  it('finds the last worker of a role taking calls', () => {
    const list = [worker({ id: 'a' }), worker({ id: 'b', drainingSince: 'x' }), worker({ id: 'i', role: 'intake' })];
    expect(othersTakingCalls(list, 'a')).toEqual([]);
    expect(othersTakingCalls([...list, worker({ id: 'c' })], 'a').map((w) => w.id)).toEqual(['c']);
  });
});

describe('stage medians', () => {
  it('interpolates quantiles', () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([100, 200, 300], 0.5)).toBe(200);
    expect(quantile([100, 200], 0.5)).toBe(150);
  });
  it('pools sentences per direction and stage, and derives a total when none was sent', () => {
    const rows: StageRow[] = [
      { direction: 'caller', stage: 'stt', ms: 200, recordedAt: 't1' },
      { direction: 'caller', stage: 'llm', ms: 500, recordedAt: 't1' },
      { direction: 'caller', stage: 'stt', ms: 300, recordedAt: 't2' },
      { direction: 'caller', stage: 'llm', ms: 700, recordedAt: 't2' },
      { direction: 'operator', stage: 'stt', ms: 250, recordedAt: 't3' },
    ];
    const s = aggregateStages(rows);
    expect(s.find((x) => x.direction === 'caller' && x.stage === 'stt')).toMatchObject({ n: 2, median: 250 });
    expect(s.find((x) => x.direction === 'caller' && x.stage === 'total')).toMatchObject({ n: 2, median: 850 });
    expect(s[0]?.stage).toBe('stt');
    expect(s[s.length - 1]?.stage).toBe('total');
  });
  it('maps with a concurrency limit, keeping order', async () => {
    let inFlight = 0;
    let most = 0;
    const out = await mapLimited([1, 2, 3, 4, 5], 2, async (n) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
    expect(most).toBeLessThanOrEqual(2);
  });
});
