/**
 * A pack's own eval: `pnpm eval:pack <id>`. Each of the pack's sentences is translated by the live
 * models through the same guarded path a call uses (guardedTranslate: the pack's guard, one
 * constrained retry, never voiced if a number, unit, term or identifier changed). A sentence passes
 * when its translation would have been spoken.
 *
 * The result is recorded with the API against the pack's live version; the pack can be enabled
 * (take calls) only when the latest run of that version passed. Text only: what this measures is
 * the pack's vocabulary against the translation model, not speech-to-text on a phone line.
 *
 *   pnpm eval:pack claims            the active version, from the API
 *   pnpm eval:pack claims --builtin  the copy in packages/packs/seed (nothing is recorded)
 */
import { builtIn, evalsOf, languagesOf, MIN_EVAL_CASES, type Pack } from '@desk/packs';
import { initializeLogger } from '@livekit/agents';
import { makeLLM, modelSource } from '../../apps/interpreter/src/models.ts';
import { guardedTranslate, translateOnce } from '../../apps/interpreter/src/translate.ts';
import { saveResults } from '../models/common.ts';

initializeLogger({ pretty: false, level: 'error' });

const id = process.argv[2];
const useBuiltIn = process.argv.includes('--builtin');
if (!id || id.startsWith('-')) {
  console.error('usage: pnpm eval:pack <pack id> [--builtin]');
  process.exit(2);
}

const api = process.env.API_URL;
const headers = { 'x-internal-token': process.env.INTERNAL_TOKEN ?? '', 'content-type': 'application/json' };

async function load(): Promise<Pack> {
  if (useBuiltIn) {
    const pack = builtIn(id!);
    if (!pack) throw new Error(`no built-in pack "${id}"`);
    return pack;
  }
  if (!api) throw new Error('API_URL is not set (or pass --builtin)');
  const res = await fetch(`${api}/internal/packs/${id}`, { headers });
  if (!res.ok) throw new Error(`pack ${id}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Pack;
}

const pack = await load();
const body = pack.body;
const cases = evalsOf(body);
const { staff } = languagesOf(body);
const model = makeLLM();
console.log(`pack ${pack.id}@${pack.version}: ${cases.length} sentences, models ${modelSource()}`);

const report: Array<{ id: string; passed: boolean; why?: string; translation?: string; retried?: boolean; ms: number }> = [];
for (const c of cases) {
  const started = performance.now();
  const verdict = await guardedTranslate((r) => translateOnce(model, r), {
    text: c.text,
    from: c.lang,
    to: c.to,
    speaker: c.lang === staff ? body.interpretation.staff : body.interpretation.caller,
    pack: body,
  });
  const ms = Math.round(performance.now() - started);
  if (verdict.voice) {
    report.push({ id: c.id, passed: true, translation: verdict.text, retried: verdict.retried, ...(verdict.retried ? { why: 'voiced after one retry' } : {}), ms });
    console.log(`  ok    ${c.id}${verdict.retried ? ' (after a retry)' : ''}  ${verdict.text}`);
  } else {
    const why = verdict.reasons.join('; ');
    report.push({ id: c.id, passed: false, why, translation: verdict.attempts.at(-1) ?? '', ms });
    console.log(`  HELD  ${c.id}  ${why}\n        ${verdict.attempts.at(-1) ?? '(nothing came back)'}`);
  }
}

const failures = report.filter((r) => !r.passed).length;
const passed = failures === 0 && cases.length >= MIN_EVAL_CASES;
const path = saveResults(`pack-${pack.id}`, { pack: pack.id, version: pack.version, models: modelSource(), passed, report });
console.log(`\n${cases.length - failures}/${cases.length} intact: ${passed ? 'PASSED' : 'FAILED'}${cases.length < MIN_EVAL_CASES ? ` (fewer than ${MIN_EVAL_CASES} sentences)` : ''}  ${path}`);

if (!useBuiltIn && api) {
  // Only what the screen needs: ids, pass or fail, and why. Translations stay in the local results file.
  const res = await fetch(`${api}/internal/packs/${pack.id}/evals`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ version: pack.version, passed, cases: cases.length, failures, report: report.map(({ id, passed, why }) => ({ id, passed, ...(why ? { why } : {}) })) }),
  });
  console.log(res.ok ? `recorded against ${pack.id}@${pack.version}${passed ? ': it can now be enabled on the pack page' : ''}` : `not recorded: ${res.status} ${await res.text()}`);
}
process.exit(passed ? 0 : 1);
