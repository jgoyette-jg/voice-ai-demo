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
    t.piece('hanging');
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
  expect(hangsOn('Ya no', 'es')).toBe(false); // a negation is not a cut number: endsNegated, below
});

it('knows which pieces end on a negation', async () => {
  const { endsNegated } = await import('../src/cascade.ts');
  // "Ya no | tomo la warfarina" came out "Not anymore. / I take warfarin."
  expect(endsNegated('Ya no', 'es')).toBe(true);
  expect(endsNegated('No, no', 'es')).toBe(true);
  expect(endsNegated("You don't", 'en')).toBe(true);
  expect(endsNegated('Never', 'en')).toBe(true);
  expect(endsNegated('No.', 'es')).toBe(false); // an answer, punctuated
  expect(endsNegated('Tomo la pastilla', 'es')).toBe(false);
});

it('a piece ending on a negation waits 1.5 s for its verb, not the 4 s cap: a plain "no" is not left in silence', () => {
  const fired: number[] = [];
  const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => false, 300);
  const start = Date.now();
  t.piece('negated');
  vi.advanceTimersByTime(1499);
  expect(fired).toEqual([]); // "tengo alergia a la penicilina" would arrive here and join it
  vi.advanceTimersByTime(1);
  expect(fired).toEqual([start + 1500]);
});

describe('L2: a piece that reads as a finished sentence commits after a shorter pause', () => {
  const short = () => {
    const fired: number[] = [];
    const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => false, 300);
    return { t, fired };
  };

  it('commits a complete piece after 300 ms, an open one after 700', () => {
    const a = short();
    a.t.piece('complete');
    vi.advanceTimersByTime(300);
    expect(a.fired).toHaveLength(1);
    const b = short();
    b.t.piece('open');
    vi.advanceTimersByTime(699);
    expect(b.fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(b.fired).toHaveLength(1);
  });

  it('a partial after a complete piece puts the full wait back: more words are coming', () => {
    const { t, fired } = short();
    t.piece('complete');
    vi.advanceTimersByTime(200);
    t.speaking();
    vi.advanceTimersByTime(600);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(fired).toHaveLength(1);
  });

  it('still waits while the speaker is audibly talking', () => {
    let busy = true;
    const fired: number[] = [];
    const t = new SentenceTimer(() => fired.push(Date.now()), 700, 4000, () => Date.now(), () => busy, 300);
    t.piece('complete');
    vi.advanceTimersByTime(600);
    expect(fired).toEqual([]);
    busy = false;
    vi.advanceTimersByTime(100);
    expect(fired).toHaveLength(1);
  });
});

it('knows which pieces read as finished, and holds any with a negation (eval/interp/negationSplit.ts)', async () => {
  const { readsComplete } = await import('../src/cascade.ts');
  // Finished, no negation: the short wait.
  expect(readsComplete('Tomo la pastilla en la mañana', 'es')).toBe(true);
  expect(readsComplete('The doctor wants to see you next week', 'en')).toBe(true);
  expect(readsComplete('You can eat normally the night before', 'en')).toBe(true);
  // A negation or a hold word anywhere: the rest of the sentence may change what it means.
  expect(readsComplete('Never take it', 'en')).toBe(false);
  expect(readsComplete('No tengo dolor', 'es')).toBe(false);
  expect(readsComplete("The nurse can't see you", 'en')).toBe(false);
  expect(readsComplete('Stop taking it', 'en')).toBe(false);
  expect(readsComplete('Deje la pastilla hasta el lunes', 'es')).toBe(false);
  // Open endings: an article, an auxiliary, a connector, a comma, a number still being said.
  expect(readsComplete('Tomo la pastilla en la', 'es')).toBe(false);
  expect(readsComplete('I think the results are', 'en')).toBe(false);
  expect(readsComplete('Tomo metformina de', 'es')).toBe(false);
  expect(readsComplete('Tomo la pastilla en la mañana,', 'es')).toBe(false);
  expect(readsComplete('Tomo metformina de quinientos', 'es')).toBe(false);
  expect(readsComplete('My sugar was 210', 'en')).toBe(false);
  expect(readsComplete('Tomo metformina 500 miligramos', 'es')).toBe(false); // "| 2 veces al día" may follow
  expect(readsComplete('Take fifteen milligrams', 'en')).toBe(false);
  expect(readsComplete('Take 500 milligrams twice a day with food', 'en')).toBe(true);
  // Too short to stand alone.
  expect(readsComplete('The nurse', 'en')).toBe(false);
  // Punctuated: commits at once anyway, not by this rule.
  expect(readsComplete('Gracias.', 'es')).toBe(false);
});
