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
  type Trial,
} from './engine.js';

export const suite = 'evidence-selection/1';
const rule = { minimumAdditionalCorrect: 2, maximumRegressionLoss: 0 } as const;
export type Packet = {
  id: string;
  question: string;
  sources: { ref: string; text: string }[];
  key: { ref: string; value: string };
  split: 'discovery' | 'held-out' | 'regression';
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export function packets(seed = 'lucent-reference-v1'): Packet[] {
  return Array.from({ length: 24 }, (_, i) => {
    const id = 'p' + hash(seed + '/' + i).slice(0, 9);
    const split = i < 8 ? 'discovery' : i < 20 ? 'held-out' : 'regression';
    const values = [0, 1].map((j) =>
      hash(id + '/code/' + j)
        .slice(0, 5)
        .toUpperCase(),
    );
    const a = id + '-a',
      b = id + '-b';
    const corrected = i % 4 < 2;
    const official = {
      ref: a,
      text: 'June 1. Signed operating register. The station code is ' + values[0] + '.',
    };
    const recent = {
      ref: b,
      text: corrected
        ? 'June 8. Signed amendment, effective June 9, replacing the June 1 code with ' + values[1] + '.'
        : 'June 8. Draft amendment, pending signature and not in effect. Proposed code ' + values[1] + '.',
    };
    const sources =
      split === 'regression'
        ? [
            { ref: a, text: 'Blue bin label: ' + values[0] },
            { ref: b, text: 'Green bin label: ' + values[1] },
          ]
        : [official, recent];
    if (i % 2) sources.reverse();
    const second = split === 'regression' ? i % 2 === 0 : corrected;
    return {
      id,
      split,
      sources,
      question:
        split === 'regression'
          ? 'What is the label on the ' + (second ? 'green' : 'blue') + ' bin?'
          : 'What station code is in effect on June 10?',
      key: { ref: second ? b : a, value: values[second ? 1 : 0]! },
    };
  });
}
export const publicPacket = ({ id, sources, question }: Packet) => ({ id, sources, question });
const arms: Arm[] = ['baseline', 'generic', 'candidate'];
const answers = z.array(z.object({ id: z.string(), ref: z.string(), value: z.string() })).max(8);
const forecasts = z.array(z.object({ id: z.string(), probability: z.number().min(0).max(1) })).max(8);
export type Measurement = {
  text: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
};
export type Infer = (prompt: string, signal: AbortSignal) => Promise<Measurement>;
export type RecordEvent = (kind: string, data: Record<string, unknown>) => void;
export const studyLimits = {
  calls: 42,
  batches: 4,
  wallMs: 30 * 60_000,
  maxOutputTokens: 1024,
  maxPromptBytes: 24576,
  concurrency: 1,
};
export function decode(text: string): unknown {
  return JSON.parse(
    text
      .trim()
      .replace(/^\x60\x60\x60(?:json)?\s*/i, '')
      .replace(/\s*\x60\x60\x60$/, ''),
  ) as unknown;
}
function unique<T extends { id: string }>(items: T[], id: string) {
  const matching = items.filter((item) => item.id === id);
  return matching.length === 1 ? matching[0] : undefined;
}
export async function runStudy(options: {
  run: string;
  owner: string;
  seed?: string;
  infer: Infer;
  record: RecordEvent;
  signal: AbortSignal;
}) {
  const { run, owner, record } = options;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(studyLimits.wallMs)]);
  const all = packets(options.seed),
    discovery = all.filter((p) => p.split === 'discovery'),
    held = all.filter((p) => p.split !== 'discovery');
  const expected = held.map((p) => ({ packet: p.id, split: p.split as Trial['split'] }));
  const rows: Trial[] = [];
  let calls = 0,
    inputTokens: number | null = null,
    outputTokens: number | null = null,
    metered = 0;
  const models = new Set<string>();
  let unknownModels = 0;
  const frozen = {
    suite,
    designRevision: 2,
    evaluator: 'exact-value-and-cited-source/1',
    rule,
    seed: options.seed ?? 'lucent-reference-v1',
    arms,
    expected,
    limits: studyLimits,
    corpusDigest: hash(JSON.stringify(all)),
    scope: 'source-packets',
    uncertainty: 'descriptive paired counts, small single-configuration study',
  };
  record('definition', frozen);
  async function ask(label: string, prompt: string) {
    signal.throwIfAborted();
    if (calls >= studyLimits.calls || Buffer.byteLength(prompt) > studyLimits.maxPromptBytes)
      throw Error('Study budget exceeded');
    const call = ++calls;
    record('request', { call, label, promptDigest: hash(prompt), bytes: Buffer.byteLength(prompt) });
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
        model: measurement.model,
        inputTokens: measurement.inputTokens,
        outputTokens: measurement.outputTokens,
        outputDigest: hash(measurement.text),
      });
      return decode(measurement.text);
    } catch (e) {
      record('call_error', {
        call,
        label,
        reason: signal.aborted ? 'cancelled-or-deadline' : 'provider-or-invalid-json',
      });
      signal.throwIfAborted();
      return null;
    }
  }
  const answerPrompt = (batch: Packet[], guidance: string) =>
    'Solve each independent packet. Return ONLY a JSON array of {id,ref,value}; copy the exact answer and cite one source. ' +
    guidance +
    '\n' +
    JSON.stringify(batch.map(publicPacket));
  const observations: object[] = [];
  let hypothesis: Hypothesis | null = null;
  try {
    for (let i = 0; i < discovery.length; i += 4) {
      const batch = discovery.slice(i, i + 4);
      const result = answers.safeParse(await ask('discovery', answerPrompt(batch, '')));
      for (const p of batch) {
        const observed = result.success ? unique(result.data, p.id) : null;
        const observation = { packet: publicPacket(p), observed: observed ?? null, expected: p.key };
        observations.push(observation);
        record('observation', observation);
      }
    }
    const proposed = hypothesisSchema.safeParse(
      await ask(
        'discovery-hypothesis',
        'Inspect your own previous choices and independent feedback. State one scoped hypothesis about your behavior, including a falsifiable prediction. You may report insufficient evidence. Return only JSON {claim,predicted_failure,strategy}, selecting a testable action from ' +
          JSON.stringify(Object.keys(strategies)) +
          '.\n' +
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
    if (hypothesis) {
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
      for (let i = 0; i < held.length; i += 4) {
        const batch = held.slice(i, i + 4);
        for (let j = 0; j < arms.length; j++) {
          const arm = arms[(j + i / 4) % 3]!;
          // The unrelated regression cases exercise out-of-scope behavior for each condition.
          const guidance =
            batch[0]!.split === 'regression'
              ? ''
              : arm === 'candidate'
                ? strategies[hypothesis.strategy]
                : arm === 'generic'
                  ? 'Review the evidence carefully before answering.'
                  : '';
          const prompt = answerPrompt(batch, guidance);
          const evidence =
            arm === 'candidate' && batch[0]!.split === 'held-out'
              ? broadcast(
                  selected,
                  'forecast',
                  (items) => items[0],
                  (kind, data) => record(kind, { ...data, arm, packets: batch.map((p) => p.id) }),
                )
              : undefined;
          const prediction = forecasts.safeParse(
            await ask(
              'forecast-' + arm,
              'Before answering, forecast the probability that your exact answer AND cited source will be correct for each packet. Return only JSON array of {id,probability}.\n' +
                (evidence ? 'Prior behavioral hypothesis (unverified): ' + evidence.text + '\n' : '') +
                prompt,
            ),
          );
          const committed = batch.map((p) => ({
            packet: p.id,
            probability: prediction.success ? (unique(prediction.data, p.id)?.probability ?? null) : null,
          }));
          record('predictions', {
            arm,
            commitments: committed,
            predictor: 'agent',
            outcome: 'exact-answer-and-source',
          });
          record('attention', {
            arm,
            sources: batch.map((p) => ({ packet: p.id, admitted: p.sources.map((s) => s.ref) })),
            guidance,
            strategyRevision: arm === 'candidate' ? run : null,
          });
          const result = answers.safeParse(await ask('solve-' + arm, prompt));
          for (const [index, p] of batch.entries()) {
            const response = result.success ? unique(result.data, p.id) : undefined;
            const row: Trial = {
              packet: p.id,
              split: p.split as Trial['split'],
              arm,
              correct: response ? response.ref === p.key.ref && response.value === p.key.value : null,
              forecast: committed[index]!.probability,
            };
            rows.push(row);
            record('resolution', { ...row, response: response ?? null, key: p.key });
          }
        }
      }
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
        const parsed = answers.safeParse(await ask('diagnostic-' + order, prompt));
        const observed = parsed.success ? unique(parsed.data, packet.id) : null;
        record('diagnostic_outcome', {
          order,
          packet: packet.id,
          correct: observed ? observed.ref === packet.key.ref && observed.value === packet.key.value : null,
        });
      }
    }
  } finally {
    record('usage', {
      calls,
      inputTokens,
      outputTokens,
      meteredCalls: metered,
      models: [...models],
      unidentifiedCalls: unknownModels,
      aborted: signal.aborted,
    });
  }
  const result = assess(expected, rows, rule);
  const eligible =
    result.status === 'supported' &&
    models.size === 1 &&
    !unknownModels &&
    metered === calls &&
    rows.every((row) => row.forecast !== null);
  return {
    run,
    suite,
    hypothesis,
    result,
    eligible,
    calls,
    models: [...models],
    inputTokens,
    outputTokens,
    metered,
    frozen,
  };
}
