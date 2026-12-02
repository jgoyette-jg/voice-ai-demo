/**
 * Runs the whole desk: API, intake and interpreter workers (supervised), and the operator screen.
 * One command, so no piece is left running old code after a change. Ctrl+C stops everything.
 *   pnpm dev
 *   pnpm dev --record     also records every call locally, one stereo WAV per call (apps/recorder);
 *                         use it for every call to a real phone, so there is audio to check afterwards
 *
 * The console shows warnings, errors and plain lines (scripts/logLine.ts). Every line, debug included,
 * goes whole to logs/dev-<start time>.log, so a call can be investigated after it ends.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { consoleLine } from './logLine.ts';

mkdirSync('logs', { recursive: true });
const logPath = `logs/dev-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
const logFile = createWriteStream(logPath, { flags: 'a' });
console.log(`full log: ${logPath}`);

// The recorder needs CALL_RECORDER=1 in every service: it lets the hidden 'recorder' past the
// operator's and interpreter's track locks.
const record = process.argv.includes('--record');
if (record) process.env.CALL_RECORDER = '1';

const tsx = [...process.execArgv];
const SERVICES: Array<{ name: string; args: string[]; cwd?: string }> = [
  { name: 'api', args: [...tsx, 'apps/api/src/main.ts'] },
  { name: 'intake', args: [...tsx, 'scripts/supervise.ts', 'apps/intake/src/worker.ts'] },
  { name: 'interpreter', args: [...tsx, 'scripts/supervise.ts', 'apps/interpreter/src/worker.ts'] },
  { name: 'web', args: ['../../node_modules/vite/bin/vite.js'], cwd: 'apps/web' },
  ...(record ? [{ name: 'recorder', args: [...tsx, 'apps/recorder/src/recorder.ts'] }] : []),
];
if (record) console.log('recording every call to recordings/<room>.wav (local testing only)');
const width = Math.max(...SERVICES.map((s) => s.name.length));
const children: ChildProcess[] = [];
let stopping = false;

for (const s of SERVICES) {
  const c = spawn(process.execPath, s.args, { cwd: s.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(c);
  const label = `[${s.name.padEnd(width)}]`;
  for (const stream of [c.stdout!, c.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      logFile.write(`${s.name} ${line}\n`);
      const shown = consoleLine(line);
      if (shown !== null) console.log(`${label} ${shown}`);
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
