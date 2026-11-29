import type { AgentServer, JobRequest } from '@livekit/agents';
import os from 'node:os';
import { deskClient } from './deskClient.ts';

/**
 * Admission for a self-hosted interpreter worker (docs/scaling.md). Load is normalized so 1.0 means
 * full, by whichever limit binds first:
 *   - CPU: `cpuShare` of the machine (0.7, LiveKit's default threshold);
 *   - job slots: a fixed number of calls, from the measured CPU cost of one call. CPU alone reacts
 *     late: a call accepted at low CPU only costs its share once people start talking.
 * Draining: the worker reports itself full and refuses every job outright, so a replacement for one
 * of its calls always lands on another worker. A load report alone is too slow to steer that.
 *
 * LiveKit Cloud agent hosting replaces a custom load function with its CPU default; this is for
 * self-hosting.
 */
export function capacity({
  slots,
  cpuShare = 0.7,
  warmupMs = Number(process.env.INTERPRETER_WARMUP_MS ?? 15_000),
  now = () => performance.now(),
  cpu,
}: {
  slots: number;
  cpuShare?: number;
  /**
   * Full until its pre-started job processes have loaded. The SDK gives each one at most 10 s
   * (initializeProcessTimeout) and offers no public "ready" signal; a job sent to a worker 8 s old was
   * seen to arrive after the 20 s join limit.
   */
  warmupMs?: number;
  now?: () => number;
  /** Busy share of the machine, 0 to 1. Measured from os.cpus() unless given (tests). */
  cpu?: () => number;
}) {
  const started = now();
  let warmedUp = warmupMs <= 0;
  const desk = deskClient();
  let me: string | undefined;
  let server: AgentServer | undefined;
  let draining = false;
  /** The last load reported to LiveKit, also reported to the API for operations. */
  let lastLoad: number | undefined;
  const startDraining = () => {
    if (draining) return;
    draining = true;
    console.log(`worker ${me}: draining; LiveKit told it is full, calls handing over`);
    // The SDK's drain tells LiveKit at once that this worker is full, closes idle job processes and
    // waits for the running jobs, which hand over in seconds.
    void server?.drain().catch(() => {});
  };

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

  // The drain flag lives in the API, so an orchestrator, an operator or our own SIGTERM can set it.
  const poll = setInterval(() => {
    if (!me || !desk) return;
    desk
      .workerDraining(me, { role: 'interpreter', slots, ...(lastLoad !== undefined ? { load: lastLoad } : {}) })
      .then((d) => d && startDraining())
      .catch(() => {}); // API unreachable: keep the last answer
  }, 1000);
  poll.unref();

  // Linux and Kubernetes: SIGTERM asks the API to drain us. (On Windows a SIGTERM from another process
  // kills outright, so there a script asks the API instead: scripts/drain.ts.) The SDK's own SIGTERM
  // handler then waits for our jobs, which hand over in seconds instead of running to the call's end.
  process.on('SIGTERM', () => {
    if (me && desk) void desk.drainWorker(me).catch(() => {});
  });

  return {
    load: async (worker: AgentServer): Promise<number> => {
      if (me !== worker.id) console.log(`worker ${worker.id}: admission by CPU (${cpuShare * 100}% of ${os.cpus().length} cores) and ${slots} call slots`);
      me = worker.id;
      server = worker;
      if (draining) return 1;
      if (!warmedUp) {
        if (now() - started < warmupMs) return 1;
        warmedUp = true;
        console.log(`worker ${worker.id}: warmed up; taking jobs`);
      }
      lastLoad = Math.max((cpu ?? busy)() / cpuShare, worker.activeJobs.length / slots);
      return lastLoad;
    },
    request: async (req: JobRequest): Promise<void> => {
      // Ask at the moment of the request, not the last poll: the API dispatches a standby as soon as it
      // sees the drain, which can be before this worker's next poll. (A failed check keeps the last answer.)
      if (me && desk && !draining && (await desk.workerDraining(me).catch(() => false))) startDraining();
      if (draining) {
        console.log(`worker ${me}: draining; refused a job`);
        return req.reject();
      }
      await req.accept();
    },
  };
}
