/**
 * The languages the desk can work in, and what the guard must know to read numbers in each.
 *
 * Which languages a call uses is data (a pack names its pair). How to read "veinticinco" or
 * "twenty five" is code: adding a language means one entry here, a speech-to-text check, and an eval
 * with real speakers, never a change elsewhere.
 */

export interface LanguageSupport {
  /** How prompts name it. */
  name: string;
  /** Spoken number words: "twenty" -> 20. */
  numbers: Map<string, number>;
  /** Ordinals, read as numbers only inside a date: "March fourth". */
  ordinals: Map<string, number>;
  months: readonly string[];
  /** The word in "the fourth of March". */
  dateOf: string;
  /** The word inside a number: "one hundred and twenty", "treinta y cinco". */
  and: string;
  /**
   * Words a finished number is never left hanging on: "1970 y" (setenta y ocho), "two point" (2.5),
   * "doce de" (de marzo). A transcript that ends on one right after a number was cut off mid-number.
   */
  connectors: readonly string[];
  /**
   * Words a sentence that reads as finished does not end on: articles, prepositions, auxiliaries,
   * subject pronouns, conjunctions and negations ("I don't", "Ya no", "the"). A piece of transcript
   * ending on one waits the full quiet spell before it is committed; one that ends otherwise may be
   * committed sooner (cascade.ts, endsOpen). Accent-free, lower case.
   */
  openEnds: readonly string[];
  /**
   * Words whose meaning a later part of the sentence often limits or reverses: "Stop taking it | only
   * if you get a rash", "Deje la pastilla | hasta el lunes". A piece with one waits the full quiet
   * spell, as does any piece with a negation (eval/interp/negationSplit.ts).
   */
  holdWords: readonly string[];
  /** Multiplier words outside the number table. */
  hundred?: string;
  /**
   * Years said as two pairs, "nineteen seventy-eight" (English; Spanish says "mil novecientos..."):
   * read as one year only after a month or one of `cues`, and never when a unit follows.
   */
  years?: { cues: readonly string[]; oh: string };
  thousand: string;
  /** Digit grouping in written numbers: 1,000 in English, 1.000 in Spanish. */
  thousandsSeparator: ',' | '.';
  /** Clock fractions after `and`: "dos y media" is 2:30. */
  clock: Readonly<Record<string, number>>;
  /** Articles and pronouns that are numbers only when a unit follows: "one", "una". */
  ambiguous: readonly string[];
  /** Words carrying a number and a unit of their own: "twice". */
  fused: Readonly<Record<string, readonly [number, string]>>;
  negation: RegExp;
  /** Phrases where a time word is not a quantity: "a la hora de acostarse" is "at bedtime". */
  notQuantities: readonly string[];
  /** Units every pack shares, by canonical name: hours, days, a number of times. */
  units: Readonly<Record<string, readonly string[]>>;
}

export const table = (pairs: string): Map<string, number> =>
  new Map(
    pairs
      .trim()
      .split(/\s+/)
      .map((p): [string, number] => {
        const [word = '', value = ''] = p.split(':');
        return [word, Number(value)];
      }),
  );

/** Accent-free, lower case: the form every word list here is written in. */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();

export const LANGUAGES = {
  en: {
    name: 'English',
    numbers: table(`
      zero:0 one:1 two:2 three:3 four:4 five:5 six:6 seven:7 eight:8 nine:9 ten:10 eleven:11 twelve:12
      thirteen:13 fourteen:14 fifteen:15 sixteen:16 seventeen:17 eighteen:18 nineteen:19 twenty:20
      thirty:30 forty:40 fifty:50 sixty:60 seventy:70 eighty:80 ninety:90`),
    ordinals: table(`
      first:1 second:2 third:3 fourth:4 fifth:5 sixth:6 seventh:7 eighth:8 ninth:9 tenth:10 eleventh:11
      twelfth:12 thirteenth:13 fourteenth:14 fifteenth:15 sixteenth:16 seventeenth:17 eighteenth:18
      nineteenth:19 twentieth:20 thirtieth:30`),
    months: ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'],
    dateOf: 'of',
    and: 'and',
    connectors: ['and', 'or', 'of', 'to', 'point', 'with'],
    openEnds: `the a an my your his her its our their this that these those some any no not never
      don't doesn't didn't isn't aren't wasn't weren't can't cannot won't wouldn't shouldn't haven't hasn't
      without but because if when so than then is are was were be been will would should can could may
      might must have has had do does did i i'm we they he she in on at for from about into until by
      as also very more less`.split(/\s+/),
    holdWords: ['stop', 'stopping', 'quit', 'avoid', 'skip', 'only', 'unless', 'until', 'except'],
    hundred: 'hundred',
    // Not "in", "from" or "until": "in fifteen twenty minutes" is a range, not 1520.
    years: { cues: ['born', 'since', 'year'], oh: 'oh' },
    thousand: 'thousand',
    thousandsSeparator: ',',
    clock: {},
    ambiguous: ['one'],
    // ("once" is eleven in Spanish, so this is English only.)
    fused: { once: [1, 'times'], twice: [2, 'times'] },
    negation: /\b(not|no|never|don't|doesn't|didn't|isn't|aren't|can't|cannot|won't|shouldn't|without)\b/,
    notQuantities: ['at times', 'at the same time', 'these days'],
    // "daily" is "al día" or "diario": a frequency, however it is said, names the same unit.
    units: { hour: ['hour', 'hours', 'hourly'], day: ['day', 'days', 'daily'], week: ['week', 'weeks', 'weekly'], times: ['times'] },
  },
  es: {
    name: 'Spanish',
    numbers: table(`
      cero:0 un:1 uno:1 una:1 dos:2 tres:3 cuatro:4 cinco:5 seis:6 siete:7 ocho:8 nueve:9 diez:10
      once:11 doce:12 trece:13 catorce:14 quince:15 dieciseis:16 diecisiete:17 dieciocho:18
      diecinueve:19 veinte:20 veintiun:21 veintiuno:21 veintiuna:21 veintidos:22 veintitres:23
      veinticuatro:24 veinticinco:25 veintiseis:26 veintisiete:27 veintiocho:28 veintinueve:29
      treinta:30 cuarenta:40 cincuenta:50 sesenta:60 setenta:70 ochenta:80 noventa:90 cien:100 mil:1000
      ciento:100 doscientos:200 doscientas:200 trescientos:300 trescientas:300 cuatrocientos:400
      cuatrocientas:400 quinientos:500 quinientas:500 seiscientos:600 seiscientas:600
      setecientos:700 setecientas:700 ochocientos:800 ochocientas:800 novecientos:900
      novecientas:900`),
    ordinals: table('primero:1'),
    months: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre'],
    dateOf: 'de',
    and: 'y',
    connectors: ['y', 'o', 'de', 'con', 'a', 'coma', 'punto'],
    openEnds: `el la los las un una unos unas mi mis tu tus su sus nuestro nuestra este esta ese esa
      no nunca jamas tampoco ni sin pero porque que si cuando como donde aunque pues entonces me te se le
      les lo nos yo en por para del al sobre hasta desde entre es son era fue estoy esta estan estaba
      he ha han hemos habia voy va van puedo puede pueden debo debe deben hay tengo tiene muy mas menos`.split(/\s+/),
    holdWords: ['deje', 'deja', 'dejar', 'suspenda', 'suspende', 'suspender', 'pare', 'evite', 'evitar', 'solo', 'solamente', 'salvo', 'excepto', 'hasta'],
    thousand: 'mil',
    thousandsSeparator: '.',
    clock: { media: 30, cuarto: 15 },
    ambiguous: ['un', 'uno', 'una'],
    fused: {},
    negation: /\b(no|nunca|jamas|sin|tampoco)\b/,
    notQuantities: ['a la hora de', 'a veces', 'tal vez', 'de vez en cuando', 'a la vez', 'hoy en dia'],
    units: {
      hour: ['hora', 'horas'],
      day: ['dia', 'dias', 'diario', 'diaria', 'diarios', 'diarias', 'diariamente'],
      week: ['semana', 'semanas', 'semanal', 'semanales', 'semanalmente'],
      times: ['vez', 'veces'],
    },
  },
} as const satisfies Record<string, LanguageSupport>;

export type Lang = keyof typeof LANGUAGES;
export const LANGS = Object.keys(LANGUAGES) as Lang[];
export const isLang = (v: unknown): v is Lang => typeof v === 'string' && v in LANGUAGES;
export const languageName = (lang: Lang): string => LANGUAGES[lang].name;
export const support = (lang: Lang): LanguageSupport => LANGUAGES[lang];
