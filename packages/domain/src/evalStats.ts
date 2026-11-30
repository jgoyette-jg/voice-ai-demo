/**
 * Statistics for eval results, chosen for small eval sets (docs/evals.md).
 *
 * - Wilson score intervals for pass rates: the usual mean +/- 1.96 standard errors (Miller 2024,
 *   arXiv 2411.00640) assumes many questions, and is badly wrong near 0% or 100% with a few dozen
 *   (Bowyer et al. 2025, arXiv 2503.01747). 24 of 24 is not "100%": it is "at least 86%".
 * - pass^k (tau-bench, arXiv 2406.12045): the chance that k independent tries all succeed, estimated
 *   per task from n tries with c successes as C(c,k)/C(n,k), averaged over tasks.
 * - Percentiles for latency: a distribution, not a single number.
 */

export interface Interval {
  /** Successes over trials, as a fraction. */
  rate: number;
  low: number;
  high: number;
  successes: number;
  trials: number;
  /** The confidence level, e.g. 0.95. */
  level: number;
}

/** Two-sided z for common confidence levels. */
const Z: Record<string, number> = { '0.9': 1.6448536, '0.95': 1.959964, '0.99': 2.5758293 };

/** The Wilson score interval for `successes` out of `trials`. */
export function wilson(successes: number, trials: number, level = 0.95): Interval {
  if (trials <= 0) return { rate: 0, low: 0, high: 1, successes, trials, level };
  const z = Z[String(level)] ?? 1.959964;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  // Exact at the edges: all passed means the upper bound is 1, none means the lower bound is 0.
  return { rate: p, low: successes === 0 ? 0 : Math.max(0, centre - half), high: successes === trials ? 1 : Math.min(1, centre + half), successes, trials, level };
}

/** "24/24 (95% CI 86-100%)". */
export function intervalWords(i: Interval): string {
  const pct = (x: number) => `${Math.round(x * 100)}`;
  return `${i.successes}/${i.trials} (${Math.round(i.level * 100)}% CI ${pct(i.low)}-${pct(i.high)}%)`;
}

/** n choose k, exact for the small numbers evals use. */
function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * pass^k over tasks: each task ran `n` times with `c` successes. Needs k <= n for every task.
 * pass^1 is the plain success rate; pass^k falls as k grows unless the agent is consistent.
 */
export function passHatK(tasks: Array<{ n: number; c: number }>, k: number): number {
  if (!tasks.length) return 0;
  for (const t of tasks) if (k > t.n) throw new Error(`pass^${k} needs at least ${k} runs per task (a task has ${t.n})`);
  return tasks.reduce((s, t) => s + choose(t.c, k) / choose(t.n, k), 0) / tasks.length;
}

/** The p-th percentile (0-100) by linear interpolation; null for no data. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

/**
 * chrF (Popovic 2015) as sacreBLEU computes it by default: character n-grams of order 1 to 6, spaces
 * removed, precision and recall averaged over the orders, F-score with beta 2 (recall weighted
 * twice). 0 to 100. A surface metric: it rewards wording close to the reference, so a correct but
 * differently worded translation scores lower. Report it next to a learned metric, never alone.
 */
export function chrF(hypothesis: string, reference: string, order = 6, beta = 2): number {
  const grams = (s: string, n: number) => {
    const t = s.replace(/\s+/g, '');
    const m = new Map<string, number>();
    for (let i = 0; i + n <= t.length; i++) m.set(t.slice(i, i + n), (m.get(t.slice(i, i + n)) ?? 0) + 1);
    return m;
  };
  let precisionSum = 0;
  let recallSum = 0;
  let orders = 0;
  for (let n = 1; n <= order; n++) {
    const h = grams(hypothesis, n);
    const r = grams(reference, n);
    const hTotal = [...h.values()].reduce((a, b) => a + b, 0);
    const rTotal = [...r.values()].reduce((a, b) => a + b, 0);
    if (!hTotal || !rTotal) continue;
    let match = 0;
    for (const [g, c] of h) match += Math.min(c, r.get(g) ?? 0);
    precisionSum += match / hTotal;
    recallSum += match / rTotal;
    orders++;
  }
  if (!orders) return 0;
  const p = precisionSum / orders;
  const r = recallSum / orders;
  if (!p && !r) return 0;
  const b2 = beta * beta;
  return (100 * ((1 + b2) * p * r)) / (b2 * p + r);
}
