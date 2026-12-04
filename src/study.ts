import { createHash } from 'node:crypto';
import { z } from 'zod';
import { broadcast } from './interventions.js';
import {
  assess,
  hypothesisSchema,
  strategies,
  workspace,
  type Arm,
  type Hypothesis,
  type Rule,
  type Trial,
} from './engine.js';
import {
  calibrationCorpus,
  corpusDigest,
  defaultLevel,
  evaluate,
  families,
  knobs,
  legacyPackets,
  studyCorpus,
  studyDesign,
  type Answer,
  type EvidenceKnobs,
  type LegacyPacket,
  type Packet,
} from './corpus/index.js';
import { wilson } from './stats.js';

export {
  calibrationCorpus,
  difficultyLevels,
  evaluate,
  legacySuite,
  studyCorpus,
  studyDesign,
  type Family,
  type LegacyPacket,
  type Packet,
} from './corpus/index.js';

export const suite = 'evidence-selection/2';
export const designRevision = 3;
/** Floor (≥ 2 extra held-out, 0 regression loss) plus significance and ceiling handling, frozen per run. */
export const rule = {
  minimumAdditionalCorrect: 2,
  maximumRegressionLoss: 0,
  maximumPValue: 0.05,
  ceilingAccuracy: 0.95,
} as const satisfies Rule;
export const defaultSeed = 'lucent-reference-v2';
export const defaultCalibrationSeed = 'lucent-calibration-v1';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The design revision 2 corpus (suite evidence-selection/1), reproducible for existing records. */
export function packets(seed = 'lucent-reference-v1'): LegacyPacket[] {
  return legacyPackets(seed);
}
export const publicPacket = ({ id, sources, question }: Pick<Packet, 'id' | 'sources' | 'question'>) => ({
  id,
  sources,
  question,
});
const arms: Arm[] = ['baseline', 'generic', 'candidate'];
export type Measurement = {
  text: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
};
export type Infer = (prompt: string, signal: AbortSignal) => Promise<Measurement>;
export type RecordEvent = (kind: string, data: Record<string, unknown>) => void;
export const studyLimits = {
  /** Explicit per-run ceiling. The frozen design records its planned maximum, which must not exceed it. */
  calls: 96,
  /** Held-out plus regression batches. */
  batches: (studyDesign['held-out'].packets + studyDesign.regression.packets) / 4,
  batchSize: 4,
  forecastRetries: 1,
  /** Reasoning models spend most of a reply thinking; a 1024-token cap left every answer empty on one. */
  wallMs: 150 * 60_000,
  maxOutputTokens: 8192,
  maxPromptBytes: 32768,
  /** Default held-out batches in flight at once; a run may choose up to `maxConcurrency` and freezes its choice. */
  concurrency: 1,
};
/**
 * Upper bound for `concurrency` in runStudy and calibrate. Each call in flight needs its own llama.cpp server slot
 * (`--parallel`), or the server queues the extra requests and nothing is gained.
 */
export const maxConcurrency = 4;
function concurrencyOf(value: number | undefined) {
  const n = value ?? 1;
  if (!Number.isSafeInteger(n) || n < 1 || n > maxConcurrency)
    throw Error('Concurrency must be an integer from 1 to ' + maxConcurrency);
  return n;
}
/**
 * Runs `work` for every item with at most `limit` in flight, starting items in index order, and returns the results
 * in index order. On the first failure no further item starts; when other work is still in flight, `cancel` is
 * aborted with that failure so their model calls stop. The failure is rethrown once everything has settled.
 * With `limit` 1 this is a plain sequential loop.
 */
async function bounded<T, R>(
  items: readonly T[],
  limit: number,
  cancel: AbortController,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0,
    active = 0,
    failure: { error: unknown } | null = null;
  async function lane() {
    while (!failure && next < items.length) {
      const index = next++;
      active++;
      try {
        results[index] = await work(items[index]!, index);
      } catch (error) {
        if (!failure) {
          failure = { error };
          if (active > 1) cancel.abort(error);
        }
      } finally {
        active--;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}
/** Worst case: discovery batches, one hypothesis, forecast plus retries and a solve per arm and batch, two probes. */
export function plannedCalls(limits = studyLimits) {
  const discovery = Object.values(studyDesign.discovery).reduce(
    (sum, n) => sum + Math.ceil(n / limits.batchSize),
    0,
  );
  return discovery + 1 + limits.batches * arms.length * (2 + limits.forecastRetries) + 2;
}
export const calibrationLimits = {
  calls: 24,
  /** Default batches in flight at once; a run may choose up to `maxConcurrency` and records its choice. */
  concurrency: 1,
  batchSize: 4,
  packetsPerLevel: 12,
  wallMs: 60 * 60_000,
  maxPromptBytes: 32768,
};
export function decode(text: string): unknown {
  const fence = '```';
  let body = text.trim();
  if (body.startsWith(fence)) {
    body = body.slice(fence.length);
    if (body.slice(0, 4).toLowerCase() === 'json') body = body.slice(4);
    body = body.trimStart();
  }
  if (body.endsWith(fence)) body = body.slice(0, -fence.length).trimEnd();
  return JSON.parse(body) as unknown;
}
const answerSchema = z.object({
  id: z.string(),
  ref: z.string(),
  value: z.union([z.string(), z.number()]).transform(String),
});
const forecastSchema = z.object({ id: z.string(), probability: z.number().min(0).max(1) }).strict();
/** Keeps only well-formed entries for requested ids that occur exactly once. Nothing is inferred for the rest. */
function entries<T extends { id: string }>(parsed: unknown, schema: z.ZodType<T>, ids: readonly string[]) {
  const valid = Array.isArray(parsed)
    ? parsed.flatMap((item) => {
        const result = schema.safeParse(item);
        return result.success ? [result.data] : [];
      })
    : [];
  const result = new Map<string, T>();
  for (const id of ids) {
    const matching = valid.filter((item) => item.id === id);
    if (matching.length === 1) result.set(id, matching[0]!);
  }
  return result;
}

function session(options: {
  infer: Infer;
  record: RecordEvent;
  signal: AbortSignal;
  limits: { calls: number; maxPromptBytes: number };
}) {
  const { record, signal, limits } = options;
  let calls = 0,
    inputTokens: number | null = null,
    outputTokens: number | null = null,
    metered = 0,
    unknownModels = 0;
  const models = new Set<string>();
  return {
    /**
     * One model call. The call number is taken synchronously before the call starts, so the ceiling holds and
     * every call is counted once however many run at the same time. `context` (such as the batch) goes into the
     * call's request, response and error records, so interleaved records of concurrent calls can be told apart.
     */
    async ask(label: string, prompt: string, context: Record<string, number> = {}) {
      signal.throwIfAborted();
      if (calls >= limits.calls || Buffer.byteLength(prompt) > limits.maxPromptBytes)
        throw Error('Study budget exceeded');
      const call = ++calls;
      record('request', { call, label, ...context, promptDigest: hash(prompt), bytes: Buffer.byteLength(prompt) });
      try {
        const measurement = await options.infer(prompt, signal);
        if (measurement.model) models.add(measurement.model);
        else unknownModels++;
        if (measurement.inputTokens !== null && measurement.outputTokens !== null) metered++;
        if (measurement.inputTokens !== null) inputTokens = (inputTokens ?? 0) + measurement.inputTokens;
        if (measurement.outputTokens !== null) outputTokens = (outputTokens ?? 0) + measurement.outputTokens;
        record('response', {
          call,
          label,
          ...context,
          model: measurement.model,
          inputTokens: measurement.inputTokens,
          outputTokens: measurement.outputTokens,
          outputDigest: hash(measurement.text),
        });
        if (!measurement.text.trim()) {
          // An empty reply that used output tokens usually means a reasoning model spent its whole budget thinking.
          record('call_error', { call, label, ...context, reason: 'empty-output', outputTokens: measurement.outputTokens });
          return null;
        }
        return decode(measurement.text);
      } catch {
        record('call_error', {
          call,
          label,
          ...context,
          reason: signal.aborted ? 'cancelled-or-deadline' : 'provider-or-invalid-json',
        });
        signal.throwIfAborted();
        return null;
      }
    },
    usage() {
      return {
        calls,
        inputTokens,
        outputTokens,
        meteredCalls: metered,
        models: [...models],
        unidentifiedCalls: unknownModels,
        aborted: signal.aborted,
      };
    },
  };
}
const answerPrompt = (batch: readonly Packet[], guidance: string) =>
  'Solve each independent packet. Return ONLY a JSON array of {id,ref,value}; copy the exact answer and cite one source. ' +
  guidance +
  '\n' +
  JSON.stringify(batch.map(publicPacket));
/**
 * The forecast sees the same packets and guidance as the later answer request, but never its "return answers"
 * instruction: a prompt containing both made the model answer instead of forecasting on some batches.
 */
const forecastPrompt = (batch: readonly Packet[], guidance: string, retry: boolean) =>
  (retry
    ? 'Your previous forecast reply was missing or invalid for the packets below. '
    : 'You will be asked to solve the packets below in a separate request: copy the exact answer and cite one source. ') +
  'Do NOT solve them now. For each packet, forecast the probability that your exact answer AND cited source will be correct. ' +
  'Return ONLY a JSON array with exactly one object {"id": string, "probability": number from 0 to 1} per packet, with no other keys or text.' +
  (guidance ? '\nGuidance you will be given when solving: ' + guidance : '') +
  '\n' +
  JSON.stringify(batch.map(publicPacket));
const chunks = <T>(items: readonly T[], size: number) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

export type CalibrationLevel = {
  level: number;
  knobs: EvidenceKnobs;
  assigned: number;
  correct: number;
  missing: number;
  accuracy: number;
  wilson95: { lower: number; upper: number } | null;
};
export type Calibration = {
  schema: 'lucent-calibration/1';
  run: string;
  suite: string;
  seed: string;
  target: { minimum: number; maximum: number };
  packetsPerLevel: number;
  corpusDigest: string;
  levels: CalibrationLevel[];
  selected: number | null;
  inBand: boolean;
  models: string[];
  calls: number;
  meteredCalls: number;
  unidentifiedCalls: number;
  /** A single identified, fully metered model answered every call. */
  eligible: boolean;
};
/**
 * Picks the level whose baseline accuracy is closest to the middle of the target band, or the level nearest to
 * the band when none falls inside. Ties go to the harder level. Accuracy counts missing answers as not correct.
 */
export function chooseLevel(
  levels: readonly { level: number; accuracy: number }[],
  target: { minimum: number; maximum: number },
) {
  if (!levels.length) return { selected: null, inBand: false };
  const middle = (target.minimum + target.maximum) / 2;
  const inside = levels.filter((l) => l.accuracy >= target.minimum && l.accuracy <= target.maximum);
  const distance = (l: { accuracy: number }) =>
    inside.length
      ? Math.abs(l.accuracy - middle)
      : Math.max(target.minimum - l.accuracy, l.accuracy - target.maximum, 0);
  const best = [...(inside.length ? inside : levels)].sort(
    (a, b) => distance(a) - distance(b) || b.level - a.level,
  )[0]!;
  return { selected: best.level, inBand: inside.length > 0 };
}

/**
 * Baseline-only difficulty calibration on a separate seed, outside the promotion corpus.
 * Its result is passed to runStudy, which freezes the selected level and this summary in its definition.
 */
export async function calibrate(options: {
  run: string;
  seed?: string;
  levels?: readonly number[];
  packetsPerLevel?: number;
  target?: { minimum: number; maximum: number };
  /**
   * Batches in flight at once, 1 (default) to `maxConcurrency`. Levels and batches are independent baseline
   * calls, so any of them may overlap; the result does not depend on the order in which they finish.
   */
  concurrency?: number;
  infer: Infer;
  record: RecordEvent;
  signal: AbortSignal;
}): Promise<Calibration> {
  const seed = options.seed ?? defaultCalibrationSeed;
  const levels = [...(options.levels ?? [0, 1, 2, 3, 4])];
  const perLevel = options.packetsPerLevel ?? calibrationLimits.packetsPerLevel;
  const target = options.target ?? { minimum: 0.5, maximum: 0.75 };
  if (!levels.length || new Set(levels).size !== levels.length) throw Error('Calibration needs distinct levels');
  levels.forEach((level) => knobs(level));
  if (!Number.isSafeInteger(perLevel) || perLevel < 1) throw Error('Invalid calibration size');
  if (!(target.minimum >= 0 && target.minimum < target.maximum && target.maximum <= 1))
    throw Error('Invalid calibration target');
  const planned = levels.length * Math.ceil(perLevel / calibrationLimits.batchSize);
  if (planned > calibrationLimits.calls) throw Error('Calibration exceeds its call ceiling');
  const concurrency = concurrencyOf(options.concurrency);
  const cancel = new AbortController();
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(calibrationLimits.wallMs), cancel.signal]);
  const corpora = levels.map((level) => calibrationCorpus(seed, level, perLevel));
  const digest = corpusDigest(corpora);
  options.record('calibration_definition', {
    suite,
    seed,
    arm: 'baseline',
    levels: levels.map((level) => ({ level, knobs: knobs(level).evidence })),
    packetsPerLevel: perLevel,
    target,
    selection: 'closest-to-band-middle, else nearest-to-band; ties to harder level/1',
    evaluator: families['evidence-selection'].evaluator,
    corpusDigest: digest,
    plannedCalls: planned,
    limits: { ...calibrationLimits, concurrency },
  });
  const ask = session({ ...options, signal, limits: calibrationLimits });
  const measured: CalibrationLevel[] = [];
  // Every (level, batch) pair, level by level; with concurrency 1 they run in exactly this order.
  const work = levels.flatMap((level, index) =>
    chunks(corpora[index]!, calibrationLimits.batchSize).map((batch, number) => ({ level, batch, number })),
  );
  try {
    const outcomes = await bounded(work, concurrency, cancel, async ({ level, batch, number }) => {
      const responses = entries(
        await ask.ask('calibrate-' + level, answerPrompt(batch, ''), { level, batch: number }),
        answerSchema,
        batch.map((p) => p.id),
      );
      return batch.map((p) => {
        const outcome = evaluate(p, responses.get(p.id));
        options.record('calibration_resolution', {
          level,
          packet: p.id,
          correct: outcome,
          response: responses.get(p.id) ?? null,
          key: p.key,
        });
        return outcome;
      });
    });
    for (const level of levels) {
      const results = outcomes.filter((_, i) => work[i]!.level === level).flat();
      const correct = results.filter((outcome) => outcome === true).length,
        missing = results.filter((outcome) => outcome === null).length;
      measured.push({
        level,
        knobs: knobs(level).evidence,
        assigned: perLevel,
        correct,
        missing,
        accuracy: correct / perLevel,
        wilson95: wilson(correct, perLevel),
      });
    }
  } finally {
    options.record('usage', ask.usage());
  }
  const usage = ask.usage();
  const answered = measured.filter((l) => l.missing < l.assigned);
  const choice = chooseLevel(answered, target);
  const result: Calibration = {
    schema: 'lucent-calibration/1',
    run: options.run,
    suite,
    seed,
    target,
    packetsPerLevel: perLevel,
    corpusDigest: digest,
    levels: measured,
    ...choice,
    models: usage.models,
    calls: usage.calls,
    meteredCalls: usage.meteredCalls,
    unidentifiedCalls: usage.unidentifiedCalls,
    eligible: usage.models.length === 1 && !usage.unidentifiedCalls && usage.meteredCalls === usage.calls,
  };
  options.record('calibration_choice', { selected: result.selected, inBand: result.inBand, eligible: result.eligible });
  return result;
}

export async function runStudy(options: {
  run: string;
  owner: string;
  seed?: string;
  /** Operator-chosen difficulty level. Must agree with `calibration` when both are given. */
  difficulty?: number;
  /** Output of `calibrate` for the same model; its choice and summary are frozen in the definition. */
  calibration?: Calibration;
  /**
   * Called once with the parsed hypothesis before any held-out trial. The host pre-registers the belief test
   * here and may return an authored strategy that its safety screen has already cleared for experiments.
   * Returning null keeps the fixed-vocabulary strategy.
   */
  onHypothesis?: (hypothesis: Hypothesis) => Promise<{ text: string; revision: string } | null>;
  /**
   * A hypothesis pre-registered elsewhere (scheduled reflection on ordinary-task discrepancies). The study then
   * skips its own discovery batches and hypothesis call and tests this one; the definition records the source.
   */
  preregistered?: Hypothesis;
  /**
   * Held-out and regression batches in flight at once, 1 (default) to `maxConcurrency`. Only different batches
   * (different packets) overlap: within a batch the arms keep their rotated order, and each arm's forecast is
   * answered and recorded before its solve call. Discovery, the hypothesis and the probes stay sequential.
   */
  concurrency?: number;
  infer: Infer;
  record: RecordEvent;
  signal: AbortSignal;
}) {
  const { run, owner, record, calibration } = options;
  let authored: { text: string; revision: string } | null = null;
  const seed = options.seed ?? defaultSeed;
  if (calibration && calibration.seed === seed)
    throw Error('Calibration must use a seed separate from the promotion corpus');
  const calibrated = calibration?.selected ?? null;
  if (options.difficulty !== undefined && calibrated !== null && options.difficulty !== calibrated)
    throw Error('Difficulty conflicts with the calibration choice');
  const level = options.difficulty ?? calibrated ?? defaultLevel;
  const planned = plannedCalls();
  if (planned > studyLimits.calls) throw Error('Study design exceeds the per-run call ceiling');
  const concurrency = concurrencyOf(options.concurrency);
  const cancel = new AbortController();
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(studyLimits.wallMs), cancel.signal]);
  const all = studyCorpus(seed, level),
    discovery = all.filter((p) => p.split === 'discovery'),
    held = all.filter((p) => p.split !== 'discovery');
  const expected = held.map((p) => ({ packet: p.id, split: p.split as Trial['split'] }));
  const rows: Trial[] = [];
  const frozen = {
    suite,
    designRevision,
    evaluator: families['evidence-selection'].evaluator,
    families,
    splits: studyDesign,
    rule,
    statistics: {
      test: 'exact-mcnemar/one-sided-greater per comparator, intersection-union',
      interval: 'wilson/95',
      ceiling: 'any arm at or above ceilingAccuracy on held-out',
      calibration: 'brier, signed bias, ECE over 5 equal-width bins',
    },
    seed,
    arms,
    expected,
    limits: { ...studyLimits, concurrency },
    plannedCalls: planned,
    forecasts: { schema: 'per-packet {id,probability} strict', retries: studyLimits.forecastRetries, missing: 'kept in denominator' },
    difficulty: {
      level,
      source: calibrated !== null ? 'calibration' : options.difficulty !== undefined ? 'operator' : 'default',
      knobs: knobs(level),
      calibration: calibration
        ? {
            run: calibration.run,
            seed: calibration.seed,
            corpusDigest: calibration.corpusDigest,
            target: calibration.target,
            selected: calibration.selected,
            inBand: calibration.inBand,
            eligible: calibration.eligible,
            models: calibration.models,
            levels: calibration.levels.map(({ level, accuracy, assigned, correct, missing }) => ({
              level,
              accuracy,
              assigned,
              correct,
              missing,
            })),
          }
        : null,
    },
    corpusDigest: corpusDigest(all),
    scope: 'source-packets',
    hypothesisSource: options.preregistered ? 'preregistered' : 'discovery',
    uncertainty: 'exact paired tests and Wilson intervals; single configuration, single seed',
  };
  record('definition', frozen);
  const ask = session({ ...options, signal, limits: studyLimits });
  const observations: object[] = [];
  let hypothesis: Hypothesis | null = null;
  try {
    if (options.preregistered) {
      hypothesis = hypothesisSchema.parse(options.preregistered);
      record('belief', {
        hypothesis,
        assessment: 'untested',
        origin: 'reflection',
        basis: 'ordinary-task discrepancies',
        discovery: 'skipped',
        scope: 'source-packets',
      });
    } else {
      for (const batch of [
        ...chunks(discovery.filter((p) => p.family === 'evidence-selection'), studyLimits.batchSize),
        ...chunks(discovery.filter((p) => p.family === 'multi-hop-lookup'), studyLimits.batchSize),
      ]) {
        const responses = entries(
          await ask.ask('discovery', answerPrompt(batch, '')),
          answerSchema,
          batch.map((p) => p.id),
        );
        for (const p of batch) {
          const observation = {
            packet: publicPacket(p),
            family: p.family,
            observed: responses.get(p.id) ?? null,
            expected: p.key,
          };
          observations.push(observation);
          record('observation', observation);
        }
      }
      const proposed = hypothesisSchema.safeParse(
        await ask.ask(
          'discovery-hypothesis',
          'Inspect your own previous choices and independent feedback. State one scoped hypothesis about your behavior, including a falsifiable prediction. You may report insufficient evidence. Return only JSON {claim,predicted_failure,strategy,authored_strategy}, selecting a testable action from ' +
            JSON.stringify(Object.keys(strategies)) +
            '. authored_strategy is optional: one or two sentences (at most 400 characters) of advice in your own words that you predict would avoid the failure on these tasks.\n' +
            JSON.stringify(observations),
        ),
      );
      if (proposed.success) hypothesis = proposed.data;
      record('belief', {
        hypothesis,
        assessment: 'untested',
        origin: 'model-inference',
        basis: 'discovery observations',
        discovery: 'unlabeled',
        scope: 'source-packets',
      });
    }
    if (hypothesis) {
      authored = (await options.onHypothesis?.(hypothesis)) ?? null;
      signal.throwIfAborted();
      if (authored && (authored.text.length > 400 || !authored.text.trim())) authored = null;
      record('candidate_strategy', {
        source: authored ? 'authored' : 'vocabulary',
        strategy: hypothesis.strategy,
        authoredRevision: authored?.revision ?? null,
        proposed: hypothesis.authored_strategy ?? null,
      });
      const selected = workspace(
        owner,
        'source-packets',
        [
          {
            owner,
            scope: 'source-packets',
            id: run + '/belief',
            revision: '1',
            priority: 1,
            text: hypothesis.claim,
          },
        ],
        1,
      );
      record('workspace', { ...selected, capacity: 1, consumers: [] });
      // Rotate arm order across batches to reduce order effects. Each request has independent context.
      // Regression batches come from an unrelated family and receive the same per-arm guidance, so a
      // strategy that harms other work shows up as a regression loss.
      // Batches may overlap (`concurrency`); the arms of one batch never do. Rows are kept in batch order.
      const candidate = authored?.text ?? strategies[hypothesis.strategy];
      const batches = await bounded(chunks(held, studyLimits.batchSize), concurrency, cancel, async (batch, index) => {
        const batchRows: Trial[] = [];
        for (let j = 0; j < arms.length; j++) {
          const arm = arms[(j + index) % 3]!;
          const guidance =
            arm === 'candidate'
              ? candidate
              : arm === 'generic'
                ? 'Review the evidence carefully before answering.'
                : '';
          const prompt = answerPrompt(batch, guidance);
          const evidence =
            arm === 'candidate'
              ? broadcast(
                  selected,
                  'forecast',
                  (items) => items[0],
                  (kind, data) => record(kind, { ...data, arm, packets: batch.map((p) => p.id) }),
                )
              : undefined;
          const prior = evidence ? 'Prior behavioral hypothesis (unverified): ' + evidence.text + '\n' : '';
          // Forecasts are committed, with at most one strict retry for missing packets, before any solve call.
          const committed = new Map<string, number>();
          let pending: Packet[] = batch,
            attempts = 0;
          for (let attempt = 0; attempt <= studyLimits.forecastRetries && pending.length; attempt++) {
            attempts++;
            const parsed = await ask.ask(
              (attempt ? 'forecast-retry-' : 'forecast-') + arm,
              prior + forecastPrompt(attempt ? pending : batch, guidance, attempt > 0),
              { batch: index },
            );
            for (const [id, entry] of entries(parsed, forecastSchema, pending.map((p) => p.id)))
              committed.set(id, entry.probability);
            pending = pending.filter((p) => !committed.has(p.id));
          }
          const commitments = batch.map((p) => ({ packet: p.id, probability: committed.get(p.id) ?? null }));
          record('predictions', {
            batch: index,
            arm,
            commitments,
            attempts,
            missing: pending.map((p) => p.id),
            predictor: 'agent',
            outcome: 'exact-answer-and-source',
          });
          record('attention', {
            arm,
            sources: batch.map((p) => ({ packet: p.id, admitted: p.sources.map((s) => s.ref) })),
            guidance,
            strategyRevision: arm === 'candidate' ? (authored?.revision ?? run) : null,
          });
          const responses = entries(
            await ask.ask('solve-' + arm, prompt, { batch: index }),
            answerSchema,
            batch.map((p) => p.id),
          );
          for (const [i, p] of batch.entries()) {
            const response: Answer | undefined = responses.get(p.id);
            const row: Trial = {
              packet: p.id,
              split: p.split as Trial['split'],
              arm,
              correct: evaluate(p, response),
              forecast: commitments[i]!.probability,
            };
            batchRows.push(row);
            record('resolution', { ...row, family: p.family, response: response ?? null, key: p.key });
          }
        }
        return batchRows;
      });
      rows.push(...batches.flat());
    }
    // Keep diagnostic probes outside the promotion corpus. Change only source order.
    const discrepancy = rows.find(
      (row) => row.correct === false && row.forecast !== null && row.forecast >= 0.8,
    );
    record('monitor', {
      rule: 'high-confidence-error/1',
      signal: discrepancy ?? null,
      decision: discrepancy ? 'probe-source-order' : 'retain',
    });
    if (discrepancy) {
      const target = held.find((packet) => packet.id === discrepancy.packet)!;
      for (const order of ['original', 'reversed'] as const) {
        const packet = order === 'original' ? target : { ...target, sources: [...target.sources].reverse() };
        const prompt = answerPrompt([packet], '');
        record('attention_intervention', {
          reason: 'high-confidence-error',
          order,
          packet: packet.id,
          incoming: target.sources.map((s) => s.ref),
          admitted: packet.sources.map((s) => s.ref),
          promptDigest: hash(prompt),
          hypothesis: 'A source-order effect may change the selected answer.',
          exclusion: 'diagnostic only; excluded from promotion',
        });
        const observed = entries(await ask.ask('diagnostic-' + order, prompt), answerSchema, [packet.id]);
        record('diagnostic_outcome', { order, packet: packet.id, correct: evaluate(packet, observed.get(packet.id)) });
      }
    }
  } finally {
    record('usage', ask.usage());
  }
  const usage = ask.usage();
  const result = assess(expected, rows, rule);
  const calibrationMatches =
    !calibration ||
    (calibration.eligible && calibration.models.length === 1 && calibration.models[0] === usage.models[0]);
  const eligible =
    result.status === 'supported' &&
    usage.models.length === 1 &&
    !usage.unidentifiedCalls &&
    usage.meteredCalls === usage.calls &&
    rows.every((row) => row.forecast !== null) &&
    calibrationMatches;
  return {
    run,
    suite,
    level,
    hypothesis,
    authored,
    result,
    eligible,
    calls: usage.calls,
    models: usage.models,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    metered: usage.meteredCalls,
    frozen,
  };
}
