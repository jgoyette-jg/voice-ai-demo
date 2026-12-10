/**
 * The guard's reading of a sentence: the tokens that must survive interpretation unchanged, normalized
 * so that "dos tabletas" and "2 tablets" compare equal while 15 and 50 do not.
 *
 * Reading numbers is the language's job (languages.ts). What else is critical is the pack's: its terms
 * (medication names, policy terms), its units (milligrams, dollars) and its identifiers (claim
 * numbers). A pack hands those over as data, `GuardRules`, and gets a `Guard` built from them.
 *
 * Limit: this compares a transcript with its translation. It cannot see an ASR error.
 */
import { fold, LANGUAGES, type Lang, type LanguageSupport } from './languages.ts';

export { fold, isLang, LANGS, LANGUAGES, type Lang, languageName, type LanguageSupport } from './languages.ts';

/**
 * canonical term -> its spoken forms: per language ({ en: ['metformin'], es: ['metformina'] }), or one
 * list accepted in any language (packs written before forms had a language).
 */
export type Glossary = Record<string, string[] | Partial<Record<Lang, string[]>>>;

/** A term's forms in one language; a plain list counts in every language. */
export const formsIn = (entry: Glossary[string], lang: Lang): string[] => (Array.isArray(entry) ? entry : (entry[lang] ?? []));
/** Every form of a term, in every language, each once. */
export const allForms = (entry: Glossary[string]): string[] => [...new Set(Array.isArray(entry) ? entry : Object.values(entry).flat())];

/** An identifier that must come through exactly, like a claim number. */
export interface IdPattern {
  /** How a finding names it: 'claim number'. */
  name: string;
  /** Matched against the folded text (lower case, no accents). */
  regex: string;
  /** Hold the sentence when it differs, or only flag it. */
  blocking: boolean;
}

/** What a pack tells the guard about its world. */
export interface GuardRules {
  /** The pack's glossary. A term that differs blocks. */
  terms: Glossary;
  /** What a term is called in a finding: 'medication', 'policy term'. */
  termLabel: string;
  /** The pack's units, canonical -> forms in every language; may be phrases ("por ciento"). */
  units: Record<string, string[]>;
  patterns: IdPattern[];
}

export interface Entities {
  /** Sorted multisets of canonical values. */
  numbers: string[];
  units: string[];
  terms: string[];
  /** Pattern name -> the identifiers found, normalized and sorted. */
  ids: Record<string, string[]>;
  negated: boolean;
  /** The text ends on a connector right after a number ("1970 y"): the number may have been cut off. */
  incomplete: boolean;
}

/** Each finding: what kind, what was heard, what was translated, and whether it blocks. */
export interface Finding {
  /** 'numbers', 'units', 'negation', the pack's term label, or a pattern's name. */
  kind: string;
  heard: string[];
  translated: string[];
  blocking: boolean;
}

export interface Comparison {
  /** Do not voice this translation. */
  blocking: string[];
  /** Show the operator; keep speaking. */
  advisory: string[];
  found: Finding[];
}

/** Symbols kept as tokens of their own, so "$500" carries a unit like "500 dollars". */
const tokenize = (s: string) => fold(s).match(/\d+(?:[.,]\d+)*|[\p{L}']+|[$€£%]/gu) ?? [];
const phrase = (s: string) => tokenize(s);
const canonical = (n: number) => String(Number(n.toFixed(4)));

/** Longest phrase first, so "por ciento" wins over a unit or number word inside it. */
type Phrases = Array<[string[], string]>;
const phrases = (forms: Record<string, readonly string[]>): Phrases =>
  Object.entries(forms)
    .flatMap(([name, list]) => list.map((f): [string[], string] => [phrase(f), name]))
    .filter(([p]) => p.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
const at = (toks: string[], i: number, p: string[]) => p.every((w, k) => toks[i + k] === w);

/** All months of every language: a date in a translated sentence may name either. */
const MONTHS = new Set(Object.values(LANGUAGES).flatMap((l) => l.months as readonly string[]));

export class Guard {
  private readonly units: Phrases;
  /** Per language: "metformin" is the drug in an English sentence and not in a Spanish one. */
  private readonly terms: Map<Lang, Phrases>;
  private readonly patterns: Array<{ name: string; re: RegExp; blocking: boolean }>;

  constructor(readonly rules: GuardRules) {
    const shared: Record<string, string[]> = {};
    for (const l of Object.values(LANGUAGES)) for (const [u, f] of Object.entries(l.units)) (shared[u] ??= []).push(...f);
    for (const [u, f] of Object.entries(rules.units)) (shared[u] ??= []).push(...f);
    this.units = phrases(shared);
    this.terms = new Map(
      (Object.keys(LANGUAGES) as Lang[]).map((l) => [l, phrases(Object.fromEntries(Object.entries(rules.terms).map(([t, e]) => [t, formsIn(e, l)])))]),
    );
    this.patterns = rules.patterns.map((p) => ({ name: p.name, re: new RegExp(p.regex, 'gu'), blocking: p.blocking }));
  }

  private unitAt(toks: string[], i: number): { unit: string; len: number } | undefined {
    const hit = this.units.find(([p]) => at(toks, i, p));
    return hit ? { unit: hit[1], len: hit[0].length } : undefined;
  }

  /**
   * Whether the word before `i` ("one", "una") counts something: a unit follows ("one tablet"), perhaps
   * after the strength or the name of what is counted ("one fifteen milligram tablet", "one metformin
   * tablet"). A number alone is not enough: "take this one fifteen minutes before" counts nothing.
   */
  private countsAt(toks: string[], i: number, lang: Lang): boolean {
    if (this.unitAt(toks, i)) return true;
    const L: LanguageSupport = LANGUAGES[lang];
    let j = i;
    const digits = /^\d/.test(toks[j] ?? '');
    if (digits || L.numbers.has(toks[j] ?? '')) {
      const after = digits ? j + 1 : readSpoken(toks, j, L).next;
      const strength = this.unitAt(toks, after);
      if (!strength) return false;
      j = after + strength.len;
    }
    const term = this.terms.get(lang)!.find(([p]) => at(toks, j, p));
    if (term) j += term[0].length;
    return j > i && this.unitAt(toks, j) !== undefined;
  }

  /**
   * "nineteen seventy-eight" as 1978, "twenty twenty-four" as 2024, "nineteen oh five" as 1905: only
   * after a month or a year cue ("born", "since"), with a first pair of 13 to 20 (no twelve-hour clock
   * time starts there), and no unit after it ("in fifteen twenty minutes" stays 15 and 20).
   */
  private spokenYear(toks: string[], i: number, L: LanguageSupport): { value: number; next: number } | undefined {
    if (!L.years) return undefined;
    const first = readSpoken(toks, i, L);
    if (first.next !== i + 1 || first.value < 13 || first.value > 20) return undefined;
    const before = toks.slice(Math.max(0, i - 3), i);
    if (!before.some((w) => MONTHS.has(w) || L.years!.cues.includes(w))) return undefined;
    let year: { value: number; next: number } | undefined;
    const after = toks[first.next] ?? '';
    const digit = L.numbers.get(toks[first.next + 1] ?? '');
    if (after === L.years.oh && digit !== undefined && digit >= 1 && digit <= 9) year = { value: first.value * 100 + digit, next: first.next + 2 };
    else if (L.numbers.has(after)) {
      const second = readSpoken(toks, first.next, L);
      if (second.value >= 10 && second.value <= 99) year = { value: first.value * 100 + second.value, next: second.next };
    }
    return year && !this.unitAt(toks, year.next) ? year : undefined;
  }

  extract(text: string, lang: Lang): Entities {
    const L: LanguageSupport = LANGUAGES[lang];
    const toks = withoutIdioms(tokenize(text), L);
    const numbers: string[] = [];
    const units: string[] = [];
    const terms = new Set<string>();
    /** The token index just past the last number read, to see whether the text ends hanging on it. */
    let afterNumber = -1;

    for (let i = 0; i < toks.length; ) {
      const tok = toks[i]!;
      const term = this.terms.get(lang)!.find(([p]) => at(toks, i, p));
      const unit = this.unitAt(toks, i);
      const fused = L.fused[tok];
      if (term) {
        terms.add(term[1]);
        i += term[0].length;
      } else if (unit) {
        units.push(unit.unit);
        i += unit.len;
      } else if (fused) {
        numbers.push(canonical(fused[0]));
        units.push(fused[1]);
        i++;
      } else if (/^\d/.test(tok)) {
        numbers.push(written(tok, L));
        i++;
        afterNumber = i;
      } else if (L.numbers.has(tok)) {
        const { value, next } = this.spokenYear(toks, i, L) ?? readSpoken(toks, i, L);
        const bareArticle = L.ambiguous.includes(tok) && next === i + 1 && !this.countsAt(toks, next, lang);
        if (!bareArticle) numbers.push(canonical(value));
        i = next;
        if (!bareArticle) afterNumber = i;
        const clock = toks[i] === L.and ? L.clock[toks[i + 1] ?? ''] : undefined;
        if (clock !== undefined && !this.unitAt(toks, i + 2)) {
          numbers.push(canonical(clock));
          i += 2;
        }
      } else if (L.ordinals.has(tok) && inDate(toks, i, L)) {
        numbers.push(canonical(L.ordinals.get(tok)!));
        i++;
      } else {
        i++;
      }
    }

    const folded = fold(text);
    const ids: Record<string, string[]> = {};
    for (const p of this.patterns) {
      const found = [...folded.matchAll(p.re)].map((m) => m[0].replace(/[^\p{L}\p{N}]/gu, '').toUpperCase());
      if (found.length) ids[p.name] = found.sort();
    }

    // Only when nothing ends the number first: "not fifty. With" is a finished fifty and a stray word.
    const lastTwo = folded.trim().match(/(\S+)\s+(\S+)$/u);
    const incomplete = afterNumber === toks.length - 1 && L.connectors.includes(toks[afterNumber]!) && !!lastTwo && !/[.,;:?!)]$/.test(lastTwo[1]!);
    return { numbers: numbers.sort(), units: units.sort(), terms: [...terms].sort(), ids, negated: L.negation.test(folded), incomplete };
  }

  compare(source: Entities, target: Entities): Comparison {
    const out: Comparison = { blocking: [], advisory: [], found: [] };
    const differs = (a: string[], b: string[]) => a.join('|') !== b.join('|');
    const add = (kind: string, a: string[], b: string[], blocking: boolean) => {
      (blocking ? out.blocking : out.advisory).push(`${kind}: heard [${a.join(', ')}], translated [${b.join(', ')}]`);
      out.found.push({ kind, heard: [...a], translated: [...b], blocking });
    };

    if (differs(source.numbers, target.numbers)) add('numbers', source.numbers, target.numbers, true);
    // The transcript itself stops mid-number: the translation can agree with it and still be wrong.
    if (source.incomplete) add('incomplete number', source.numbers, target.numbers, true);
    if (differs(source.terms, target.terms)) add(this.rules.termLabel, source.terms, target.terms, true);
    if (differs(source.units, target.units)) add('units', source.units, target.units, source.numbers.length > 0);
    for (const p of this.patterns) {
      const a = source.ids[p.name] ?? [];
      const b = target.ids[p.name] ?? [];
      if (differs(a, b)) add(p.name, a, b, p.blocking);
    }
    // Languages negate differently, so this is a hint and never blocks.
    if (source.negated !== target.negated) {
      out.advisory.push('negation may differ');
      out.found.push({ kind: 'negation', heard: [], translated: [], blocking: false });
    }
    return out;
  }

  /** A sentence that must be checked before it is spoken. */
  critical(e: Entities): boolean {
    return e.numbers.length > 0 || e.terms.length > 0 || Object.keys(e.ids).length > 0;
  }

  /** After a sentence was spoken unchecked: what the translation has that the source did not. */
  invented(source: Entities, target: Entities): Finding[] {
    const out: Finding[] = [];
    if (target.numbers.some((n) => !source.numbers.includes(n))) out.push({ kind: 'numbers', heard: source.numbers, translated: target.numbers, blocking: false });
    if (target.terms.some((d) => !source.terms.includes(d))) out.push({ kind: this.rules.termLabel, heard: source.terms, translated: target.terms, blocking: false });
    for (const p of this.patterns) {
      const a = source.ids[p.name] ?? [];
      const b = target.ids[p.name] ?? [];
      if (b.some((x) => !a.includes(x))) out.push({ kind: p.name, heard: a, translated: b, blocking: false });
    }
    return out;
  }

  /** Every word the guard treats as critical in some language, for marking text on a screen. */
  words(): { terms: string[]; units: string[] } {
    return { terms: [...new Set([...this.terms.values()].flatMap((ps) => ps.map(([p]) => p.join(' '))))], units: this.units.map(([p]) => p.join(' ')) };
  }
}

/** Guards are built once per rules object: a pack version's rules never change. */
const built = new WeakMap<GuardRules, Guard>();
export function guardOf(rules: GuardRules): Guard {
  let g = built.get(rules);
  if (!g) built.set(rules, (g = new Guard(rules)));
  return g;
}

function withoutIdioms(toks: string[], L: LanguageSupport): string[] {
  const idioms = L.notQuantities.map(phrase);
  const out: string[] = [];
  for (let i = 0; i < toks.length; ) {
    const p = idioms.find((x) => at(toks, i, x));
    if (p) i += p.length;
    else out.push(toks[i++]!);
  }
  return out;
}

const inDate = (toks: string[], i: number, L: LanguageSupport) =>
  MONTHS.has(toks[i - 1] ?? '') || (toks[i + 1] === L.dateOf && MONTHS.has(toks[i + 2] ?? ''));

/**
 * A written number in the language's own grouping: "1,250.50" in English and "1.250,50" in Spanish are
 * the same amount. Without full thousands groups, either mark is a decimal point ("2,5" and "2.5").
 */
function parseDigits(token: string, L: LanguageSupport): number {
  const sep = L.thousandsSeparator;
  const dec = sep === ',' ? '.' : ',';
  if (new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+(\\${dec}\\d+)?$`).test(token)) return Number(token.replaceAll(sep, '').replace(dec, '.'));
  // Both marks, in either order: the last is the decimal point, in any language. A model sometimes
  // keeps "$1,250.50" as written inside a Spanish sentence; the amount is still unambiguous.
  const last = Math.max(token.lastIndexOf(','), token.lastIndexOf('.'));
  if (token.includes(',') && token.includes('.')) return Number(`${token.slice(0, last).replace(/[.,]/g, '')}.${token.slice(last + 1)}`);
  return Number(token.replace(/,/g, '.'));
}

/** A written number, canonical; one that cannot be read stays as written, never "NaN". */
const written = (token: string, L: LanguageSupport) => {
  const n = parseDigits(token, L);
  return Number.isFinite(n) ? canonical(n) : token;
};

/** Reads one spoken number starting at `i`. "twenty five" is one number; "two three" is two. */
function readSpoken(toks: string[], i: number, L: LanguageSupport): { value: number; next: number } {
  const dict = L.numbers;
  let thousands = 0;
  let group = dict.get(toks[i]!)!;
  let last = group;
  let j = i + 1;
  for (; j < toks.length; j++) {
    const w = toks[j]!;
    if (L.hundred && w === L.hundred && group > 0 && group < 100 && last < 100) {
      group *= 100;
      last = 100;
    } else if (w === L.thousand) {
      thousands = group * 1000;
      group = 0;
      last = 1000;
    } else if (w === L.and && last >= 20 && continues(dict.get(toks[j + 1] ?? ''), last)) {
      // connector inside a number: "one hundred and twenty", "treinta y cinco"
    } else {
      const n = dict.get(w) ?? L.ordinals.get(w);
      if (!continues(n, last)) break;
      group += n;
      last = n;
    }
  }
  return { value: thousands + group, next: j };
}

/** A following word extends the number only if it fits inside the place just spoken. */
function continues(n: number | undefined, last: number): n is number {
  if (n === undefined || n === 0) return false;
  if (last >= 1000) return n < 1000;
  if (last >= 100) return n < 100;
  return last >= 20 && last % 10 === 0 && n < 10;
}
