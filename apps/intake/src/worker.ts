import { ServerOptions, cli } from '@livekit/agents';
import { slotLoad } from '@desk/interpreter/load.ts';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

/**
 * Calls per intake worker. Not measured yet: an intake call is one STT stream, an LLM and TTS, about
 * half an interpreted call's work, so twice the interpreter's 4 (docs/scaling.md).
 */
const SLOTS = Number(process.env.INTAKE_SLOTS ?? 8);
// Full for its first 15 s, until its pre-started job processes have loaded (load.ts): a call sent
// sooner can be lost before the job starts.
const load = slotLoad({ slots: SLOTS, warmupMs: Number(process.env.INTAKE_WARMUP_MS ?? 15_000) });
/** The worker id last announced: a new id means it registered again (after a reconnect). */
let announced = '';

// The job entrypoint is a separate file because each job process imports it.
// Runs under scripts/supervise.ts, which restarts it when its pre-started job processes have died.
cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(new URL('./agent.ts', import.meta.url)),
    agentName: 'intake',
    port: 8082,
    // Full while warming up, then by CPU or by call slots, whichever comes first: a burst of ringing
    // calls spreads across workers before their CPU rises. Draining stays the SDK's own (stop taking jobs, wait for calls).
    loadFunc: async (worker) => {
      if (announced !== worker.id) console.log(`worker ${worker.id}: admission by CPU (${load.cpuShare * 100}% of ${os.cpus().length} cores) and ${SLOTS} call slots`);
      announced = worker.id;
      return load.of(worker);
    },
    loadThreshold: 1, // load is normalized: 1.0 is full by CPU or by slots
  }),
);
