/** What the operator's screen is told on the 'session' and 'guard' topics, built from the guard's verdicts. */
import { describe, expect, it } from 'vitest';
import { captionId, reasonsOf, sessionInfo } from '../src/topics.ts';
import { guardedTranslate, inventedFindings, type TranslationRequest } from '../src/translate.ts';

const es = (text: string): TranslationRequest => ({ text, from: 'es', to: 'en', speaker: 'patient' });
const always = (out: string) => async () => out;

describe('caption ids', () => {
  it('are namespaced by attempt, so a replacement never merges with the one it replaced', () => {
    expect(captionId(3, 7)).toBe('3:7');
    expect(captionId(4, 7)).not.toBe(captionId(3, 7));
  });
});

describe('the session topic', () => {
  it('says which engine and mode, and whether doses are checked first', () => {
    expect(sessionInfo({ engine: 'cascade', testing: false, translating: true, attempt: 2, callerLanguage: 'es' })).toEqual({
      engine: 'cascade',
      mode: 'translating',
      attempt: 2,
      callerLanguage: 'es',
      guard: true,
      diarize: true,
    });
    expect(sessionInfo({ engine: 's2s', testing: false, translating: true, attempt: 1, callerLanguage: 'es' })).toMatchObject({ engine: 's2s', guard: false });
    expect(sessionInfo({ engine: 'cascade', testing: false, translating: false, attempt: 1, callerLanguage: 'en' })).toMatchObject({ mode: 'passthrough', guard: false });
    expect(sessionInfo({ engine: 'cascade', testing: true, translating: false, attempt: 1, callerLanguage: undefined })).toMatchObject({ mode: 'tone', callerLanguage: null });
  });
});

describe('guard reasons', () => {
  it('a held sentence carries what was heard and what was translated', async () => {
    const v = await guardedTranslate(always('I take metformin, fifty milligrams.'), es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: false, empty: false });
    expect(reasonsOf(v.found)).toEqual([{ kind: 'numbers', heard: ['500'], translated: ['50'] }]);
  });
  it('no translation at all is empty, with no reasons', async () => {
    const v = await guardedTranslate(always(''), es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: false, empty: true, found: [] });
  });
  it('a voiced sentence carries only advisory reasons', async () => {
    const v = await guardedTranslate(always('I take metformin, five hundred milligrams.'), es('Tomo metformina de quinientos miligramos.'));
    expect(v).toMatchObject({ voice: true, found: [] });
  });
  it('a number the translation invented, found after it was spoken', () => {
    expect(reasonsOf(inventedFindings('Gracias, doctor.', 'es', 'Thank you, doctor, take 10.', 'en'))).toEqual([{ kind: 'numbers', heard: [], translated: ['10'] }]);
  });
});
