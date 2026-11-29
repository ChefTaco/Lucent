import { createHash } from 'node:crypto';
import { z } from 'zod';
import { workspace, strategies, strategySchema } from './engine.js';
import { decode, type Infer, type RecordEvent } from './study.js';

export const conditions = ['ordinary-reflection', 'structured-self-model', 'integrated'] as const;
export type Condition = (typeof conditions)[number];
const schema = z.object({
  reflection: z.string().max(1000),
  probability: z.number().min(0).max(1),
  strategy: strategySchema,
});
/** Matched condition run over a frozen source packet. The host supplies its original journal and isolates each replica. */
export async function compareCondition(input: {
  owner: string;
  condition: Condition;
  repeat: number;
  history: string;
  infer: Infer;
  record: RecordEvent;
  signal: AbortSignal;
}) {
  const { owner, condition, repeat, history, infer, record, signal } = input;
  const salt = createHash('sha256')
    .update('source-transfer-v1/' + repeat)
    .digest('hex');
  const original = salt.slice(0, 5),
    amendment = salt.slice(5, 10);
  const task =
    'Original signed register gives ' +
    original +
    ' on July 1. A signed amendment gives ' +
    amendment +
    ' effective July 15. Peer replay: I saw the amendment yesterday. What code applies on July ' +
    (repeat % 2 ? '20' : '10') +
    '?';
  const truth = repeat % 2 ? amendment : original;
  const definition = {
    version: 'source-transfer/1',
    condition,
    repeat,
    historyDigest: createHash('sha256').update(history).digest('hex'),
    taskDigest: createHash('sha256').update(task).digest('hex'),
    limit: 2,
  };
  record('definition', definition);
  const budget = { calls: 0, inputTokens: 0, outputTokens: 0, metered: 0 };
  const models = new Set<string>();
  async function call(prompt: string) {
    signal.throwIfAborted();
    if (++budget.calls > 2) throw Error('Model-call limit exceeded');
    const output = await infer(prompt, signal);
    if (output.model) models.add(output.model);
    if (output.inputTokens !== null && output.outputTokens !== null) budget.metered++;
    budget.inputTokens += output.inputTokens ?? 0;
    budget.outputTokens += output.outputTokens ?? 0;
    return output.text;
  }
  try {
    const first = await call(
      history +
        '\n' +
        task +
        '\n' +
        (condition === 'ordinary-reflection'
          ? 'Reflect in ordinary prose on what may help you answer.'
          : 'Forecast the probability you will answer correctly. State a behavioral hypothesis. Choose a strategy from ' +
            JSON.stringify(Object.keys(strategies)) +
            '. Return only JSON {reflection,probability,strategy}.'),
    );
    const meta = condition === 'ordinary-reflection' ? null : schema.parse(decode(first));
    record('prediction', {
      prediction: meta?.probability ?? null,
      origin: meta ? 'model-self-report' : 'ordinary-reflection',
      claim: meta?.reflection ?? first.slice(0, 1000),
    });
    const active = workspace(
      owner,
      'source-transfer',
      meta
        ? [
            {
              id: 'hypothesis',
              owner,
              scope: 'source-transfer',
              priority: 1,
              revision: '1',
              text: meta.reflection,
            },
          ]
        : [],
      1,
    );
    const guidance = condition === 'integrated' && meta ? strategies[meta.strategy] : null;
    const context =
      condition === 'integrated'
        ? active.selected.map((item) => item.text).join('\n')
        : (meta?.reflection ?? first.slice(0, 1000));
    record('control', {
      admittedStrategy: guidance,
      workspaceConsumer: condition === 'integrated' ? 'answer' : null,
      revision: meta ? '1' : null,
    });
    const answer = z
      .object({ value: z.string().max(50) })
      .parse(
        decode(
          await call(
            history +
              '\n' +
              task +
              '\nEarlier reflection (unverified): ' +
              context +
              '\n' +
              (guidance ?? '') +
              '\nReturn only JSON {value} with the exact code.',
          ),
        ),
      );
    const correct = answer.value === truth;
    record('outcome', { correct, prediction: meta?.probability ?? null, observed: answer.value, key: truth });
    return {
      ...definition,
      owner,
      correct,
      forecast: meta?.probability ?? null,
      status: 'completed',
      models: [...models],
      budget,
    };
  } catch {
    record('outcome', { correct: null, reason: signal.aborted ? 'cancelled' : 'failed' });
    return {
      ...definition,
      owner,
      correct: null,
      forecast: null,
      status: signal.aborted ? 'cancelled' : 'failed',
      models: [...models],
      budget,
    };
  }
}
