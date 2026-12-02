import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SentenceTimer, VoiceActivity } from '../src/commit.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const timer = () => {
  const fired: number[] = [];
  const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now());
  return { t, fired };
};

it('commits after 700 ms of quiet after a piece', () => {
  const { t, fired } = timer();
  t.piece();
  vi.advanceTimersByTime(699);
  expect(fired).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(fired).toHaveLength(1);
  expect(t.waiting).toBe(false);
});

it('waits while the speaker is still talking: "500 miligramos, | 2 veces al día."', () => {
  const { t, fired } = timer();
  t.piece(); // "500 miligramos,"
  for (let i = 0; i < 5; i++) {
    vi.advanceTimersByTime(300);
    t.speaking(); // partials of "2 veces al día" as it is spoken
  }
  expect(fired).toEqual([]);
  // Its final ends in a period: the cascade commits the whole sentence and cancels the wait.
  t.cancel();
  vi.advanceTimersByTime(5000);
  expect(fired).toEqual([]);
});

it('a partial with nothing pending does not start a wait', () => {
  const { t, fired } = timer();
  t.speaking();
  vi.advanceTimersByTime(5000);
  expect(fired).toEqual([]);
  expect(t.waiting).toBe(false);
});

it('never holds a sentence more than 4 s from its first piece, however long the talking goes on', () => {
  const { t, fired } = timer();
  const start = Date.now();
  t.piece();
  for (let i = 0; i < 30; i++) {
    vi.advanceTimersByTime(200);
    t.speaking();
  }
  expect(fired).toEqual([start + 4000]);
});

it('a second piece keeps the first piece as the start of the cap', () => {
  const { t, fired } = timer();
  const start = Date.now();
  t.piece();
  vi.advanceTimersByTime(600);
  t.piece();
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(250);
    t.speaking();
  }
  expect(fired).toEqual([start + 4000]);
});

describe('the sound itself: still talking although no partial has come yet (call bcaa7004)', () => {
  const tone = (amplitude: number, n = 480) => Int16Array.from({ length: n }, (_, i) => Math.round(amplitude * Math.sin(i / 3)));

  it('holds the sentence while the speaker is audibly mid-phrase, and commits once they stop', () => {
    const voice = new VoiceActivity(330, 250, () => Date.now());
    const fired: number[] = [];
    const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => voice.active());
    const start = Date.now();
    t.piece(); // "500 miligramos,"
    // "dos veces al día" is spoken from 400 ms to 1400 ms; its final has not arrived.
    for (let ms = 0; ms < 1400; ms += 20) {
      if (ms >= 400) voice.hear(tone(3000));
      vi.advanceTimersByTime(20);
    }
    expect(fired).toEqual([]);
    // Silence after it: committed shortly after the sound stops (within 250 ms + one recheck).
    vi.advanceTimersByTime(400);
    expect(fired).toHaveLength(1);
    expect(fired[0]! - start).toBeLessThan(1400 + 250 + 150);
  });

  it('line noise is not talking: the 700 ms wait is unchanged', () => {
    const voice = new VoiceActivity(330, 250, () => Date.now());
    const fired: number[] = [];
    const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => voice.active());
    const start = Date.now();
    t.piece();
    for (let ms = 0; ms < 1000; ms += 20) {
      voice.hear(tone(40)); // about -60 dBFS, like the phone line between words
      vi.advanceTimersByTime(20);
    }
    expect(fired).toEqual([start + 700]);
  });

  it('a voice that never stops is still committed at the 4 s cap', () => {
    const voice = new VoiceActivity(330, 250, () => Date.now());
    const fired: number[] = [];
    const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => voice.active());
    const start = Date.now();
    t.piece();
    for (let ms = 0; ms < 6000; ms += 20) {
      voice.hear(tone(3000));
      vi.advanceTimersByTime(20);
    }
    expect(fired).toHaveLength(1);
    expect(fired[0]! - start).toBeGreaterThanOrEqual(4000);
    expect(fired[0]! - start).toBeLessThanOrEqual(4100);
  });
});

describe('a piece hanging on a connector waits for the rest (call 5976b53b)', () => {
  it('"…setenta y" waits past 700 ms for "ocho.", up to the cap', () => {
    const { t, fired } = timer();
    const start = Date.now();
    t.piece(true);
    vi.advanceTimersByTime(3000);
    expect(fired).toEqual([]); // "ocho." would arrive here and commit the whole year
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual([start + 4000]); // never came: committed at the cap, and the guard holds "1970 y"
  });
});

it('knows which endings hang', async () => {
  const { hangsOn } = await import('../src/cascade.ts');
  expect(hangsOn('Nací el 12 de marzo de 1970 y', 'es')).toBe(true);
  expect(hangsOn('Tome dos coma', 'es')).toBe(true);
  expect(hangsOn('Take two point', 'en')).toBe(true);
  expect(hangsOn('Su cita es el doce de', 'es')).toBe(true);
  expect(hangsOn('Tomo 500 miligramos,', 'es')).toBe(false); // a comma: the usual wait
  expect(hangsOn('Tomo 500 miligramos', 'es')).toBe(false);
  expect(hangsOn('setenta y', undefined)).toBe(true); // language not known yet: any language's list
});
