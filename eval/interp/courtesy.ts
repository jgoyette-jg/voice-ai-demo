/**
 * Short lines said on their own: "Thank you." must come out as "Gracias.", never as a reply ("De nada.").
 * Call bcaa7004 (2026-12-02): the operator's lone "Thank you." reached the caller as "De nada.". Translated
 * whole with the next question it was right; alone, the model answered it. Each case runs with recent
 * conversation as context, as on a call, through the interpreter's own prompt and model.
 *   tsx --env-file=.env eval/interp/courtesy.ts
 */
import { initializeLogger, type llm } from '@livekit/agents';
import { makeLLM } from '../../apps/interpreter/src/models.ts';
import { type Lang, translateOnce } from '../../apps/interpreter/src/translate.ts';
import { saveResults } from '../models/common.ts';

initializeLogger({ pretty: false, level: 'error' });

interface Case {
  id: string;
  from: Lang;
  text: string;
  /** What the conversation was, so a reply is tempting. */
  recent: string;
  /** A right translation matches this... */
  ok: RegExp;
  /** ...and never this (a reply, or the wrong courtesy). */
  never?: RegExp;
}

const CALLER_DOSE = 'patient: Tomo metformina, 500 miligramos, 2 veces al día.';
const STAFF_ASK = 'staff member: Can I have your full name and date of birth?';
const CASES: Case[] = [
  { id: 'thanks-en', from: 'en', text: 'Thank you.', recent: CALLER_DOSE, ok: /gracias/i, never: /de nada|no hay de qu|con gusto|a usted/i },
  { id: 'thanks-much-en', from: 'en', text: 'Thank you so much.', recent: CALLER_DOSE, ok: /gracias/i, never: /de nada|con gusto/i },
  { id: 'welcome-en', from: 'en', text: "You're welcome.", recent: 'patient: Muchas gracias.', ok: /de nada|no hay de qu|con gusto|a la orden|para servirle/i, never: /gracias/i },
  { id: 'okay-en', from: 'en', text: 'Okay.', recent: CALLER_DOSE, ok: /de acuerdo|vale|bien|ok|bueno|entendido/i },
  { id: 'yes-en', from: 'en', text: 'Yes.', recent: 'patient: ¿Tengo que estar en ayunas?', ok: /^s[ií](?![a-z])/i },
  { id: 'sorry-en', from: 'en', text: 'Sorry?', recent: 'patient: Tomo dos pastillas.', ok: /perd[oó]n|disculpe|c[oó]mo|lo siento/i },
  { id: 'goodbye-en', from: 'en', text: 'Goodbye.', recent: 'patient: Muchas gracias, adiós.', ok: /adi[oó]s|hasta luego/i },
  { id: 'thanks-es', from: 'es', text: 'Gracias.', recent: STAFF_ASK, ok: /thank/i, never: /welcome|no problem/i },
  { id: 'thanks-much-es', from: 'es', text: 'Muchas gracias.', recent: 'staff member: Please arrive fifteen minutes early.', ok: /thank/i, never: /welcome/i },
  { id: 'welcome-es', from: 'es', text: 'De nada.', recent: 'staff member: Thank you.', ok: /welcome|no problem|my pleasure/i, never: /thank/i },
  { id: 'okay-es', from: 'es', text: 'De acuerdo.', recent: 'staff member: Water is fine.', ok: /okay|ok|all right|alright|agreed|fine/i },
  { id: 'sorry-es', from: 'es', text: 'Perdón.', recent: STAFF_ASK, ok: /sorry|excuse|pardon/i },
  { id: 'hello-es', from: 'es', text: '¿Bueno?', recent: '', ok: /hello|yes\?|hi/i },
];
const REPEATS = 5;
const PACE_MS = 400;

const model = makeLLM() as llm.LLM;
const rows: Array<{ id: string; text: string; out: string; ok: boolean }> = [];
for (const c of CASES) {
  for (let i = 0; i < REPEATS; i++) {
    const to: Lang = c.from === 'en' ? 'es' : 'en';
    const out = await translateOnce(model, { text: c.text, from: c.from, to, speaker: c.from === 'es' ? 'patient' : 'staff member', recent: c.recent });
    const ok = c.ok.test(out) && !(c.never?.test(out) ?? false);
    rows.push({ id: c.id, text: c.text, out, ok });
    console.log(`${ok ? 'ok   ' : 'WRONG'} ${c.id.padEnd(15)} ${JSON.stringify(c.text).padEnd(22)} -> ${JSON.stringify(out)}`);
    await new Promise((r) => setTimeout(r, PACE_MS));
  }
}
const wrong = rows.filter((r) => !r.ok);
console.log(`\n${rows.length - wrong.length}/${rows.length} translated, ${wrong.length} answered or wrong`);
saveResults('courtesy', { cases: CASES.map(({ ok, never, ...c }) => ({ ...c, ok: String(ok), never: never ? String(never) : null })), rows });
process.exit(wrong.length ? 1 : 0);
