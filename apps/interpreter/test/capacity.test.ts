import { describe, expect, it } from 'vitest';
import { capacity } from '../src/capacity.ts';

const worker = (jobs: number) => ({ id: 'W1', activeJobs: Array.from({ length: jobs }) }) as never;

describe('admission', () => {
  it('reports full until the warm-up has passed, then by job slots', async () => {
    let t = 0;
    const c = capacity({ slots: 4, warmupMs: 15_000, now: () => t, cpu: () => 0.1 });
    expect(await c.load(worker(0))).toBe(1);
    t = 15_000;
    const load = await c.load(worker(2));
    expect(load).toBe(0.5); // 2 of 4 slots; CPU at 10% of the machine is below that
  });
  it('is full by CPU before the slots run out', async () => {
    const c = capacity({ slots: 4, warmupMs: 0, cpu: () => 0.7 });
    expect(await c.load(worker(1))).toBe(1); // 70% of the machine is the threshold
  });
  it('is full at the slot count, whatever the CPU', async () => {
    const c = capacity({ slots: 4, warmupMs: 0, cpu: () => 0 });
    expect(await c.load(worker(4))).toBeGreaterThanOrEqual(1);
  });
});

describe('slotLoad (both worker types)', () => {
  it('is full while warming up, then by slots', async () => {
    const { slotLoad } = await import('../src/load.ts');
    let t = 0;
    const l = slotLoad({ slots: 8, warmupMs: 15_000, now: () => t, cpu: () => 0 });
    expect(l.of(worker(0))).toBe(1);
    t = 14_999;
    expect(l.of(worker(0))).toBe(1);
    t = 15_000;
    expect(l.of(worker(2))).toBe(0.25);
  });
  it('takes jobs at once with no warm-up', async () => {
    const { slotLoad } = await import('../src/load.ts');
    expect(slotLoad({ slots: 8, warmupMs: 0, cpu: () => 0 }).of(worker(0))).toBe(0);
  });
});
