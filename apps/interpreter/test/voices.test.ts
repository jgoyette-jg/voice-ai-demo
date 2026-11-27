import { describe, expect, it } from 'vitest';
import { labelOf, Voices } from '../src/cascade.ts';

describe('voices on the caller line', () => {
  it('numbers speaker labels by first appearance, and keeps the number', () => {
    const v = new Voices();
    expect(v.see('3')).toBe(1); // whoever speaks first is voice 1, whatever the recognizer calls them
    expect(v.see('0')).toBe(2);
    expect(v.see('3')).toBe(1);
    expect(v.count).toBe(2);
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
