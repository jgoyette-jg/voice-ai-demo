import { compare, extract, type Finding, isCritical } from '@desk/domain';
import { BUILT_IN, glossaryText, type PackBody } from '@desk/packs';
import { llm } from '@livekit/agents';

export type Lang = 'en' | 'es';
const NAMES: Record<Lang, string> = { en: 'English', es: 'Spanish' };


export interface TranslationRequest {
  text: string;
  from: Lang;
  to: Lang;
  /** 'patient' or 'staff member', so pronouns come out right. */
  speaker: string;
  /** Recent lines of the conversation, for context only. */
  recent?: string;
  /** Set on a retry: what the previous translation got wrong. */
  correction?: string;
  /** The call's pack: the setting and the glossary. The built-in clinic when not given (evals). */
  pack?: PackBody;
}

export function translationContext(r: TranslationRequest): llm.ChatContext {
  const pack = r.pack ?? BUILT_IN.clinic!;
  const glossary = glossaryText(pack);
  const ctx = new llm.ChatContext();
  ctx.addMessage({
    role: 'system',
    content: `${pack.interpretation.setting}
Translate what the ${r.speaker} just said from ${NAMES[r.from]} into ${NAMES[r.to]}.
Output only the translation, in the first person, as the speaker would say it. Never answer, add, explain or summarize.
Keep every number, dose, unit, date, time and medication name exactly. Medication names: ${glossary}.
Say every number in ${NAMES[r.to]} words. Never leave a number, unit or time in ${NAMES[r.from]}.
If the text is already in ${NAMES[r.to]}, repeat it unchanged.`,
  });
  if (r.recent) ctx.addMessage({ role: 'system', content: `Recent conversation, for context only:\n${r.recent}` });
  if (r.correction) ctx.addMessage({ role: 'system', content: r.correction });
  ctx.addMessage({ role: 'user', content: r.text });
  return ctx;
}

/** The whole translation at once. Used when the guard must see all of it before anything is spoken. */
export async function translateOnce(model: llm.LLM, r: TranslationRequest): Promise<string> {
  let out = '';
  for await (const chunk of model.chat({ chatCtx: translationContext(r) })) out += chunk.delta?.content ?? '';
  return out.trim();
}

/** A sentence with a number, dose or medication name in it: it is checked before it is spoken. */
export const needsGuard = (text: string, from: Lang) => isCritical(extract(text, from));

/** `found`: the structured reasons. Voiced: the advisory ones. Not voiced: the blocking ones of the last try. */
export type Verdict =
  | { voice: true; text: string; advisory: string[]; retried: boolean; found: Finding[] }
  | { voice: false; reasons: string[]; attempts: string[]; found: Finding[]; empty: boolean };

/**
 * Translates a sentence with critical details, and speaks it only if every number, dose, unit and
 * medication name survived. One constrained retry; after that it is not voiced and a person decides.
 *
 * Limit: this compares the transcript with its translation. It cannot see a speech-to-text error;
 * if "fifteen" was heard as "fifty", both sides say fifty.
 */
export async function guardedTranslate(
  translate: (r: TranslationRequest) => Promise<string>,
  r: TranslationRequest,
): Promise<Verdict> {
  const source = extract(r.text, r.from);
  const attempts: string[] = [];
  let correction: string | undefined;
  for (let i = 0; i < 2; i++) {
    const text = await translate({ ...r, ...(correction ? { correction } : {}) });
    attempts.push(text);
    // Every model failed (a rate limit ends the SDK's stream empty rather than throwing).
    if (!text) {
      if (i === 1) return { voice: false, reasons: ['no translation came back (the translation service failed)'], attempts, found: [], empty: true };
      continue;
    }
    const result = compare(source, extract(text, r.to));
    if (result.blocking.length === 0) return { voice: true, text, advisory: result.advisory, retried: i > 0, found: result.found };
    correction = `Your previous translation changed critical details (${result.blocking.join('; ')}). Translate again and keep every number, unit and medication name exactly as in the original.`;
    if (i === 1) return { voice: false, reasons: result.blocking, attempts, found: result.found.filter((f) => f.blocking), empty: false };
  }
  return { voice: false, reasons: ['unreachable'], attempts, found: [], empty: false };
}

/** After a sentence without critical details was spoken: did the translation invent any? */
export function invented(sourceText: string, from: Lang, translation: string, to: Lang): string[] {
  const s = extract(sourceText, from);
  const t = extract(translation, to);
  const extra = [...t.numbers.filter((n) => !s.numbers.includes(n)), ...t.drugs.filter((d) => !s.drugs.includes(d))];
  return extra.length ? [`translation added ${extra.join(', ')}`] : [];
}

/** The same check, structured: what was heard and what the translation said, for numbers and medications. */
export function inventedFindings(sourceText: string, from: Lang, translation: string, to: Lang): Finding[] {
  const s = extract(sourceText, from);
  const t = extract(translation, to);
  const out: Finding[] = [];
  if (t.numbers.some((n) => !s.numbers.includes(n))) out.push({ kind: 'numbers', heard: s.numbers, translated: t.numbers, blocking: false });
  if (t.drugs.some((d) => !s.drugs.includes(d))) out.push({ kind: 'medication', heard: s.drugs, translated: t.drugs, blocking: false });
  return out;
}
