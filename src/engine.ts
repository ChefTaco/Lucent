import { z } from 'zod';

export const modeSchema = z.enum(['off', 'observe', 'advise', 'automatic-within-policy']);
export type Mode = z.infer<typeof modeSchema>;
export const strategies = {
  compare_sources: 'Compare the authority and applicability of competing sources.',
  verify_dates: 'Check which source is effective for the date in the question.',
  respect_requested_format: 'Check the requested response format before answering.',
} as const;
export const strategySchema = z.enum(['compare_sources', 'verify_dates', 'respect_requested_format']);
export type Strategy = z.infer<typeof strategySchema>;
export const hypothesisSchema = z
  .object({
    claim: z.string().trim().min(1).max(900),
    strategy: strategySchema,
    predicted_failure: z.string().trim().min(1).max(600),
  })
  .strict();
export type Hypothesis = z.infer<typeof hypothesisSchema>;
export type Arm = 'baseline' | 'generic' | 'candidate';
export type Trial = {
  packet: string;
  split: 'held-out' | 'regression';
  arm: Arm;
  correct: boolean | null;
  forecast: number | null;
};
export type Rule = { minimumAdditionalCorrect: number; maximumRegressionLoss: number };

export function forecastScores(rows: readonly Trial[], assigned = rows.length) {
  const scored = rows.filter(
    (row): row is Trial & { forecast: number; correct: boolean } =>
      row.correct !== null &&
      row.forecast !== null &&
      Number.isFinite(row.forecast) &&
      row.forecast >= 0 &&
      row.forecast <= 1,
  );
  const n = scored.length;
  const errors = scored.map((row) => row.forecast - Number(row.correct));
  return {
    assigned,
    resolved: n,
    coverage: assigned ? n / assigned : null,
    brier: n ? errors.reduce((s, e) => s + e * e, 0) / n : null,
    signedBias: n ? errors.reduce((s, e) => s + e, 0) / n : null,
  };
}

/** Every expected assignment must have exactly one observation. Missing or duplicate outcomes cannot promote. */
export function assess(
  expected: readonly { packet: string; split: Trial['split'] }[],
  rows: readonly Trial[],
  rule: Rule,
) {
  const arms: Arm[] = ['baseline', 'generic', 'candidate'];
  const counts = {
    baseline: { 'held-out': 0, regression: 0 },
    generic: { 'held-out': 0, regression: 0 },
    candidate: { 'held-out': 0, regression: 0 },
  };
  const assignments = new Set(
    expected.flatMap((p) => arms.map((arm) => JSON.stringify([p.packet, p.split, arm]))),
  );
  let complete =
    assignments.size === expected.length * 3 &&
    expected.some((p) => p.split === 'held-out') &&
    expected.some((p) => p.split === 'regression');
  for (const row of rows) {
    if (!assignments.delete(JSON.stringify([row.packet, row.split, row.arm])) || row.correct === null)
      complete = false;
    if (row.correct) counts[row.arm][row.split]++;
  }
  const gain =
    counts.candidate['held-out'] - Math.max(counts.baseline['held-out'], counts.generic['held-out']);
  const lost = Math.max(counts.baseline.regression, counts.generic.regression) - counts.candidate.regression;
  const status =
    !complete || assignments.size
      ? 'insufficient'
      : gain >= rule.minimumAdditionalCorrect && lost <= rule.maximumRegressionLoss
        ? 'supported'
        : 'unsupported';
  return {
    status,
    counts,
    gain,
    regressionLoss: lost,
    forecasts: forecastScores(rows, expected.length * arms.length),
  } as const;
}

export type WorkspaceItem = {
  id: string;
  owner: string;
  scope: string;
  text: string;
  priority: number;
  revision: string;
};
export function workspace(owner: string, scope: string, items: readonly WorkspaceItem[], limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 32) throw new Error('Invalid workspace capacity');
  const eligible = items
    .filter((i) => i.owner === owner && i.scope === scope)
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  return {
    selected: eligible.slice(0, limit),
    omitted: eligible.slice(limit).map((i) => i.id),
    selection: 'priority-then-id/1',
  };
}
