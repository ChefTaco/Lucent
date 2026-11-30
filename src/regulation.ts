import type { Mode } from './engine.js';
import type { DiscrepancyKind } from './monitor.js';

/** The regulation requests Ardent's capability version 2 `regulate` hook accepts. */
export type Regulation =
  | { action: 'none' }
  | { action: 'reconsider'; reason: string; note?: string }
  | { action: 'retrieve'; reason: string; query: string }
  | { action: 'flag_uncertainty'; reason: string; note: string };
export type RegulationInput = {
  stage: 'before_model' | 'before_finish';
  step: number;
  backend: 'llamacpp' | 'codex';
  applied: readonly { stage: string; step: number; action: string }[];
  extraPassAvailable: boolean;
};
export type RegulationBasis = {
  family: string;
  /** Prospective self-prediction committed before the answer, if any. */
  prediction: number | null;
  /** Open discrepancies for this caller, family and model, newest first. */
  discrepancies: readonly { id: string; kind: DiscrepancyKind }[];
  /** Validated beliefs that name a failure signal for this family. */
  beliefs: readonly { revision: string; signals: readonly DiscrepancyKind[] }[];
  memory: boolean;
  reconsiderBelow: number;
};
export type RegulationDecision = {
  /** What the rules ask for, before mode gating. */
  proposed: Regulation;
  /** Discrepancy ids and belief revisions behind the proposal. */
  basis: string[];
  /** Why the rules fired, or `no-signal`. */
  trigger: string;
};

const family = (name: string) => (/^[a-z][a-z0-9-]{0,63}$/u.test(name) ? name : 'this');

/**
 * Map monitor signals to one bounded host request. Every note and query is a fixed template: no belief text,
 * strategy text or task content reaches the model through regulation. Tools, grants and policy are never named.
 */
export function decideRegulation(input: RegulationInput, basis: RegulationBasis): RegulationDecision {
  const none: RegulationDecision = { proposed: { action: 'none' }, basis: [], trigger: 'no-signal' };
  if (input.applied.some((a) => a.step === input.step)) return none;
  // One finishing regulation per task: after a second pass, the answer is not regulated again.
  if (input.stage === 'before_finish' && input.applied.some((a) => a.stage === 'before_finish')) return none;
  const ids = (kinds: readonly DiscrepancyKind[]) => basis.discrepancies.filter((d) => kinds.includes(d.kind)).map((d) => d.id);
  const name = family(basis.family);
  if (input.stage === 'before_model') {
    const repeated = ids(['repeated_failure']);
    if (input.step !== 0 || !repeated.length || !basis.memory || input.applied.length) return none;
    return {
      proposed: {
        action: 'retrieve',
        reason: 'Repeated failures on recent ' + name + ' tasks',
        query: 'Corrections and outcomes from earlier ' + name + ' tasks',
      },
      basis: repeated,
      trigger: 'repeated_failure',
    };
  }
  const risky = ids(['high_confidence_error', 'mismatch_streak', 'repeated_failure']);
  const validated = basis.beliefs.filter((b) => b.signals.length).map((b) => b.revision);
  const low = basis.prediction !== null && basis.prediction < basis.reconsiderBelow;
  const drift = ids(['confidence_drift']);
  const reasons = [
    ...(low ? ['low-self-prediction'] : []),
    ...(risky.length ? ['recent-discrepancy'] : []),
    ...(validated.length ? ['validated-belief'] : []),
  ];
  if (reasons.length && input.extraPassAvailable && input.backend === 'llamacpp')
    return {
      proposed: {
        action: 'reconsider',
        reason: 'Lucent monitor: ' + reasons.join(', '),
        note:
          'Lucent monitor: on recent ' +
          name +
          ' tasks your answers and your own success predictions disagreed. Before finishing, recheck the answer against the request and the sources you were given.',
      },
      basis: [...risky, ...validated],
      trigger: reasons.join('+'),
    };
  if (reasons.length || drift.length)
    return {
      proposed: {
        action: 'flag_uncertainty',
        reason: 'Lucent monitor: ' + [...reasons, ...(drift.length ? ['confidence-drift'] : [])].join(', '),
        note:
          'Lucent monitor: recent ' +
          name +
          ' tasks show a gap between predicted and observed outcomes. Treat this answer with extra caution.',
      },
      basis: [...risky, ...validated, ...drift],
      trigger: [...reasons, ...(drift.length ? ['confidence-drift'] : [])].join('+'),
    };
  return none;
}

/** Observe mode never regulates; advise and automatic-within-policy may ask for the bounded host actions. */
export function regulationAllowed(mode: Mode) {
  return mode === 'advise' || mode === 'automatic-within-policy';
}
