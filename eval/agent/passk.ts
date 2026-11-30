/**
 * The intake's real-model tests, run k times, reported as pass^k (tau-bench, arXiv 2406.12045): the
 * chance that every one of k independent tries succeeds. One green run of an LLM agent says little; a
 * desk taking hundreds of calls needs the agent to do the right thing every time.
 *
 *   pnpm eval:agent [k=4]
 *
 * Each run is `pnpm test:agent` (apps/intake/test/intake.test.ts) with the JSON reporter. Results:
 * eval/results/agent-passk-*.json, with each test's passes out of k and pass^1 to pass^k.
 */
import { intervalWords, passHatK, wilson } from '@desk/domain';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveResults } from '../models/common.ts';

const k = Number(process.argv[2] ?? 4);
if (!Number.isInteger(k) || k < 1) throw new Error('usage: pnpm eval:agent [k]');

const passes = new Map<string, number>();
const runs: Array<{ run: number; passed: number; failed: number; seconds: number }> = [];
for (let run = 1; run <= k; run++) {
  const out = join(tmpdir(), `agent-run-${process.pid}-${run}.json`);
  const started = Date.now();
  // One command string: pnpm is a .cmd on Windows, which needs a shell. Nothing in it comes from input.
  spawnSync(`pnpm exec vitest run -c vitest.agent.config.ts --reporter=json --outputFile="${out}"`, { stdio: 'ignore', shell: true });
  const report = JSON.parse(readFileSync(out, 'utf8')) as { testResults: Array<{ assertionResults: Array<{ fullName: string; status: string }> }> };
  rmSync(out, { force: true });
  let passed = 0;
  let failed = 0;
  for (const t of report.testResults.flatMap((f) => f.assertionResults)) {
    const ok = t.status === 'passed';
    passes.set(t.fullName, (passes.get(t.fullName) ?? 0) + (ok ? 1 : 0));
    ok ? passed++ : failed++;
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  runs.push({ run, passed, failed, seconds });
  console.log(`run ${run}/${k}: ${passed} passed, ${failed} failed (${seconds} s)`);
}

const tasks = [...passes.entries()].map(([name, c]) => ({ name, n: k, c }));
const curve = Array.from({ length: k }, (_, i) => ({ k: i + 1, passHatK: Number(passHatK(tasks, i + 1).toFixed(3)) }));
const totalPasses = tasks.reduce((s, t) => s + t.c, 0);
console.log('\nper test (passes out of k):');
for (const t of tasks) console.log(`  ${t.c}/${k}${t.c < k ? '  INCONSISTENT' : '            '}  ${t.name}`);
console.log(`\npass^1 ${intervalWords(wilson(totalPasses, tasks.length * k))}`);
console.log(curve.map((p) => `pass^${p.k} ${(p.passHatK * 100).toFixed(1)}%`).join('   '));
// The tests are the sample here: how many got every one of k tries right, with its interval.
console.log(`tests right on all ${k} tries: ${intervalWords(wilson(tasks.filter((t) => t.c === k).length, tasks.length))}`);
console.log(saveResults('agent-passk', { k, runs, tests: tasks, curve }));
