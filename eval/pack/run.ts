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
 *   --no-judge                       skip the MQM judge (guard and chrF only)
 *
 * Reported (docs/evals.md): sentences intact with a Wilson interval; chrF against each reference;
 * MQM errors by category and severity from an LLM judge, including the omissions and additions the
 * guard cannot see. A sentence passes when the guard would speak it and the judge marks nothing
 * critical.
 */
import { builtIn, evalsOf, glossaryText, languagesOf, MIN_EVAL_CASES, type Pack } from '@desk/packs';
import { initializeLogger } from '@livekit/agents';
import { makeLLM, modelSource } from '../../apps/interpreter/src/models.ts';
import { guardedTranslate, translateOnce } from '../../apps/interpreter/src/translate.ts';
import { chrF, intervalWords, percentile, wilson } from '@desk/domain';
import { saveResults } from '../models/common.ts';
import { annotate, judgeModel, MQM_CATEGORIES, type MqmError, penaltyOf } from './mqm.ts';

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
  // The newest published version: the one waiting for this eval before calls get it.
  const res = await fetch(`${api}/internal/packs/${id}/latest`, { headers });
  if (!res.ok) throw new Error(`pack ${id}: ${res.status} ${await res.text()}`);
  return (await res.json()) as Pack;
}

const pack = await load();
const body = pack.body;
const cases = evalsOf(body);
const { staff } = languagesOf(body);
const model = makeLLM();
const withJudge = !process.argv.includes('--no-judge');
console.log(`pack ${pack.id}@${pack.version}: ${cases.length} sentences, models ${modelSource()}${withJudge ? `, MQM judge ${judgeModel()}` : ''}`);

interface CaseResult {
  id: string;
  from: string;
  to: string;
  source: string;
  reference: string;
  passed: boolean;
  why?: string;
  translation?: string;
  retried?: boolean;
  ms: number;
  /** Character F-score against the pack's reference, 0 to 100. */
  chrF: number;
  /** MQM errors the judge marked; null when the judge did not run or failed. */
  mqm: MqmError[] | null;
  judgeError?: string;
}

const report: CaseResult[] = [];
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
  const translation = verdict.voice ? verdict.text : (verdict.attempts.at(-1) ?? '');
  let mqm: MqmError[] | null = null;
  let judgeError: string | undefined;
  if (withJudge && translation) {
    mqm = await annotate({ setting: body.interpretation.setting, sourceLanguage: c.lang, targetLanguage: c.to, source: c.text, translation, reference: c.translation, termBase: glossaryText(body) }).catch((err: unknown) => {
      judgeError = err instanceof Error ? err.message : String(err);
      return null;
    });
  }
  const critical = (mqm ?? []).filter((e) => e.severity === 'critical');
  // A sentence passes when the guard would speak it and the judge found nothing critical in it.
  const why = !verdict.voice
    ? verdict.reasons.join('; ')
    : critical.length
      ? `MQM critical: ${critical.map((e) => `${e.category} "${e.span}" (${e.explanation})`).join('; ')}`
      : verdict.retried
        ? 'voiced after one retry'
        : undefined;
  const passed = verdict.voice && critical.length === 0;
  report.push({ id: c.id, from: c.lang, to: c.to, source: c.text, reference: c.translation, passed, ...(why ? { why } : {}), translation, ...(verdict.voice ? { retried: verdict.retried } : {}), ms, chrF: chrF(translation, c.translation), mqm, ...(judgeError ? { judgeError } : {}) });
  const marks = (mqm ?? []).map((e) => `${e.severity}:${e.category}`).join(', ');
  console.log(`  ${passed ? 'ok  ' : verdict.voice ? 'MQM ' : 'HELD'}  ${c.id}  chrF ${chrF(translation, c.translation).toFixed(0).padStart(3)}  ${translation}${marks ? `\n        ${marks}` : ''}${!verdict.voice ? `\n        ${why}` : ''}${judgeError ? `\n        judge failed: ${judgeError}` : ''}`);
}

// ---- Summary: intervals, not bare rates; MQM by category and severity; chrF as a distribution. ----
const failures = report.filter((r) => !r.passed).length;
const guardHeld = report.filter((r) => r.why && !r.why.startsWith('MQM') && !r.why.startsWith('voiced')).length;
const judged = report.filter((r) => r.mqm !== null);
const errors = judged.flatMap((r) => r.mqm!);
const passed = failures === 0 && cases.length >= MIN_EVAL_CASES && (!withJudge || judged.length === report.length);
const chrfs = report.map((r) => r.chrF);
const summary = {
  intact: intervalWords(wilson(cases.length - failures, cases.length)),
  guardVoiced: intervalWords(wilson(cases.length - guardHeld, cases.length)),
  chrF: { mean: Number((chrfs.reduce((a, b) => a + b, 0) / chrfs.length).toFixed(1)), p10: Number(percentile(chrfs, 10)!.toFixed(1)) },
  mqm: withJudge
    ? {
        judge: judgeModel(),
        judged: judged.length,
        meanPenalty: Number((judged.reduce((s, r) => s + penaltyOf(r.mqm!), 0) / Math.max(1, judged.length)).toFixed(2)),
        bySeverity: Object.fromEntries((['critical', 'major', 'minor'] as const).map((s) => [s, errors.filter((e) => e.severity === s).length])),
        byCategory: Object.fromEntries(MQM_CATEGORIES.map((c) => [c, errors.filter((e) => e.category === c).length]).filter(([, n]) => n)),
        withConsequence: intervalWords(wilson(judged.filter((r) => r.mqm!.some((e) => e.consequence)).length, judged.length)),
      }
    : null,
};
const path = saveResults(`pack-${pack.id}`, { pack: pack.id, version: pack.version, models: modelSource(), passed, summary, report });
console.log(`\n${summary.intact} intact (spoken by the guard and nothing critical to the judge): ${passed ? 'PASSED' : 'FAILED'}`);
console.log(`guard voiced ${summary.guardVoiced}; chrF mean ${summary.chrF.mean}, 10th percentile ${summary.chrF.p10}`);
if (summary.mqm) {
  console.log(`MQM (${summary.mqm.judge}): mean penalty ${summary.mqm.meanPenalty} per sentence; ${JSON.stringify(summary.mqm.bySeverity)}; ${JSON.stringify(summary.mqm.byCategory)}`);
  console.log(`sentences with an error of consequence: ${summary.mqm.withConsequence}`);
}
if (cases.length < MIN_EVAL_CASES) console.log(`fewer than ${MIN_EVAL_CASES} sentences: cannot pass`);
console.log(path);

if (!useBuiltIn && api) {
  // Only what the screen needs: ids, pass or fail, and why. Translations stay in the local results file.
  const res = await fetch(`${api}/internal/packs/${pack.id}/evals`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ version: pack.version, passed, cases: cases.length, failures, report: report.map(({ id, passed, why }: CaseResult) => ({ id, passed, ...(why ? { why: why.slice(0, 500) } : {}) })) }),
  });
  console.log(res.ok ? `recorded against ${pack.id}@${pack.version}${passed ? ': it can now be enabled on the pack page' : ''}` : `not recorded: ${res.status} ${await res.text()}`);
}
process.exit(passed ? 0 : 1);
