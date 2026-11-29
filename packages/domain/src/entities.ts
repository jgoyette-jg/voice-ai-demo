/**
 * Extracts the tokens that must survive interpretation unchanged, normalized so that
 * "dos tabletas" and "2 tablets" compare equal while 15 and 50 do not.
 *
 * Limit: this compares a transcript with its translation. It cannot see an ASR error.
 */
export type Lang = 'en' | 'es';

export interface Entities {
  /** Sorted multiset of canonical values. */
  numbers: string[];
  units: string[];
  drugs: string[];
  negated: boolean;
}

/** canonical drug name -> every accepted spelling, in both languages. */
export type Glossary = Record<string, string[]>;

export const DEMO_GLOSSARY: Glossary = {
  metformin: ['metformin', 'metformina'],
  lisinopril: ['lisinopril'],
  ibuprofen: ['ibuprofen', 'ibuprofeno'],
  warfarin: ['warfarin', 'warfarina'],
  insulin: ['insulin', 'insulina'],
  amoxicillin: ['amoxicillin', 'amoxicilina'],
};

const strip = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();
const tokenize = (s: string) => strip(s).match(/\d+(?:[.,]\d+)*|[\p{L}']+/gu) ?? [];

const table = (pairs: string): Map<string, number> =>
  new Map(
    pairs
      .trim()
      .split(/\s+/)
      .map((p): [string, number] => {
        const [word = '', value = ''] = p.split(':');
        return [word, Number(value)];
      }),
  );

const NUMBER_WORDS: Record<Lang, Map<string, number>> = {
  en: table(`
    zero:0 one:1 two:2 three:3 four:4 five:5 six:6 seven:7 eight:8 nine:9 ten:10 eleven:11 twelve:12
    thirteen:13 fourteen:14 fifteen:15 sixteen:16 seventeen:17 eighteen:18 nineteen:19 twenty:20
    thirty:30 forty:40 fifty:50 sixty:60 seventy:70 eighty:80 ninety:90`),
  es: table(`
    cero:0 un:1 uno:1 una:1 dos:2 tres:3 cuatro:4 cinco:5 seis:6 siete:7 ocho:8 nueve:9 diez:10
    once:11 doce:12 trece:13 catorce:14 quince:15 dieciseis:16 diecisiete:17 dieciocho:18
    diecinueve:19 veinte:20 veintiun:21 veintiuno:21 veintiuna:21 veintidos:22 veintitres:23
    veinticuatro:24 veinticinco:25 veintiseis:26 veintisiete:27 veintiocho:28 veintinueve:29
    treinta:30 cuarenta:40 cincuenta:50 sesenta:60 setenta:70 ochenta:80 noventa:90 cien:100 mil:1000
    ciento:100 doscientos:200 doscientas:200 trescientos:300 trescientas:300 cuatrocientos:400
    cuatrocientas:400 quinientos:500 quinientas:500 seiscientos:600 seiscientas:600
    setecientos:700 setecientas:700 ochocientos:800 ochocientas:800 novecientos:900
    novecientas:900`),
};

/** Ordinals are numbers only in a date: "March fourth", "the fourth of March". "First, take..." is not. */
const ORDINAL_EN = table(`
  first:1 second:2 third:3 fourth:4 fifth:5 sixth:6 seventh:7 eighth:8 ninth:9 tenth:10 eleventh:11
  twelfth:12 thirteenth:13 fourteenth:14 fifteenth:15 sixteenth:16 seventeenth:17 eighteenth:18
  nineteenth:19 twentieth:20 thirtieth:30`);
const MONTHS = new Set(
  `january february march april may june july august september october november december
   enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre`.split(/\s+/).filter(Boolean),
);
const inDate = (toks: string[], i: number) =>
  MONTHS.has(toks[i - 1] ?? '') || (toks[i + 1] === 'of' && MONTHS.has(toks[i + 2] ?? '')) || (toks[i + 1] === 'de' && MONTHS.has(toks[i + 2] ?? ''));
/** Spanish clock time: "dos y media" is 2:30, "tres y cuarto" 3:15. Not before a unit ("dos y media tabletas"). */
const CLOCK_ES: Record<string, number> = { media: 30, cuarto: 15 };

/** Articles and pronouns that count as numbers only when a unit follows. */
const AMBIGUOUS = new Set(['one', 'un', 'uno', 'una']);

const UNITS: Array<[RegExp, string]> = [
  [/^(mg|milligrams?|miligramos?)$/, 'mg'],
  [/^(mcg|micrograms?|microgramos?)$/, 'mcg'],
  [/^(ml|milliliters?|mililitros?)$/, 'ml'],
  [/^(tablets?|pills?|tabletas?|pastillas?|comprimidos?)$/, 'tablet'],
  [/^(units?|unidad|unidades)$/, 'unit'],
  [/^(hours?|horas?)$/, 'hour'],
  [/^(days?|dias?)$/, 'day'],
  [/^(weeks?|semanas?)$/, 'week'],
  [/^(times|vez|veces)$/, 'times'],
];
const unitOf = (w: string | undefined) => (w ? UNITS.find(([re]) => re.test(w))?.[1] : undefined);

/**
 * Phrases where a time word is not a quantity: "a la hora de acostarse" is "at bedtime", "tal vez" is
 * "maybe". Counted as units, they held correct translations back ("at bedtime" has no hour in it).
 * Only these exact phrases are removed, so "dos veces al día" against "dos veces a la semana" still
 * blocks. Accent-free, lower case, as tokenize() leaves them.
 */
const NOT_QUANTITIES: Record<Lang, string[][]> = {
  es: [['a', 'la', 'hora', 'de'], ['a', 'veces'], ['tal', 'vez'], ['de', 'vez', 'en', 'cuando'], ['a', 'la', 'vez'], ['hoy', 'en', 'dia']],
  en: [['at', 'times'], ['at', 'the', 'same', 'time'], ['these', 'days']],
};
function withoutIdioms(toks: string[], lang: Lang): string[] {
  const out: string[] = [];
  for (let i = 0; i < toks.length; ) {
    const phrase = NOT_QUANTITIES[lang].find((p) => p.every((w, k) => toks[i + k] === w));
    if (phrase) i += phrase.length;
    else out.push(toks[i++]!);
  }
  return out;
}

/** English words that carry a number and a unit of their own. ("once" is eleven in Spanish.) */
const FUSED_EN: Record<string, [number, string]> = { once: [1, 'times'], twice: [2, 'times'] };

const NEGATION: Record<Lang, RegExp> = {
  en: /\b(not|no|never|don't|doesn't|didn't|isn't|aren't|can't|cannot|won't|shouldn't|without)\b/,
  es: /\b(no|nunca|jamas|sin|tampoco)\b/,
};

const canonical = (n: number) => String(Number(n.toFixed(4)));

function parseDigits(token: string, lang: Lang): number {
  const thousands = lang === 'en' ? ',' : '.';
  if (new RegExp(`^\\d{1,3}(\\${thousands}\\d{3})+$`).test(token)) {
    return Number(token.replaceAll(thousands, ''));
  }
  return Number(token.replace(/,/g, '.'));
}

/** Reads one spoken number starting at `i`. "twenty five" is one number; "two three" is two. */
function readSpoken(toks: string[], i: number, lang: Lang): { value: number; next: number } {
  const dict = NUMBER_WORDS[lang];
  let thousands = 0;
  let group = dict.get(toks[i]!)!;
  let last = group;
  let j = i + 1;
  for (; j < toks.length; j++) {
    const w = toks[j]!;
    if (lang === 'en' && w === 'hundred' && group < 10) {
      group *= 100;
      last = 100;
    } else if (w === 'thousand' || w === 'mil') {
      thousands = group * 1000;
      group = 0;
      last = 1000;
    } else if ((w === 'and' || w === 'y') && last >= 20 && continues(dict.get(toks[j + 1] ?? ''), last)) {
      // connector inside a number: "one hundred and twenty", "treinta y cinco"
    } else {
      const n = dict.get(w) ?? (lang === 'en' ? ORDINAL_EN.get(w) : undefined);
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

export function extract(text: string, lang: Lang, glossary: Glossary = DEMO_GLOSSARY): Entities {
  const toks = withoutIdioms(tokenize(text), lang);
  const numbers: string[] = [];
  const units: string[] = [];

  for (let i = 0; i < toks.length; ) {
    const tok = toks[i]!;
    const unit = unitOf(tok);
    const fused = lang === 'en' ? FUSED_EN[tok] : undefined;
    if (unit) {
      units.push(unit);
      i++;
    } else if (fused) {
      numbers.push(canonical(fused[0]));
      units.push(fused[1]);
      i++;
    } else if (/^\d/.test(tok)) {
      numbers.push(canonical(parseDigits(tok, lang)));
      i++;
    } else if (NUMBER_WORDS[lang].has(tok)) {
      const { value, next } = readSpoken(toks, i, lang);
      const bareArticle = AMBIGUOUS.has(tok) && next === i + 1 && !unitOf(toks[next]);
      if (!bareArticle) numbers.push(canonical(value));
      i = next;
      const clock = lang === 'es' && toks[i] === 'y' ? CLOCK_ES[toks[i + 1] ?? ''] : undefined;
      if (clock !== undefined && !unitOf(toks[i + 2])) {
        numbers.push(canonical(clock));
        i += 2;
      }
    } else if (lang === 'en' && ORDINAL_EN.has(tok) && inDate(toks, i)) {
      numbers.push(canonical(ORDINAL_EN.get(tok)!));
      i++;
    } else if (lang === 'es' && tok === 'primero' && inDate(toks, i)) {
      numbers.push('1');
      i++;
    } else {
      i++;
    }
  }

  const bag = new Set(toks);
  const drugs = Object.entries(glossary)
    .filter(([, forms]) => forms.some((f) => bag.has(strip(f))))
    .map(([name]) => name);

  return {
    numbers: numbers.sort(),
    units: units.sort(),
    drugs: drugs.sort(),
    negated: NEGATION[lang].test(strip(text)),
  };
}

/** A sentence that must be checked before it is spoken. */
export const isCritical = (e: Entities) => e.numbers.length > 0 || e.drugs.length > 0;

export interface Comparison {
  /** Do not voice this translation. */
  blocking: string[];
  /** Show the operator; keep speaking. */
  advisory: string[];
  /** The same findings, structured: what kind, what was heard, what was translated, and whether it blocks. */
  found: Finding[];
}

export interface Finding {
  kind: 'numbers' | 'medication' | 'units' | 'negation';
  heard: string[];
  translated: string[];
  blocking: boolean;
}

export function compare(source: Entities, target: Entities): Comparison {
  const out: Comparison = { blocking: [], advisory: [], found: [] };
  const differs = (a: string[], b: string[]) => a.join('|') !== b.join('|');
  const say = (what: string, a: string[], b: string[]) =>
    `${what}: heard [${a.join(', ')}], translated [${b.join(', ')}]`;
  const add = (kind: Finding['kind'], a: string[], b: string[], blocking: boolean) => {
    (blocking ? out.blocking : out.advisory).push(say(kind, a, b));
    out.found.push({ kind, heard: [...a], translated: [...b], blocking });
  };

  if (differs(source.numbers, target.numbers)) add('numbers', source.numbers, target.numbers, true);
  if (differs(source.drugs, target.drugs)) add('medication', source.drugs, target.drugs, true);
  if (differs(source.units, target.units)) add('units', source.units, target.units, source.numbers.length > 0);
  // Languages negate differently, so this is a hint and never blocks.
  if (source.negated !== target.negated) {
    out.advisory.push('negation may differ');
    out.found.push({ kind: 'negation', heard: [], translated: [], blocking: false });
  }
  return out;
}
