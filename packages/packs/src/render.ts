import { allForms, languageName } from '@desk/domain';
import { inLang, type Lang, type PackBody } from './schema.ts';

const fill = (template: string, values: Record<string, string>) => template.replace(/\{([a-z]+)\}/g, (m, k: string) => values[k] ?? m);

/** Instructions for a call the desk placed. */
export function renderPreamble(b: PackBody, t: { label: string; reason: string }): string {
  return fill(b.outbound.preamble, { label: t.label, why: b.outbound.reasons[t.reason] ?? b.outbound.defaultReason });
}

export function renderOpening(b: PackBody, lang: Lang, label: string): string {
  return fill(inLang(b, b.outbound.opening, lang), { label });
}

/**
 * The glossary as the translation prompt and the MQM judge read it. Per-language forms name their
 * language ("metformin (English: metformin; Spanish: metformina)"), so the model knows which form to
 * use in which language: with one mixed list it kept "deductible" in a Spanish sentence.
 */
export function glossaryText(b: PackBody): string {
  return Object.entries(b.glossary)
    .map(([canonical, entry]) =>
      Array.isArray(entry)
        ? `${canonical}: ${allForms(entry).join(', ')}`
        : `${canonical} (${(Object.entries(entry) as Array<[Lang, string[]]>).map(([l, forms]) => `${languageName(l)}: ${forms.join(', ')}`).join('; ')})`,
    )
    .join('; ');
}

/** Terms prompted to speech-to-text. */
export function keyterms(b: PackBody): string[] {
  return [...new Set(Object.values(b.glossary).flatMap(allForms))];
}
