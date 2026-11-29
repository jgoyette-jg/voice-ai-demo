import { describe, expect, it } from 'vitest';
import { capacity } from '../src/capacity.ts';

const worker = (jobs: number) => ({ id: 'W1', activeJobs: Array.from({ length: jobs }) }) as never;

describe('admission', () => {
  it('reports full until the warm-up has passed, then by job slots', async () => {
    let t = 0;
    const c = capacity({ slots: 4, warmupMs: 15_000, now: () => t });
    expect(await c.load(worker(0))).toBe(1);
    t = 15_000;
    const load = await c.load(worker(2));
    expect(load).toBeGreaterThanOrEqual(0.5); // 2 of 4 slots, or CPU if higher
    expect(load).toBeLessThan(1);
  });
  it('is full at the slot count, whatever the CPU', async () => {
    const c = capacity({ slots: 4, warmupMs: 0 });
    expect(await c.load(worker(4))).toBeGreaterThanOrEqual(1);
  });
});
