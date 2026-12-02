import { describe, expect, it } from 'vitest';
import { labelOf, Voices } from '../src/cascade.ts';

describe('voices on the caller line', () => {
  it('numbers speaker labels as they become voices, and keeps the number', () => {
    const v = new Voices();
    expect(v.see('3', 6)).toBe(1); // whoever has said enough first is voice 1, whatever the recognizer calls them
    expect(v.see('0', 7)).toBe(2);
    expect(v.see('3', 2)).toBe(1);
    expect(v.count).toBe(2);
  });
  it('one voice relabelled at the start is still one voice (call b1f15f3e)', () => {
    const v = new Voices();
    expect(v.see('0', 1)).toBe(1); // "Hola."
    expect(v.see('1', 2)).toBe(1); // "Buenas tardes."
    expect(v.see('1', 8)).toBe(1); // "Quisiera hacer una cita con el doctor, por favor."
    expect(v.count).toBe(1);
  });
  it('a family member correcting a dose is told apart, even briefly', () => {
    const v = new Voices();
    v.see('0', 9); // "Tomo metformina de 500 miligramos 2 veces al día."
    expect(v.see('1', 3)).toBe(2); // "No, son 850."
    expect(v.count).toBe(2);
  });
  it('a stray label on one or two words is not a voice', () => {
    const v = new Voices();
    v.see('0', 9);
    expect(v.see('1', 2)).toBe(1); // "Ah, sí."
    expect(v.count).toBe(1);
  });
  it('no label is no voice, and does not count', () => {
    const v = new Voices();
    expect(v.see(undefined)).toBeUndefined();
    expect(v.see(null)).toBeUndefined();
    expect(v.count).toBe(0);
  });
  it('a final without its own label takes the one most of its words carry', () => {
    expect(labelOf({ speakerId: '1' })).toBe('1');
    expect(labelOf({ words: [{ speakerId: '0' }, { speakerId: '1' }, { speakerId: '1' }] })).toBe('1');
    expect(labelOf({ words: [{}, {}] })).toBeUndefined();
  });
});
