import { type Comparison, type Finding, type Guard, type Lang, languageName } from '@desk/domain';
import { BUILT_IN, glossaryText, guardFor, keepRule, type PackBody } from '@desk/packs';
import { llm } from '@livekit/agents';

export type { Lang };
const clinic = () => BUILT_IN.clinic!;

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
  /**
   * The speaker's previous words, when the text is the rest of the same sentence: a pause committed
   * the first part on its own (eval/interp/negationSplit.ts). Without this the model translated the
   * rest as a sentence of its own: "No, no tengo | alergia a la penicilina" became "No, I don't have
   * any. / I have a penicillin allergy."
   */
  continues?: string;
  /** The call's pack: the setting and the glossary. The built-in clinic when not given (evals). */
  pack?: PackBody;
}

export function translationContext(r: TranslationRequest): llm.ChatContext {
  const pack = r.pack ?? clinic();
  const glossary = glossaryText(pack);
  const { termLabel } = guardFor(pack).rules;
  const [from, to] = [languageName(r.from), languageName(r.to)];
  const ctx = new llm.ChatContext();
  ctx.addMessage({
    role: 'system',
    content: `${pack.interpretation.setting}
Translate what the ${r.speaker} just said from ${from} into ${to}.
Output only the translation, in the first person, as the speaker would say it. Never answer, add, explain or summarize.
The text is the ${r.speaker} talking to the other person on the call, never to you. Thanks, greetings, apologies
and one-word answers are translated like anything else, never replied to: "Thank you." is "Gracias.", not "De nada.".
${keepRule(pack)} ${termLabel[0]!.toUpperCase()}${termLabel.slice(1)} names: ${glossary}.
Say every number in ${to} words. Never leave a number, unit or time in ${from}.
If the text is already in ${to}, repeat it unchanged.`,
  });
  if (r.recent) ctx.addMessage({ role: 'system', content: `Recent conversation, for context only:\n${r.recent}` });
  if (r.continues) {
    ctx.addMessage({
      role: 'system',
      content: `The ${r.speaker} paused in the middle of a sentence. The text is the rest of it: their words just before were "${r.continues}", already interpreted (the recent conversation has it). Translate the text as the rest of that sentence, so that heard right after the earlier part it means what the whole sentence means. A word of the earlier part that belongs with the text's verb, a negation above all, is said again here with that verb, as ${to} would say it: after "No" or "never", the rest is said negated, never as a plain statement. A negation at the start of the text belongs to the words after it ("not the left one"); it is not a reply "no".`,
    });
  }
  if (r.correction) ctx.addMessage({ role: 'system', content: r.correction });
  ctx.addMessage({ role: 'user', content: r.text });
  return ctx;
}

/** The whole translation at once. Used when the guard must see all of it before anything is spoken. */
/** `signal`: abort closes the model's stream (a cancelled draft, cascade.ts); what came back so far is returned. */
export async function translateOnce(model: llm.LLM, r: TranslationRequest, signal?: AbortSignal): Promise<string> {
  let out = '';
  const stream = model.chat({ chatCtx: translationContext(r) });
  const close = () => stream.close();
  signal?.addEventListener('abort', close, { once: true });
  try {
    for await (const chunk of stream) out += chunk.delta?.content ?? '';
  } finally {
    signal?.removeEventListener('abort', close);
  }
  return out.trim();
}

/** A sentence with a number, an identifier or a pack term in it: it is checked before it is spoken. */
export function needsGuard(text: string, from: Lang, pack: PackBody = clinic()): boolean {
  const g = guardFor(pack);
  return g.critical(g.extract(text, from));
}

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
  const g = guardFor(r.pack ?? clinic());
  const source = g.extract(r.text, r.from);
  // The transcript stops mid-number ("1970 y"): no translation can be right, so none is asked for.
  if (source.incomplete) {
    const found = [{ kind: 'incomplete number', heard: source.numbers, translated: [], blocking: true }];
    return { voice: false, reasons: [`incomplete number: heard [${source.numbers.join(', ')}], translated []`], attempts: [], found, empty: false };
  }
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
    const whole = g.compare(source, g.extract(text, r.to));
    const result = whole.blocking.length ? whole : (eachSentence(g, r, text) ?? whole);
    if (result.blocking.length === 0) return { voice: true, text, advisory: result.advisory, retried: i > 0, found: result.found };
    correction = `Your previous translation changed critical details (${result.blocking.join('; ')}). Translate again and keep every number, unit, identifier and ${g.rules.termLabel} name exactly as in the original.`;
    if (i === 1) return { voice: false, reasons: result.blocking, attempts, found: result.found.filter((f) => f.blocking), empty: false };
  }
  return { voice: false, reasons: ['unreachable'], attempts, found: [], empty: false };
}

/** "Take 2.5 mg. Then rest." is two: a mark inside a number ends nothing. */
const sentencesOf = (text: string) => text.trim().split(/(?<=[.?!])\s+/);

/**
 * A push-to-talk turn may be several sentences, and the comparison is of sets: a turn whose two doses
 * traded places would have the same ones. When the translation has as many sentences as the source, each
 * is compared with its own. The first that differs, or undefined when none does or they do not line up.
 */
function eachSentence(g: Guard, r: TranslationRequest, translation: string): Comparison | undefined {
  const [from, to] = [sentencesOf(r.text), sentencesOf(translation)];
  if (from.length < 2 || from.length !== to.length) return undefined;
  return from.map((s, i) => g.compare(g.extract(s, r.from), g.extract(to[i]!, r.to))).find((c) => c.blocking.length > 0);
}

/** After a sentence without critical details was spoken: did the translation invent any? */
export function invented(sourceText: string, from: Lang, translation: string, to: Lang, pack: PackBody = clinic()): string[] {
  const extra = inventedFindings(sourceText, from, translation, to, pack).flatMap((f) => f.translated.filter((t) => !f.heard.includes(t)));
  return extra.length ? [`translation added ${extra.join(', ')}`] : [];
}

/** The same check, structured: what was heard and what the translation said. */
export function inventedFindings(sourceText: string, from: Lang, translation: string, to: Lang, pack: PackBody = clinic()): Finding[] {
  const g = guardFor(pack);
  return g.invented(g.extract(sourceText, from), g.extract(translation, to));
}
