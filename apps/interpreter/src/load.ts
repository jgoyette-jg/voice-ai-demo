import type { AgentServer } from '@livekit/agents';
import os from 'node:os';

/**
 * A worker's load, normalized so 1.0 means full, by whichever limit binds first (docs/scaling.md):
 *   - warm-up: full until its pre-started job processes have loaded. The SDK registers a worker at once,
 *     gives each process at most 10 s (initializeProcessTimeout) and offers no public "ready" signal; a
 *     job sent to a worker 8 s old was seen to arrive after the 20 s join limit;
 *   - CPU: `cpuShare` of the machine (0.7, LiveKit's default threshold);
 *   - job slots: a fixed number of calls. CPU alone reacts late: a call accepted at low CPU only costs
 *     its share once people start talking, so a burst lands on one worker before its CPU rises.
 * Used by both worker types; the interpreter adds draining on top (capacity.ts).
 */
export function slotLoad({
  slots,
  cpuShare = 0.7,
  cpu,
  warmupMs = 15_000,
  now = () => performance.now(),
}: {
  slots: number;
  cpuShare?: number;
  /** Busy share of the machine, 0 to 1. Measured from os.cpus() unless given (tests). */
  cpu?: () => number;
  warmupMs?: number;
  now?: () => number;
}) {
  const started = now();
  let warmedUp = warmupMs <= 0;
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
    /** 1 while warming up; then busy share of the machine / cpuShare, or active jobs / slots: the larger. */
    of: (worker: AgentServer): number => {
      if (!warmedUp) {
        if (now() - started < warmupMs) return 1;
        warmedUp = true;
        console.log(`worker ${worker.id}: warmed up; taking jobs`);
      }
      return Math.max((cpu ?? busy)() / cpuShare, worker.activeJobs.length / slots);
    },
  };
}
