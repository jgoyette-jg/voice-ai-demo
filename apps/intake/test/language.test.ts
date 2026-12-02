import { describe, expect, it } from 'vitest';
import { afterTurn } from '../src/language.ts';

const served = ['en', 'es'] as const;
const start = { language: 'en' as const, confirmed: false };

describe('the call language after a caller turn', () => {
  it('switches on a single word while the language is not yet confirmed: "Hola" after the greeting', () => {
    expect(afterTurn(start, [{ language: 'es', text: 'Hola' }], served)).toEqual({ language: 'es', confirmed: true });
  });
  it('once confirmed, an "OK" in another language does not flip it; two or more words do', () => {
    const spanish = { language: 'es' as const, confirmed: true };
    expect(afterTurn(spanish, [{ language: 'en', text: 'OK.' }], served)).toEqual(spanish);
    expect(afterTurn(spanish, [{ language: 'en', text: 'Sorry, can we speak English?' }], served)).toEqual({ language: 'en', confirmed: true });
  });
  it('confirms the language already spoken after two words in it', () => {
    expect(afterTurn(start, [{ language: 'en', text: 'Hi' }], served)).toEqual(start);
    expect(afterTurn(start, [{ language: 'en', text: 'Hi there' }], served)).toEqual({ language: 'en', confirmed: true });
  });
  it('goes by most of the words across the turn, and reads region codes', () => {
    const heard = [
      { language: 'es-419', text: 'Hola, necesito ayuda con mi receta' },
      { language: 'en', text: 'OK' },
    ];
    expect(afterTurn(start, heard, served)).toEqual({ language: 'es', confirmed: true });
  });
  it('never switches to a language the pack does not serve, nor on nothing heard', () => {
    expect(afterTurn(start, [{ language: 'fr', text: 'Bonjour, je voudrais un rendez-vous' }], served)).toEqual(start);
    expect(afterTurn(start, [{ language: null, text: 'Hola' }, { language: 'es', text: '...' }], served)).toEqual(start);
    expect(afterTurn(start, [], served)).toEqual(start);
  });
});
