import type { AgentServer } from '@livekit/agents';
import os from 'node:os';

/**
 * A worker's load, normalized so 1.0 means full, by whichever limit binds first (docs/scaling.md):
 *   - CPU: `cpuShare` of the machine (0.7, LiveKit's default threshold);
 *   - job slots: a fixed number of calls. CPU alone reacts late: a call accepted at low CPU only costs
 *     its share once people start talking, so a burst lands on one worker before its CPU rises.
 * Used by both worker types; the interpreter adds warm-up and draining on top (capacity.ts).
 */
export function slotLoad({ slots, cpuShare = 0.7, cpu }: { slots: number; cpuShare?: number; cpu?: () => number }) {
  let previous = os.cpus();
  const busy = (): number => {
    const now = os.cpus();
    let idle = 0;
    let total = 0;
    now.forEach((c, i) => {
      const p = previous[i];
      if (!p) return;
      const sum = (t: os.CpuInfo['times']) => t.user + t.nice + t.sys + t.idle + t.irq;
      idle += c.times.idle - p.times.idle;
      total += sum(c.times) - sum(p.times);
    });
    previous = now;
    return total > 0 ? 1 - idle / total : 0;
  };
  return {
    slots,
    cpuShare,
    /** Busy share of the machine over the last interval / cpuShare, or active jobs / slots: the larger. */
    of: (worker: AgentServer): number => Math.max((cpu ?? busy)() / cpuShare, worker.activeJobs.length / slots),
  };
}
