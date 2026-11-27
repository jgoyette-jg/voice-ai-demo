import { ServerOptions, cli } from '@livekit/agents';
import { fileURLToPath } from 'node:url';
import { capacity } from './capacity.ts';

/** Calls per worker: from the measured CPU cost of one interpreted call (docs/scaling.md). */
const SLOTS = Number(process.env.INTERPRETER_SLOTS ?? 4);
const admission = capacity({ slots: SLOTS });

// The job entrypoint is a separate file because each job process imports it.
// Runs under scripts/supervise.ts, which restarts it when its pre-started job processes have died.
cli.runApp(
  new ServerOptions({
    agent: fileURLToPath(new URL('./agent.ts', import.meta.url)),
    // A different name lets an experiment worker take only the jobs dispatched to it.
    agentName: process.env.INTERPRETER_AGENT_NAME ?? 'interpreter',
    loadFunc: admission.load,
    loadThreshold: 1, // load is normalized: 1.0 is full by CPU or by slots
    requestFunc: admission.request,
    // A second worker on one machine (handover tests) needs its own health port.
    ...(process.env.INTERPRETER_PORT ? { port: Number(process.env.INTERPRETER_PORT) } : {}),
  }),
);
