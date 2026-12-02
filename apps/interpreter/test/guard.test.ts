/**
 * The guard with a scripted translator, so each seeded error is exact. The pass condition for every
 * seeded critical error is the same: it is never voiced.
 */
import { describe, expect, it } from 'vitest';
import { guardedTranslate, invented, needsGuard, type TranslationRequest } from '../src/translate.ts';

/** Returns each scripted translation in turn, and records what it was asked. */
function scripted(...outputs: string[]) {
  const asked: TranslationRequest[] = [];
  return {
    asked,
    translate: async (r: TranslationRequest) => {
      asked.push(r);
      return outputs[Math.min(asked.length - 1, outputs.length - 1)]!;
    },
  };
}

const es = (text: string): TranslationRequest => ({ text, from: 'es', to: 'en', speaker: 'patient' });
const en = (text: string): TranslationRequest => ({ text, from: 'en', to: 'es', speaker: 'staff member' });

describe('which sentences are guarded', () => {
  it('sentences with numbers or medications are; small talk is not', () => {
    expect(needsGuard('Tomo metformina de quinientos miligramos.', 'es')).toBe(true);
    expect(needsGuard('Take two tablets.', 'en')).toBe(true);
    expect(needsGuard('Gracias, muy amable.', 'es')).toBe(false);
  });
});

describe('a correct translation is voiced', () => {
  it('first time, with no retry', async () => {
    const t = scripted('I take metformin, five hundred milligrams.');
    const v = await guardedTranslate(t.translate, es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: true, retried: false });
    expect(t.asked).toHaveLength(1);
  });
});

describe('seeded critical errors are never voiced', () => {
  const SEEDED: Array<[string, TranslationRequest, string]> = [
    ['a dose changed', es('Tomo metformina de quinientos miligramos.'), 'I take metformin, fifty milligrams.'],
    ['a dose dropped', es('Tomo metformina de quinientos miligramos.'), 'I take metformin.'],
    ['a medication swapped', en('Take your insulin at night.'), 'Tome su metformina en la noche.'],
    ['a unit changed with a number', en('Take five milligrams.'), 'Tome cinco gramos.'],
    ['a count changed', en('Take two tablets.'), 'Tome tres tabletas.'],
    ['a number invented into a dosed sentence', en('Take your warfarin as usual.'), 'Tome 10 de su warfarina como siempre.'],
  ];
  for (const [what, request, wrong] of SEEDED) {
    it(`${what}: retried once, then not voiced`, async () => {
      const t = scripted(wrong, wrong);
      const v = await guardedTranslate(t.translate, request);
      expect(v.voice).toBe(false);
      expect(t.asked).toHaveLength(2);
      expect(t.asked[1]!.correction).toMatch(/changed critical details/);
    });
  }
});

describe('a retry can recover', () => {
  it('a wrong first translation and a right second one is voiced, marked retried', async () => {
    const t = scripted('I take metformin, fifty milligrams.', 'I take metformin, five hundred milligrams.');
    const v = await guardedTranslate(t.translate, es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: true, retried: true, text: 'I take metformin, five hundred milligrams.' });
  });
});

describe('when the translation service fails', () => {
  it('an empty translation is retried, then reported as a failure, never voiced', async () => {
    const t = scripted('', '');
    const v = await guardedTranslate(t.translate, es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: false, reasons: [expect.stringMatching(/no translation came back/)] });
    expect(t.asked).toHaveLength(2);
    expect(t.asked[1]!.correction).toBeUndefined();
  });
  it('one empty answer then a good one is voiced', async () => {
    const t = scripted('', 'I take metformin, five hundred milligrams.');
    expect(await guardedTranslate(t.translate, es('Tomo metformina de quinientos miligramos.'))).toMatchObject({ voice: true });
  });
});

describe('negation only advises', () => {
  it('a dropped negation is voiced with a warning for the operator, never blocked', async () => {
    const t = scripted('Take two tablets with food.');
    const v = await guardedTranslate(t.translate, es('No tome dos tabletas con comida.'));
    expect(v).toMatchObject({ voice: true, advisory: ['negation may differ'] });
  });
});

describe('sentences without critical details', () => {
  it('flags a number the translation made up', () => {
    expect(invented('Gracias por esperar.', 'es', 'Thanks for waiting 5 minutes.', 'en')).toEqual(['translation added 5']);
    expect(invented('Gracias por esperar.', 'es', 'Thank you for waiting.', 'en')).toEqual([]);
  });
});

describe('a transcript cut off mid-number is held without translating it (call 5976b53b)', () => {
  it('"Nací el 12 de marzo de 1970 y": not spoken, no model call, the operator told why', async () => {
    const t = scripted('I was born on March twelfth, nineteen seventy and');
    const v = await guardedTranslate(t.translate, es('Nací el 12 de marzo de 1970 y'));
    expect(v.voice).toBe(false);
    expect(t.asked).toHaveLength(0);
    expect(v).toMatchObject({ empty: false, found: [{ kind: 'incomplete number', heard: ['12', '1970'], translated: [], blocking: true }] });
    if (!v.voice) expect(v.reasons[0]).toMatch(/^incomplete number: heard \[12, 1970\]/);
  });
});
