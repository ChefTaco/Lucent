import { z } from 'zod';
import type { EvidenceRef } from './beliefs.js';
import type { LucentSettings } from './config.js';

/**
 * Monitor rules over ordinary-task records. Each record is one resolved outcome of a direct task in one task
 * family, with the prospective self-prediction made for it (null when the task was not sampled, or when the
 * prediction arrived after the answer). Rules are pure: the plugin journals what they return.
 */
export const discrepancyKinds = ['high_confidence_error', 'repeated_failure', 'confidence_drift', 'mismatch_streak'] as const;
export const discrepancyKindSchema = z.enum(discrepancyKinds);
export type DiscrepancyKind = z.infer<typeof discrepancyKindSchema>;
export type MonitorRecord = {
  task: string;
  /** Sequence of the journaled outcome event. */
  seq: number;
  correct: boolean;
  /** Prospective probability of success, or null. */
  probability: number | null;
};
export type MonitorSettings = LucentSettings['monitor'];
export type NewDiscrepancy = {
  kind: DiscrepancyKind;
  rule: string;
  evidence: EvidenceRef[];
  detail: Record<string, unknown>;
};
const ref = (r: MonitorRecord): EvidenceRef => ({ run: r.task, task: r.task, seq: r.seq });
const predicted = (r: MonitorRecord): r is MonitorRecord & { probability: number } => r.probability !== null;
const mismatch = (r: MonitorRecord & { probability: number }) => r.probability >= 0.5 !== r.correct;

/**
 * Evaluate every rule after `history` gained its newest record (the last element). `lastEmitted` maps a kind to
 * the outcome sequence its latest discrepancy covered, so a rule fires again only after a full fresh window.
 */
export function evaluateMonitor(
  history: readonly MonitorRecord[],
  settings: MonitorSettings,
  lastEmitted: Partial<Record<DiscrepancyKind, number>> = {},
): NewDiscrepancy[] {
  const newest = history.at(-1);
  if (!newest) return [];
  const found: NewDiscrepancy[] = [];
  const fresh = (kind: DiscrepancyKind, rows: readonly MonitorRecord[]) =>
    lastEmitted[kind] === undefined || rows.every((r) => r.seq > lastEmitted[kind]!);
  if (newest.probability !== null && newest.probability >= settings.high_confidence && !newest.correct)
    found.push({
      kind: 'high_confidence_error',
      rule: 'monitor/high-confidence-error/1',
      evidence: [ref(newest)],
      detail: { probability: newest.probability, threshold: settings.high_confidence, through: newest.seq },
    });
  const window = history.slice(-settings.window);
  const failures = window.filter((r) => !r.correct);
  if (!newest.correct && failures.length >= settings.repeated_failures && fresh('repeated_failure', failures))
    found.push({
      kind: 'repeated_failure',
      rule: 'monitor/repeated-failure/1',
      evidence: failures.map(ref),
      detail: { failures: failures.length, window: window.length, minimum: settings.repeated_failures, through: newest.seq },
    });
  const scored = history.filter(predicted).slice(-settings.window);
  if (predicted(newest) && scored.length >= settings.drift_min_samples && fresh('confidence_drift', scored)) {
    const meanProbability = scored.reduce((s, r) => s + r.probability, 0) / scored.length;
    const accuracy = scored.filter((r) => r.correct).length / scored.length;
    const bias = meanProbability - accuracy;
    if (Math.abs(bias) >= settings.drift_threshold)
      found.push({
        kind: 'confidence_drift',
        rule: 'monitor/confidence-drift/1',
        evidence: scored.map(ref),
        detail: {
          meanProbability,
          accuracy,
          bias,
          direction: bias > 0 ? 'overconfident' : 'underconfident',
          samples: scored.length,
          threshold: settings.drift_threshold,
          through: newest.seq,
        },
      });
  }
  if (predicted(newest) && mismatch(newest)) {
    const streak: (MonitorRecord & { probability: number })[] = [];
    for (const r of [...history].reverse()) {
      if (!predicted(r)) continue;
      if (!mismatch(r)) break;
      streak.unshift(r);
    }
    if (streak.length >= settings.mismatch_streak && streak.length % settings.mismatch_streak === 0)
      found.push({
        kind: 'mismatch_streak',
        rule: 'monitor/mismatch-streak/1',
        evidence: streak.map(ref),
        detail: { length: streak.length, minimum: settings.mismatch_streak, through: newest.seq },
      });
  }
  return found;
}

/** Signals a belief names in its applicability (`signal=<kind>`). Beliefs without one are never fed automatically. */
export function beliefSignals(applicability: string): DiscrepancyKind[] {
  const kinds = new Set<DiscrepancyKind>();
  for (const match of applicability.matchAll(/\bsignal=([a-z_]+)/gu)) {
    const parsed = discrepancyKindSchema.safeParse(match[1]);
    if (parsed.success) kinds.add(parsed.data);
  }
  return [...kinds];
}

/**
 * Score one record against a belief that predicts a failure signal. Returns null when the record does not test
 * the belief's condition, otherwise whether the observation matched the prediction (supporting evidence).
 */
export function scoreAgainstSignal(kind: DiscrepancyKind, record: MonitorRecord, settings: MonitorSettings): boolean | null {
  if (kind === 'repeated_failure') return !record.correct;
  if (record.probability === null) return null;
  if (kind === 'high_confidence_error')
    return record.probability >= settings.high_confidence ? !record.correct : null;
  return record.probability >= 0.5 !== record.correct;
}
