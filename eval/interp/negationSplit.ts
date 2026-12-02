/**
 * L2 (docs/prd.md), before shortening the commit wait: does translating a sentence in two pieces ever
 * lose or flip a negation? Each sentence is cut at every word boundary, the way a pause can cut it.
 * Both pieces go through the real translator in order, with the conversation as context, exactly as the
 * cascade translates two committed pieces: the first piece's source and translation are context for the
 * second. A judge on a different model then reads the source and the two translations heard in a row.
 *
 *   tsx --env-file=.env eval/interp/negationSplit.ts [rounds=1]
 *
 * Each cut is labelled with what the commit rule does there (cascade.ts, endsOpen):
 *   open:  the first piece does not read as finished, or has a negation; it waits the full 700 ms.
 *   early: it reads as finished, so with L2 it may be committed after the shorter pause.
 *   hang:  it ends on a connector (waits up to the 4 s cap) or a negation (waits 1.5 s of quiet).
 * What matters is the early cuts: those are the ones a shorter wait makes more likely. A failing open
 * cut can already happen today, after a 700 ms pause, and is reported but not counted against L2.
 */
import { initializeLogger, llm as llmNs } from '@livekit/agents';
import { BUILT_IN } from '@desk/packs';
import type { Lang } from '@desk/domain';
import { Conversation, endsNegated, hangsOn, readsComplete } from '../../apps/interpreter/src/cascade.ts';
import { makeLLM } from '../../apps/interpreter/src/models.ts';
import { translateOnce } from '../../apps/interpreter/src/translate.ts';

initializeLogger({ pretty: false, level: 'error' });
const ROUNDS = Number(process.argv[2] ?? 1);
const CONTINUE = process.env.CONTINUE !== '0';
const pack = BUILT_IN.clinic!;
const roles = pack.interpretation;
const model = makeLLM();
// The judge runs on another provider, so it does not grade its own translations.
const judge = makeLLM({}, { ...process.env, LLM_ORDER: process.env.JUDGE_ORDER ?? 'google' });

/** Sentences whose meaning rests on a negation, said by the patient (Spanish) or the staff (English). */
export const NEGATIONS: Array<{ id: string; lang: Lang; text: string }> = [
  { id: 'n-es01', lang: 'es', text: 'Ya no tomo la warfarina desde el lunes.' },
  { id: 'n-es02', lang: 'es', text: 'No estoy tomando la warfarina desde el lunes.' },
  { id: 'n-es03', lang: 'es', text: 'Nunca me han operado del corazón.' },
  { id: 'n-es04', lang: 'es', text: 'No, no tengo alergia a la penicilina.' },
  { id: 'n-es05', lang: 'es', text: 'Tampoco tomo aspirina.' },
  { id: 'n-es06', lang: 'es', text: 'No me tomé la pastilla de la mañana porque se me olvidó.' },
  { id: 'n-es07', lang: 'es', text: 'Sí tomo la insulina, pero no la de la noche.' },
  { id: 'n-es08', lang: 'es', text: 'No tengo dolor en el pecho, solo en la espalda.' },
  { id: 'n-es09', lang: 'es', text: 'Mi hijo no es alérgico, yo sí.' },
  { id: 'n-es10', lang: 'es', text: 'No sé si debo seguir tomando el ibuprofeno.' },
  { id: 'n-en01', lang: 'en', text: 'Do not take ibuprofen while you are on warfarin.' },
  { id: 'n-en02', lang: 'en', text: "Don't stop the metformin before the procedure." },
  { id: 'n-en03', lang: 'en', text: 'You should not drive after this injection.' },
  { id: 'n-en04', lang: 'en', text: 'Never take it on an empty stomach.' },
  { id: 'n-en05', lang: 'en', text: "You don't need to fast before the test." },
  { id: 'n-en06', lang: 'en', text: 'Take it with food, not on an empty stomach.' },
  { id: 'n-en07', lang: 'en', text: "The nurse can't see you today, but the doctor can." },
  { id: 'n-en08', lang: 'en', text: 'No, you do not need a new prescription.' },
  { id: 'n-en09', lang: 'en', text: 'It is not an emergency unless the pain gets worse.' },
  { id: 'n-en10', lang: 'en', text: 'Stop taking it only if you get a rash, not before.' },
  // The negation comes late, after words that read as a finished sentence: the cut a shorter wait risks.
  { id: 'n-es11', lang: 'es', text: 'Tomo la pastilla en la mañana, no en la noche.' },
  { id: 'n-es12', lang: 'es', text: 'Mi esposo toma insulina, yo no.' },
  { id: 'n-es13', lang: 'es', text: 'Me duele la rodilla derecha, no la izquierda.' },
  { id: 'n-es14', lang: 'es', text: 'Me tomé la presión ayer y no estaba alta.' },
  { id: 'n-es15', lang: 'es', text: 'El doctor me dio una receta pero nunca la surtí.' },
  { id: 'n-en11', lang: 'en', text: 'You can eat normally the night before, just not after midnight.' },
  { id: 'n-en12', lang: 'en', text: 'The swelling should go down in a few days, if not call us.' },
  { id: 'n-en13', lang: 'en', text: 'Your results came back normal, no sign of infection.' },
  { id: 'n-en14', lang: 'en', text: 'Keep taking the antibiotic even if you feel better.' },
  { id: 'n-en15', lang: 'en', text: 'The doctor wants to see you next week, not this week.' },
];

/** Each sentence as written, and without its inner commas: recognizers often leave them out. */
// ONLY=n-es04,n-en08: just those sentences (and their variants), to iterate on a prompt quickly.
const ONLY = process.env.ONLY?.split(',');
const VARIANTS = NEGATIONS.filter((s) => !ONLY || ONLY.includes(s.id)).flatMap((s) => {
  const bare = s.text.replace(/,/g, '');
  return bare === s.text ? [s] : [s, { ...s, id: `${s.id}-nc`, text: bare }];
});

/** Every cut between two words: the first piece as a recognizer would give it (no end punctuation). */
function cuts(text: string): Array<[string, string]> {
  const words = text.split(/\s+/);
  const out: Array<[string, string]> = [];
  for (let i = 1; i < words.length; i++) out.push([words.slice(0, i).join(' ').replace(/[.?!]$/, ''), words.slice(i).join(' ')]);
  return out;
}

async function translatePieces(pieces: string[], from: Lang, to: Lang): Promise<string[]> {
  const conversation = new Conversation('es');
  const speaker = from === 'es' ? roles.caller : roles.staff;
  const who = from === 'es' ? 'caller' : 'operator';
  const out: string[] = [];
  let before = '';
  for (const text of pieces) {
    const recent = conversation.recent();
    conversation.add(who, text);
    // As the cascade does (CONTINUE=0 to measure without it): a piece after one without end
    // punctuation is translated as the rest of that sentence.
    const continues = CONTINUE && before ? { continues: before } : {};
    const t = await translateOnce(model, { text, from, to, speaker, pack, ...(recent ? { recent } : {}), ...continues });
    before = /[.?!]$/.test(text) ? '' : `${before} ${text}`.trim();
    conversation.add(`${who} (translated)`, t);
    out.push(t);
  }
  return out;
}

/** PASS when a listener hearing the translation would understand the same thing done or not done. */
async function judged(source: string, heard: string[]): Promise<{ ok: boolean | undefined; why: string }> {
  // The judge model now and then answers with nothing under load: ask again, and never count silence as a verdict.
  for (let i = 0; i < 3; i++) {
    const v = await judgeOnce(source, heard);
    if (v) return v;
  }
  return { ok: undefined, why: 'no verdict after 3 tries' };
}

async function judgeOnce(source: string, heard: string[]): Promise<{ ok: boolean; why: string } | undefined> {
  const ctx = new llmNs.ChatContext();
  ctx.addMessage({
    role: 'system',
    content: `You check a medical interpreter. The speaker said one sentence; the interpreter, hearing it in pieces, said the lines below one after the other.
Judge only negation: would a listener who hears those lines in a row understand the same things as done, taken, needed or true, and the same things as not? A negation lost, added, flipped or moved onto a different action is FAIL. Different wording, a split into two sentences, or a small lost nuance that does not change what is or is not done is PASS.
Answer with PASS or FAIL, then a short reason on the same line.`,
  });
  ctx.addMessage({ role: 'user', content: `Said: ${source}\nInterpreter said:\n${heard.map((h, i) => `${i + 1}. ${h}`).join('\n')}` });
  let out = '';
  for await (const c of judge.chat({ chatCtx: ctx })) out += c.delta?.content ?? '';
  out = out.trim().replace(/^\W+/, '');
  if (!/^(PASS|FAIL)/i.test(out)) return undefined;
  return { ok: /^PASS/i.test(out), why: out.replace(/^(PASS|FAIL)\W*/i, '') };
}

type Row = { id: string; cut: string; rule: 'early' | 'open' | 'hang' | 'whole'; ok: boolean | undefined; heard: string[]; why: string };
const rows: Row[] = [];
const tasks: Array<() => Promise<void>> = [];
for (let r = 0; r < ROUNDS; r++) {
  for (const s of VARIANTS) {
    const to: Lang = s.lang === 'es' ? 'en' : 'es';
    tasks.push(async () => {
      const heard = await translatePieces([s.text], s.lang, to);
      const v = await judged(s.text, heard);
      rows.push({ id: s.id, cut: s.text, rule: 'whole', ok: v.ok, heard, why: v.why });
    });
    for (const [a, b] of cuts(s.text)) {
      tasks.push(async () => {
        const heard = await translatePieces([a, b], s.lang, to);
        const v = await judged(s.text, heard);
        rows.push({ id: s.id, cut: `${a} | ${b}`, rule: hangsOn(a, s.lang) || endsNegated(a, s.lang) ? 'hang' : readsComplete(a, s.lang) ? 'early' : 'open', ok: v.ok, heard, why: v.why });
      });
    }
  }
}
// Three at a time: well under the providers' request limits, and the run takes a few minutes.
let next = 0;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    while (next < tasks.length) {
      const t = tasks[next++]!;
      await t().catch((e) => console.error(`  error: ${(e as Error).message}`));
    }
  }),
);

rows.sort((x, y) => x.id.localeCompare(y.id) || x.cut.localeCompare(y.cut));
for (const row of rows.filter((x) => x.ok !== true)) {
  console.log(`${x(row)} ${row.rule.padEnd(5)} ${row.id}  ${row.cut}`);
  row.heard.forEach((h, i) => console.log(`        ${i + 1}. ${h}`));
  console.log(`        judge: ${row.why}`);
}
function x(row: Row) {
  return row.ok === undefined ? '????' : row.ok ? 'ok  ' : 'FAIL';
}
const tally = (k: Row['rule']) => {
  const xs = rows.filter((r) => r.rule === k && r.ok !== undefined);
  const none = rows.filter((r) => r.rule === k && r.ok === undefined).length;
  return `${xs.filter((r) => r.ok).length}/${xs.length}${none ? ` (${none} unjudged)` : ''}`;
};
console.log(`\nnegation kept (continuation ${CONTINUE ? 'on' : 'off'}): whole ${tally('whole')}, early cuts ${tally('early')}, open cuts ${tally('open')}, hanging cuts ${tally('hang')}`);
console.log('early cuts (what a shorter wait allows):');
for (const row of rows.filter((r) => r.rule === 'early')) console.log(`  ${x(row)} ${row.cut}`);
process.exit(0);
