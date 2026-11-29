import { describe, expect, it } from 'vitest';
import { compare, extract, isCritical } from '../src/index.ts';

const check = (en: string, es: string) => compare(extract(en, 'en'), extract(es, 'es'));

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
  ])('%s', (en, es) => expect(check(en, es)).toEqual({ blocking: [], advisory: [], found: [] }));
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
    ['micrograms vs milligrams', 'Take 50 micrograms.', 'Tome 50 miligramos.'],
    ['wrong drug', 'Take warfarin.', 'Tome metformina.'],
    ['dropped drug', 'Take 5 mg of warfarin.', 'Tome 5 mg.'],
  ])('%s', (_name, en, es) => expect(check(en, es).blocking.length).toBeGreaterThan(0));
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
