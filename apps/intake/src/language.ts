import type { Lang } from '@desk/domain';

/**
 * Which language the intake speaks after a caller's turn: decided in code from what speech-to-text
 * heard, not by the model (it used to call a set_language tool first, which delayed the first reply
 * and cost the model a tool in every phase).
 *
 * A turn's language is the one most of its words were heard in. It switches the call only to a
 * language the pack serves callers in, and:
 *   - until the caller's language is confirmed, one word is enough: a Spanish speaker's "Hola" after
 *     the bilingual greeting switches straight away;
 *   - once confirmed, it takes at least two words, so an "OK" in the middle of a Spanish call does not
 *     flip it to English.
 * Confirmed means the caller has been heard in the call's language: a switch, or a turn of two or more
 * words in the language already spoken.
 */
export const CONFIRMED_SWITCH_WORDS = 2;

export interface LanguageState {
  language: Lang;
  confirmed: boolean;
}

export function afterTurn(state: LanguageState, heard: Array<{ language: string | null | undefined; text: string }>, served: readonly Lang[]): LanguageState {
  const words = new Map<string, number>();
  for (const h of heard) {
    const lang = (h.language ?? '').toLowerCase().split(/[-_]/)[0];
    const n = h.text.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;
    if (lang && n) words.set(lang, (words.get(lang) ?? 0) + n);
  }
  const [top, count] = [...words.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (!top || !count) return state;
  if (top === state.language) return count >= CONFIRMED_SWITCH_WORDS ? { ...state, confirmed: true } : state;
  if (!served.includes(top as Lang)) return state; // another language: the instructions cover it
  if (state.confirmed && count < CONFIRMED_SWITCH_WORDS) return state;
  return { language: top as Lang, confirmed: true };
}
