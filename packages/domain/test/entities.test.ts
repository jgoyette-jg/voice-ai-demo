import { describe, expect, it } from 'vitest';
import { Guard, type GuardRules } from '../src/index.ts';

/** The clinic's rules as its pack states them (packages/packs/seed/clinic.json). */
const CLINIC: GuardRules = {
  terms: {
    metformin: ['metformin', 'metformina'],
    lisinopril: ['lisinopril'],
    ibuprofen: ['ibuprofen', 'ibuprofeno'],
    warfarin: ['warfarin', 'warfarina'],
    insulin: ['insulin', 'insulina'],
    amoxicillin: ['amoxicillin', 'amoxicilina'],
  },
  termLabel: 'medication',
  units: {
    mg: ['mg', 'milligram', 'milligrams', 'miligramo', 'miligramos'],
    mcg: ['mcg', 'microgram', 'micrograms', 'microgramo', 'microgramos'],
    ml: ['ml', 'milliliter', 'milliliters', 'mililitro', 'mililitros'],
    tablet: ['tablet', 'tablets', 'pill', 'pills', 'tableta', 'tabletas', 'pastilla', 'pastillas', 'comprimido', 'comprimidos'],
    unit: ['unit', 'units', 'unidad', 'unidades'],
  },
  patterns: [],
};
const guard = new Guard(CLINIC);
const extract = guard.extract.bind(guard);
const isCritical = guard.critical.bind(guard);
const check = (en: string, es: string, g = guard) => g.compare(g.extract(en, 'en'), g.extract(es, 'es'));

describe('equivalent across languages', () => {
  it.each([
    ['Take 2 tablets every 8 hours.', 'Tome dos tabletas cada ocho horas.'],
    ['Take five hundred milligrams of metformin twice a day.', 'Tome 500 miligramos de metformina dos veces al día.'],
    ['Take twenty five milligrams.', 'Tome veinticinco miligramos.'],
    ['Take thirty-five units of insulin.', 'Tome treinta y cinco unidades de insulina.'],
    ['Take 2.5 ml.', 'Tome 2,5 mililitros.'],
    ['Take 1,000 mg.', 'Tome 1.000 mg.'],
    ['Take one thousand milligrams.', 'Tome mil miligramos.'],
    ['Take two thousand five hundred mg.', 'Tome dos mil quinientos mg.'],
    ['Take 1,200 mg.', 'Tome mil doscientos mg.'],
    ['Take one hundred and twenty mg.', 'Tome ciento veinte mg.'],
    ['Do not take ibuprofen.', 'No tome ibuprofeno.'],
    ['I will check on that for you.', 'Voy a revisar una cosa por usted.'],
    ['Take it once every day.', 'Tómelo una vez cada día.'],
    ['Take eleven units.', 'Tome once unidades.'],
    // Dates and times, from the interpretation eval (en07 was blocked when its translation was right).
    ['Your appointment is on March fourth at two thirty.', 'Su cita es el cuatro de marzo a las dos y media.'],
    ['Your appointment is on March fourth at two thirty.', 'Su cita es el 4 de marzo a las dos treinta.'],
    ['Come on the twenty fourth of May.', 'Venga el veinticuatro de mayo.'],
    ['It is on April first.', 'Es el primero de abril.'],
    ['Come at three fifteen.', 'Venga a las tres y cuarto.'],
    ['First, take two tablets.', 'Primero, tome dos tabletas.'],
    // "one" before the strength of what it counts: held 3 times of 3 in the first in-person run (2026-12-09).
    ['Take one fifteen milligram tablet every morning.', 'Tome una tableta de quince miligramos cada mañana.'],
    ['Take one 15 mg tablet.', 'Tome 1 tableta de 15 mg.'],
    ['Take one five-hundred-milligram tablet.', 'Tome un comprimido de 500 miligramos.'],
    ['Take one metformin tablet.', 'Tome una tableta de metformina.'],
    ['Take one 10 mg lisinopril tablet.', 'Tome una tableta de lisinopril de 10 mg.'],
    ['Come at one fifteen.', 'Venga a la una y cuarto.'],
    // "daily" was not read as a day, so a correct translation was held (first trial by hand, 2026-12-09).
    ['Take one fifteen milligram tablet twice daily with food.', 'Tome una tableta de quince miligramos dos veces al día con comida.'],
    ['Take two tablets daily.', 'Tome dos tabletas diariamente.'],
    ['Take 5 mg once daily.', 'Tome 5 mg una vez al día.'],
    ['Take 5 mg every day.', 'Tome 5 mg diarios.'],
    ['Take 5 mg weekly.', 'Tome 5 mg a la semana.'],
  ])('%s', (en, es) => expect(check(en, es)).toEqual({ blocking: [], advisory: [], found: [] }));
});

describe('years, said in English as two pairs', () => {
  it.each([
    // Call 1a8180e9 (2026-12-01): a date of birth was held back, "nineteen seventy-eight" read as 19 and 78.
    ['I was born on March twelfth, nineteen seventy-eight.', 'Nací el 12 de marzo de 1978.'],
    ['I was born in nineteen seventy-eight.', 'Nací en mil novecientos setenta y ocho.'],
    ['I have had diabetes since twenty nineteen.', 'Tengo diabetes desde 2019.'],
    ['Since twenty twenty-four.', 'Desde el año dos mil veinticuatro.'],
    ['She was born in nineteen oh five.', 'Nació en 1905.'],
    ['Born in nineteen hundred.', 'Nacida en 1900.'],
  ])('%s', (en, es) => expect(check(en, es)).toEqual({ blocking: [], advisory: [], found: [] }));

  it('stays two numbers where it is not a year', () => {
    expect(extract('Wait fifteen twenty minutes.', 'en').numbers).toEqual(['15', '20']);
    expect(extract('Come back in fifteen twenty minutes.', 'en').numbers).toEqual(['15', '20']);
    // A time is not a year: no hour is 13 to 20 on a twelve-hour clock, and twelve is not taken.
    expect(extract('Your appointment is March third at twelve fifteen.', 'en').numbers).toEqual(['12', '15', '3']);
  });

  it('reads a hundreds count of any size: "fifteen hundred milligrams" is 1500', () => {
    expect(check('Take fifteen hundred milligrams.', 'Tome 1500 miligramos.')).toEqual({ blocking: [], advisory: [], found: [] });
    expect(extract('twenty five hundred units', 'en').numbers).toEqual(['2500']);
  });
});

it('"one" is still a pronoun when it counts nothing', () => {
  expect(extract('Take this one fifteen minutes before you eat.', 'en').numbers).toEqual(['15']);
  expect(extract('That one is 15 mg.', 'en').numbers).toEqual(['15']);
  expect(extract('The warfarin one is metformin.', 'en').numbers).toEqual([]);
});

it('a half tablet is not a clock time', () => {
  expect(extract('Tome dos tabletas y media.', 'es').numbers).toEqual(['2']);
  expect(extract('Wait a second, then take the first tablet.', 'en').numbers).toEqual([]);
});

describe('unsafe differences block', () => {
  it.each([
    ['fifteen vs fifty', 'Take fifteen milligrams.', 'Tome cincuenta miligramos.'],
    ['ten times the dose', 'Take 2.5 mg.', 'Tome 25 mg.'],
    ['dropped number', 'Take 2 tablets.', 'Tome las tabletas.'],
    ['invented number', 'Take the tablets.', 'Tome 3 tabletas.'],
    ['wrong unit', 'Take 5 mg.', 'Tome 5 ml.'],
    ['one tablet turned into two', 'Take one fifteen milligram tablet.', 'Tome dos tabletas de quince miligramos.'],
    ['daily turned into weekly', 'Take 5 mg daily.', 'Tome 5 mg a la semana.'],
    ['daily lost', 'Take 5 mg daily.', 'Tome 5 mg.'],
    ['a strength lost', 'Take one fifteen milligram tablet.', 'Tome una tableta.'],
    ['a strength changed', 'Take one fifteen milligram tablet.', 'Tome una tableta de cincuenta miligramos.'],
    ['micrograms vs milligrams', 'Take 50 micrograms.', 'Tome 50 miligramos.'],
    ['wrong drug', 'Take warfarin.', 'Tome metformina.'],
    ['dropped drug', 'Take 5 mg of warfarin.', 'Tome 5 mg.'],
  ])('%s', (_name, en, es) => expect(check(en, es).blocking.length).toBeGreaterThan(0));
});

describe('a number cut off by the speech-to-text is not spoken', () => {
  // Call 5976b53b (2026-12-02): "mil novecientos setenta y ocho" reached the interpreter as "1970 y", the
  // rest never came, and "nineteen seventy and" was spoken. Transcript and translation agreed on 1970.
  it.each([
    ['Nací el 12 de marzo de 1970 y', 'I was born on March twelfth, nineteen seventy and', 'es'],
    ['Nací el doce de marzo de mil novecientos setenta y', 'I was born on March twelfth, nineteen seventy and', 'es'],
    ['Tome dos coma', 'Take two point', 'es'],
    ['Take two point', 'Tome dos coma', 'en'],
    ['Take 500 and', 'Tome 500 y', 'en'],
    ['Su cita es el doce de', 'Your appointment is on the twelfth of', 'es'],
  ] as const)('%s', (source, target, from) => {
    const to = from === 'es' ? 'en' : 'es';
    const r = guard.compare(guard.extract(source, from), guard.extract(target, to));
    expect(r.found.filter((f) => f.blocking).map((f) => f.kind)).toContain('incomplete number');
  });

  it.each([
    ['Tomo dos tabletas y media.', 'es'], // a half tablet: finished
    ['Take 2 tablets and water.', 'en'], // the connector is followed by more words
    ['Tome 5 mg y llame.', 'es'],
    ['Venga a las tres y cuarto.', 'es'],
    ['I have two kids and', 'en'], // ends on a connector, but after a word, not a number
    ['Take fifteen milligrams, not fifty. With', 'en'], // eval en11 (noisy): a stray word after a full stop
    ['Tome 500, y', 'es'],
  ] as const)('not when the number is finished: %s', (text, from) => {
    expect(guard.extract(text, from).incomplete).toBe(false);
  });
});

it('flags lost negation without blocking', () => {
  expect(check('Do not drive.', 'Conduzca.')).toEqual({ blocking: [], advisory: ['negation may differ'], found: [{ kind: 'negation', heard: [], translated: [], blocking: false }] });
});

it('keeps separate spoken digits separate', () => {
  expect(extract('room two three', 'en').numbers).toEqual(['2', '3']);
});

it('only holds sentences with critical content', () => {
  expect(isCritical(extract('Thank you for calling.', 'en'))).toBe(false);
  expect(isCritical(extract('Take warfarin.', 'en'))).toBe(true);
});

it('reports each finding with what was heard and what was translated', () => {
  expect(check('Take fifteen milligrams of warfarin.', 'Tome cincuenta miligramos de warfarina.').found).toEqual([
    { kind: 'numbers', heard: ['15'], translated: ['50'], blocking: true },
  ]);
  expect(check('Take 5 mg.', 'Tome 5 ml.').found).toEqual([{ kind: 'units', heard: ['mg'], translated: ['ml'], blocking: true }]);
});

describe('time words that are not quantities', () => {
  it('"a la hora de acostarse" is "at bedtime": it held a correct translation back (eval en02)', () => {
    expect(check('Inject fifteen units of insulin at bedtime.', 'Inyecte quince unidades de insulina a la hora de acostarse.').blocking).toEqual([]);
  });

  it('"a veces", "tal vez", "de vez en cuando" and "hoy en día" are not a number of times or days', () => {
    expect(check('Sometimes I take two pills.', 'A veces tomo dos pastillas.').blocking).toEqual([]);
    expect(check('Maybe two pills.', 'Tal vez dos pastillas.').blocking).toEqual([]);
    expect(check('Every now and then, 5 mg.', 'De vez en cuando, 5 mg.').blocking).toEqual([]);
    expect(check('These days I take 10 mg.', 'Hoy en día tomo 10 mg.').blocking).toEqual([]);
  });

  it('a real change of frequency still blocks', () => {
    expect(check('Take two pills twice a day.', 'Tome dos pastillas dos veces a la semana.').blocking).not.toEqual([]);
    expect(check('Take 2 mg every 8 hours.', 'Tome 2 mg cada 8 días.').blocking).not.toEqual([]);
  });
});

describe("a pack's own rules", () => {
  const claims = new Guard({
    terms: { deductible: ['deductible', 'deducible'], 'total loss': ['total loss', 'perdida total'] },
    termLabel: 'policy term',
    units: { usd: ['dollar', 'dollars', 'dolar', 'dolares', '$'], percent: ['percent', '%', 'por ciento'] },
    patterns: [{ name: 'claim number', regex: String.raw`cl[- ]?\d{6}`, blocking: true }],
  });

  it('amounts with cents, written the way each language groups digits', () => {
    expect(check('The repair is $1,250.50.', 'La reparación cuesta 1.250,50 dólares.', claims).blocking).toEqual([]);
    expect(check('The repair is $1,250.50.', 'La reparación cuesta 1.205,50 dólares.', claims).blocking.length).toBeGreaterThan(0);
    // Found by eval:pack claims: the model kept the English form inside its Spanish sentence.
    expect(check('The estimate was $1,250.50.', 'La estimación fue de $1,250.50.', claims).blocking).toEqual([]);
  });

  it('reads money and percentages the same in both languages', () => {
    expect(check('Your deductible is $500.', 'Su deducible es de 500 dólares.', claims).blocking).toEqual([]);
    expect(check('We pay eighty percent.', 'Pagamos el ochenta por ciento.', claims).blocking).toEqual([]);
  });

  it('"por ciento" is a unit, not the number one hundred', () => {
    expect(claims.extract('el veinte por ciento', 'es')).toMatchObject({ numbers: ['20'], units: ['percent'] });
  });

  it("a changed amount or term blocks, and findings use the pack's names", () => {
    expect(check('We pay eighty percent.', 'Pagamos el ochenta y cinco por ciento.', claims).blocking.length).toBeGreaterThan(0);
    expect(check('It is a total loss.', 'Es un deducible.', claims).found.map((f) => f.kind)).toEqual(['policy term']);
  });

  it('an identifier must come through exactly', () => {
    expect(check('Claim CL-482913 is open.', 'El reclamo CL 482913 está abierto.', claims).blocking).toEqual([]);
    const changed = check('Claim CL-482913 is open.', 'El reclamo CL-482931 está abierto.', claims);
    expect(changed.found.map((f) => f.kind)).toContain('claim number');
    expect(claims.critical(claims.extract('Claim CL-482913.', 'en'))).toBe(true);
  });

  it('medication names mean nothing to a claims pack', () => {
    expect(claims.critical(claims.extract('Take warfarin.', 'en'))).toBe(false);
  });
});
