/**
 * Runs an agent worker and restarts it when it stops being able to take calls.
 *   tsx --env-file=.env scripts/supervise.ts apps/intake/src/worker.ts
 *
 * Why: in agents-js 1.10.1 a worker keeps pre-started job processes (4 by default in production; a
 * setting of 0 is ignored because the SDK reads it with `||`). Each exits as "orphaned" if it hears
 * nothing from the worker for 15 s, which a laptop sleep or a long host stall causes. The dead ones stay
 * in the queue, and each new call is handed to one and fails with ERR_IPC_CHANNEL_CLOSED, while the
 * worker stays registered and its health endpoint says OK. Reproduced by freezing the worker for 25 s:
 * the next call took 39.5 s to be answered. Restarting the worker is the only clean way out.
 *
 * On Windows, stopping the child is abrupt (no drain): calls it was handling end with it, and the API's
 * reconciler then replaces the interpreter or re-sends the intake. On Linux the worker would drain.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [worker, ...rest] = process.argv.slice(2);
if (!worker) throw new Error('usage: supervise.ts <worker.ts> [args]');
const args = rest.length ? rest : ['start'];

/** Log messages that mean this worker can no longer launch jobs. */
const BROKEN = ['ERR_IPC_CHANNEL_CLOSED', 'error launching job'];
const HEALTHY_AFTER_MS = 60_000; // a run this long resets the backoff

let child: ChildProcess | undefined;
let stopping = false;
let backoffMs = 1000;

function start(): void {
  const startedAt = Date.now();
  console.log(`[supervise] starting ${worker}`);
  // Same Node flags as this process, so the TypeScript loader carries over.
  const c = spawn(process.execPath, [...process.execArgv, worker!, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  child = c;
  let restarting = false;
  const watch = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) =>
    createInterface({ input: stream }).on('line', (line) => {
      out.write(line + '\n');
      const reason = BROKEN.find((b) => line.includes(b));
      if (reason && !restarting && !stopping) {
        restarting = true;
        console.error(`[supervise] worker reported "${reason}"; restarting it`);
        c.kill(); // a worker in this state has no healthy jobs left to drain
      }
    });
  watch(c.stdout!, process.stdout);
  watch(c.stderr!, process.stderr);
  c.on('exit', (code, signal) => {
    if (stopping) process.exit(code ?? 0);
    backoffMs = Date.now() - startedAt > HEALTHY_AFTER_MS ? 1000 : Math.min(backoffMs * 2, 30_000);
    console.error(`[supervise] worker exited (${signal ?? code}); restarting in ${backoffMs / 1000}s`);
    setTimeout(start, backoffMs);
  });
}

// Pass a shutdown request on, so the worker drains its calls, then exit with it.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopping = true;
    if (!child || child.exitCode !== null) process.exit(0);
    child.kill(signal);
  });
}

start();
