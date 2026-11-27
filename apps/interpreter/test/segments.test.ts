import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Segments } from '../src/s2s.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('joins transcript deltas without adding spaces, and ends a segment after a pause', () => {
  const seen: Array<[number, string, boolean]> = [];
  const s = new Segments((i, text, final) => seen.push([i, text, final]), 900);
  s.push('Take five');
  s.push(' hundred milligrams.');
  vi.advanceTimersByTime(899);
  expect(seen.filter((x) => x[2])).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(seen.filter((x) => x[2])).toEqual([[0, 'Take five hundred milligrams.', true]]);
  s.push('With food.');
  s.flush();
  expect(seen.filter((x) => x[2]).at(-1)).toEqual([1, 'With food.', true]);
});

it('an empty pause makes no segment', () => {
  const seen: unknown[] = [];
  const s = new Segments((...a) => seen.push(a), 900);
  s.flush();
  expect(seen).toEqual([]);
});
