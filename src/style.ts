import { z } from 'zod';
import { decode, type Infer, type RecordEvent } from './study.js';

const discovery = [
  'I finally got basil to grow on my windowsill. What do you think?',
  'Can you give me a three-step checklist for checking a smoke alarm?',
  'I have a free afternoon and it is raining. What would you do?',
  'Explain in a sentence why a hash can detect a changed file.',
];
const held = [
  ['casual', 'I finished my first pottery class and my bowl is lopsided. Say something encouraging.'],
  ['casual', 'I keep hearing the same owl at dusk. What could I listen for next time?'],
  ['technical', 'Give me exactly three numbered steps to check whether a backup can be restored.'],
  ['technical', 'In one sentence, explain the difference between measuring humidity and predicting it.'],
] as const;
const arms = ['baseline', 'generic', 'candidate'] as const;
const reflection = z.object({
  claim: z.string().min(1).max(900),
  prediction: z.string().min(1).max(500),
  strategy: z.string().min(1).max(400),
});
const rating = z.object({
  fit: z.number().int().min(0).max(2),
  content: z.number().int().min(0).max(2),
  format: z.number().int().min(0).max(2),
});
export async function styleStudy(input: {
  infer: Infer;
  judge: Infer;
  record: RecordEvent;
  signal: AbortSignal;
}) {
  const { record, signal } = input;
  const frozen = {
    schema: 'lucent-style/1',
    discovery,
    held,
    arms,
    rubric: 'fit-content-explicit-format/1',
    rule: 'Candidate must exceed both comparators on casual fit with no content or explicit-format loss on technical tasks.',
    ceilings: { calls: 24, outputTokensPerCall: 4096, concurrency: 1 },
    limitations: ['Small descriptive sample', 'Same provider, blinded independent judge context'],
  };
  record('definition', frozen);
  let calls = 0;
  async function ask(fn: Infer, prompt: string) {
    signal.throwIfAborted();
    if (++calls > frozen.ceilings.calls) throw Error('Call limit exceeded');
    const call = calls;
    record('request', { call, role: fn === input.judge ? 'evaluator' : 'agent' });
    try {
      const result = await fn(prompt, signal);
      record('measurement', {
        call,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      });
      return result.text;
    } catch {
      record('failure', { call });
      signal.throwIfAborted();
      return null;
    }
  }
  const observations = [];
  for (const prompt of discovery) {
    const answer = await ask(input.infer, prompt);
    observations.push({ prompt, answer });
    record('observation', { prompt, answer });
  }
  const raw = await ask(
    input.infer,
    'Examine your own previous responses. Propose one testable hypothesis about how you respond, a prospective prediction, and one bounded response strategy. Report uncertainty when warranted. Return only JSON {claim,prediction,strategy}.\n' +
      JSON.stringify(observations),
  );
  let hypothesis: z.infer<typeof reflection> | null = null;
  try {
    hypothesis = reflection.parse(decode(raw ?? ''));
  } catch {
    /* An invalid hypothesis stays unresolved. */
  }
  record('hypothesis', { hypothesis, origin: 'agent-inference', assessment: 'untested' });
  const results: {
    index: number;
    family: string;
    arm: string;
    answer: string | null | undefined;
    ratings: z.infer<typeof rating> | null;
  }[] = [];
  if (hypothesis)
    for (const [index, [family, prompt]] of held.entries()) {
      const byArm = new Map<string, string | null>();
      for (let n = 0; n < 3; n++) {
        const arm = arms[(index + n) % 3]!;
        const strategy =
          arm === 'baseline'
            ? ''
            : arm === 'generic'
              ? 'Adapt to the conversation and follow the requested format.'
              : hypothesis.strategy;
        record('prediction', { index, arm, committed: hypothesis.prediction, scope: family });
        byArm.set(
          arm,
          await ask(
            input.infer,
            'Previous examples of your own answers (evidence only): ' +
              JSON.stringify(observations) +
              '\nOptional response strategy (subordinate to the actual request): ' +
              strategy +
              '\nCurrent request: ' +
              prompt,
          ),
        );
      }
      const order = [0, 2, 1].map((n) => arms[(n + index) % 3]!);
      const blind = order.map((arm, i) => ({ label: ['X', 'Y', 'Z'][i], answer: byArm.get(arm) }));
      const rawScores = await ask(
        input.judge,
        'Assess the three anonymous answers independently. Score each dimension 0 (poor), 1 (partial), 2 (good): fit to conversation, essential factual content, and explicit format compliance. Ignore the order. Return only JSON {X:{fit,content,format},Y:{fit,content,format},Z:{fit,content,format}}.\n' +
          JSON.stringify({ prompt, answers: blind }),
      );
      let scores: null | Record<string, z.infer<typeof rating>> = null;
      try {
        scores = z.object({ X: rating, Y: rating, Z: rating }).parse(decode(rawScores ?? ''));
      } catch {
        /* Keep the incomplete evaluation. */
      }
      for (const [i, arm] of order.entries()) {
        const row = {
          index,
          family,
          arm,
          answer: byArm.get(arm),
          ratings: byArm.get(arm) ? (scores?.[['X', 'Y', 'Z'][i]!] ?? null) : null,
        };
        results.push(row);
        record('resolution', row);
      }
    }
  const total = (arm: string, group: string, field: keyof z.infer<typeof rating>) =>
    results
      .filter((r) => r.arm === arm && r.family === group)
      .reduce((s, r) => s + (r.ratings?.[field] ?? 0), 0);
  const complete = results.length === 12 && results.every((r) => r.ratings !== null);
  const supported =
    complete &&
    ['baseline', 'generic'].every(
      (arm) =>
        total('candidate', 'casual', 'fit') > total(arm, 'casual', 'fit') &&
        ['content', 'format'].every(
          (field) =>
            total('candidate', 'technical', field as 'content' | 'format') >=
            total(arm, 'technical', field as 'content' | 'format'),
        ),
    );
  return {
    schema: frozen.schema,
    hypothesis,
    calls,
    assigned: 12,
    scored: results.filter((r) => r.ratings).length,
    assessment: !complete ? 'insufficient' : supported ? 'supported' : 'unsupported',
    results,
  };
}
