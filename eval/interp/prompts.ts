/**
 * Prompt variants for numbers, measured on the transcripts a full eval run stored (no audio needed).
 * Each variant is an extra system line on the interpreter's own prompt.
 *   tsx --env-file=.env eval/interp/prompts.ts [results file]
 */
import { BUILT_IN, guardFor } from '@desk/packs';

/** These evals measure the clinic pack. */
const guard = guardFor(BUILT_IN.clinic!);
const extract = guard.extract.bind(guard);
const compare = guard.compare.bind(guard);
import { initializeLogger, type llm } from '@livekit/agents';
import { makeLLM } from '../../apps/interpreter/src/models.ts';
import { readdirSync, readFileSync } from 'node:fs';
import { type Lang, translateOnce } from '../../apps/interpreter/src/translate.ts';
import { saveResults } from '../models/common.ts';

initializeLogger({ pretty: false, level: 'error' });
const file = process.argv[2] ?? `eval/results/${readdirSync('eval/results').filter((f) => f.startsWith('interp-2')).sort().at(-1)}`;
const { rows, cases } = JSON.parse(readFileSync(file, 'utf8')) as {
  rows: Array<{ case: string; transcript: string; transcriptIntact: boolean }>;
  cases: Array<{ id: string; lang: Lang; text: string }>;
};
const VARIANTS: Record<string, string | undefined> = {
  baseline: undefined,
  words: 'Say every number in the words of the language you translate into. Never leave a number, unit or time in the original language.',
  digits: 'Write every number as digits (for example 500, 38, 2:30), and units as words in the language you translate into.',
};
const REPEATS = 2;
const model = makeLLM({ low: true }) as llm.LLM;
// Only transcripts that were heard right: a misheard dose is a speech-to-text failure, not a prompt one.
const seen = new Set<string>();
const inputs = rows.filter((r) => r.transcriptIntact && !seen.has(r.case + r.transcript) && seen.add(r.case + r.transcript));
// LiveKit Inference limits LLM requests per minute per project; stay well under it.
const PACE_MS = 1000;

const jobs = Object.entries(VARIANTS).flatMap(([variant, rule]) =>
  inputs.flatMap((r) => Array.from({ length: REPEATS }, () => ({ variant, rule, r, c: cases.find((c) => c.id === r.case)! }))),
);
const results: Array<{ variant: string; case: string; out: string; intact: boolean }> = [];
let next = 0;
await Promise.all(
  Array.from({ length: 1 }, async () => {
    while (next < jobs.length) {
      await new Promise((r) => setTimeout(r, PACE_MS));
      const { variant, rule, r, c } = jobs[next++]!;
      const to: Lang = c.lang === 'es' ? 'en' : 'es';
      const out = await translateOnce(model, { text: r.transcript, from: c.lang, to, speaker: c.lang === 'es' ? 'patient' : 'staff member', ...(rule ? { correction: rule } : {}) });
      if (!out) throw new Error('empty translation: rate limited? (the SDK ends the stream empty on a 429)');
      results.push({ variant, case: c.id, out, intact: compare(extract(c.text, c.lang), extract(out, to)).blocking.length === 0 });
    }
  }),
);
const table = Object.keys(VARIANTS).map((variant) => {
  const rs = results.filter((x) => x.variant === variant);
  const wrong = rs.filter((x) => !x.intact);
  return { variant, translations: rs.length, intact: rs.length - wrong.length, wrong: wrong.length, wrongCases: [...new Set(wrong.map((w) => w.case))].join(' ') };
});
console.table(table);
for (const w of results.filter((x) => !x.intact).slice(0, 12)) console.log(`${w.variant.padEnd(8)} ${w.case}  ${w.out}`);
console.log(`saved ${saveResults('interp-prompts', { source: file, table, results })}`);
process.exit(0);
