import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SentenceTimer } from '../src/commit.ts';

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
