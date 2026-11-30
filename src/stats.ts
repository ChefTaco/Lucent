/** Exact small-sample statistics for paired binary outcomes. */

export type PairedCounts = {
  /** Pairs where both outcomes are resolved. */
  n: number;
  both: number;
  onlyFirst: number;
  onlySecond: number;
  neither: number;
  /** Pairs with at least one missing outcome. They are reported, never imputed. */
  unresolved: number;
};
export function pairedCounts(
  first: readonly (boolean | null)[],
  second: readonly (boolean | null)[],
): PairedCounts {
  if (first.length !== second.length) throw Error('Paired outcomes must have equal length');
  const counts = { n: 0, both: 0, onlyFirst: 0, onlySecond: 0, neither: 0, unresolved: 0 };
  first.forEach((a, i) => {
    const b = second[i]!;
    if (a === null || b === null) return void counts.unresolved++;
    counts.n++;
    if (a && b) counts.both++;
    else if (a) counts.onlyFirst++;
    else if (b) counts.onlySecond++;
    else counts.neither++;
  });
  return counts;
}

const logChoose = (n: number, k: number) => {
  let total = 0;
  for (let i = 1; i <= k; i++) total += Math.log(n - k + i) - Math.log(i);
  return total;
};
/** P(X >= k) for X ~ Binomial(n, 1/2). */
export function binomialUpperTail(k: number, n: number) {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 0) throw Error('Invalid binomial tail');
  if (k <= 0) return 1;
  if (k > n) return 0;
  let total = 0;
  for (let i = k; i <= n; i++) total += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, total);
}
/**
 * Exact McNemar (sign) test on discordant pairs. `wins` counts pairs only the first condition solved,
 * `losses` pairs only the second solved. `greater` tests whether the first condition is better.
 */
export function exactMcNemar(wins: number, losses: number, alternative: 'greater' | 'two-sided' = 'two-sided') {
  const n = wins + losses;
  if (n === 0) return 1;
  if (alternative === 'greater') return binomialUpperTail(wins, n);
  return Math.min(1, 2 * binomialUpperTail(Math.max(wins, losses), n));
}
/** Wilson score interval for a binomial proportion; null without observations. */
export function wilson(successes: number, n: number, z = 1.959963984540054) {
  if (!n) return null;
  const p = successes / n,
    z2 = z * z;
  const center = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half = (z / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { lower: Math.max(0, center - half), upper: Math.min(1, center + half) };
}
