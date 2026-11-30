import { describe, expect, it } from 'vitest';
import { chrF, intervalWords, passHatK, percentile, wilson } from '../src/evalStats.ts';

describe('Wilson intervals', () => {
  it('24 of 24 is "at least 86%", not 100%', () => {
    const i = wilson(24, 24);
    expect(i.high).toBe(1);
    expect(i.low).toBeCloseTo(0.8619, 3);
    expect(intervalWords(i)).toBe('24/24 (95% CI 86-100%)');
  });

  it('matches the textbook value for 8 of 10', () => {
    const i = wilson(8, 10);
    expect(i.low).toBeCloseTo(0.4902, 3);
    expect(i.high).toBeCloseTo(0.9433, 3);
  });

  it('none of n has a lower bound of 0; no trials say nothing', () => {
    expect(wilson(0, 16).low).toBe(0);
    expect(wilson(0, 0)).toMatchObject({ low: 0, high: 1 });
  });
});

describe('pass^k', () => {
  it('equals the success rate at k = 1', () => {
    expect(passHatK([{ n: 4, c: 3 }, { n: 4, c: 4 }], 1)).toBeCloseTo(0.875);
  });

  it('falls for an inconsistent task: 3 of 4 passes is pass^2 = 0.5, pass^4 = 0', () => {
    expect(passHatK([{ n: 4, c: 3 }], 2)).toBeCloseTo(0.5);
    expect(passHatK([{ n: 4, c: 3 }], 4)).toBe(0);
  });

  it('needs at least k runs per task', () => {
    expect(() => passHatK([{ n: 2, c: 2 }], 3)).toThrow(/at least 3 runs/);
  });
});

describe('percentiles', () => {
  it('interpolates linearly, like numpy', () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(48);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('chrF', () => {
  it('is 100 for an exact match and 0 for nothing in common', () => {
    expect(chrF('Tome dos tabletas.', 'Tome dos tabletas.')).toBe(100);
    expect(chrF('xyz', 'abc')).toBe(0);
  });

  it('ignores spacing, and rewards closer wording', () => {
    expect(chrF('Tome dos  tabletas', 'Tome dos tabletas')).toBe(100);
    const close = chrF('Tome dos tabletas cada ocho horas.', 'Tome dos tabletas cada 8 horas.');
    const far = chrF('Ingiera un par de comprimidos tres veces al día.', 'Tome dos tabletas cada 8 horas.');
    expect(close).toBeGreaterThan(far);
  });
});
