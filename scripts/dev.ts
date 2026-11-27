/**
 * Runs the whole desk: API, intake and interpreter workers (supervised), and the operator screen.
 * One command, so no piece is left running old code after a change. Ctrl+C stops everything.
 *   pnpm dev
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const tsx = [...process.execArgv];
const SERVICES: Array<{ name: string; args: string[]; cwd?: string }> = [
  { name: 'api', args: [...tsx, 'apps/api/src/main.ts'] },
  { name: 'intake', args: [...tsx, 'scripts/supervise.ts', 'apps/intake/src/worker.ts'] },
  { name: 'interpreter', args: [...tsx, 'scripts/supervise.ts', 'apps/interpreter/src/worker.ts'] },
  { name: 'web', args: ['../../node_modules/vite/bin/vite.js'], cwd: 'apps/web' },
];
const width = Math.max(...SERVICES.map((s) => s.name.length));
const children: ChildProcess[] = [];
let stopping = false;

for (const s of SERVICES) {
  const c = spawn(process.execPath, s.args, { cwd: s.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(c);
  const label = `[${s.name.padEnd(width)}]`;
  for (const stream of [c.stdout!, c.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      // Agent workers log JSON at debug and info; show warnings and errors, and plain lines.
      const level = /^\{"level":(\d+)/.exec(line)?.[1];
      if (level && Number(level) < 40) return;
      console.log(`${label} ${line.length > 400 ? `${line.slice(0, 400)}…` : line}`);
    });
  }
  c.on('exit', (code) => {
    if (!stopping) {
      console.error(`${label} exited (${code}); stopping everything`);
      stop();
    }
  });
}

function stop() {
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGINT');
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
