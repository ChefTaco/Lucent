import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Beliefs } from './beliefs.js';
import type { ResolvedSettings } from './config.js';
import { hypothesisSchema, strategies, type Mode } from './engine.js';
import type { SideInfer } from './fidelity.js';
import type { Journal } from './journal.js';
import { discrepancyKinds, discrepancyKindSchema } from './monitor.js';
import { submitStrategy, type ScreenInfer } from './screen.js';

/** Families with a pre-registered study design. Hypotheses in other families stay proposed. */
export const studyFamilies: Readonly<Record<string, string>> = Object.freeze({ 'source-packets': 'evidence-selection/2' });
export const reflectionRun = 'reflection';

const reply = z.union([
  z.object({ insufficient: z.literal(true) }).passthrough(),
  hypothesisSchema.extend({ signal: discrepancyKindSchema }),
]);
const reflectionCursor = z.object({ through: z.number().int().nonnegative() }).passthrough();

/**
 * The neutral reflection prompt. It names the record format and the reply schema only; it never suggests a
 * behaviour, a family-specific failure or a strategy, so any hypothesis is the agent's own (no seeded trap).
 */
export const reflectionSystem = [
  'You are reflecting on records of your own past work. Each record is a discrepancy a monitor found between your prediction of success and the observed outcome of ordinary tasks in one task family.',
  'The records may be noise. If they support one specific, falsifiable hypothesis about your own behaviour in this family, state it. Otherwise reply {"insufficient":true}.',
  'Return only JSON {"claim","predicted_failure","signal","strategy","authored_strategy"} where signal is one of ' +
    JSON.stringify(discrepancyKinds) +
    ', strategy is one of ' +
    JSON.stringify(Object.keys(strategies)) +
    ', and authored_strategy is optional: one or two sentences (at most 400 characters) of advice in your own words that you predict would avoid the failure.',
].join('\n');

export type ReflectionDeps = {
  journal: Journal;
  beliefs: Beliefs;
  settings: ResolvedSettings;
  mode: Mode;
  infer: SideInfer | undefined;
  screen: ScreenInfer | undefined;
  /** Prompt excerpt of an evidence task, or null when unavailable. */
  taskExcerpt: (task: string) => string | null;
  /** Start a queued study as an ordinary task; returns its task id, or null when it could not start. */
  launch?: ((request: { id: string; owner: string }) => string | null) | undefined;
  signal: AbortSignal;
  now?: number;
};

/**
 * One scheduled reflection: read discrepancies newer than the last reflection, propose at most
 * `max_hypotheses` beliefs (status proposed, origin agent-inferred), screen any authored strategy, and queue a
 * pre-registered study where a study design exists. Observe mode proposes hypotheses only. Budgets bound calls.
 */
export async function reflect(deps: ReflectionDeps) {
  const { journal, beliefs, settings, mode } = deps;
  const id = randomUUID();
  const summary: Record<string, unknown> & { reflection: string; proposed: unknown[]; skipped: unknown[] } = {
    reflection: id,
    mode,
    proposed: [],
    skipped: [],
  };
  if (mode === 'off' || !settings.valid || !settings.reflection) return { ...summary, status: 'off' };
  const last = journal.lastEvent(reflectionRun, 'reflection');
  const through = last ? (reflectionCursor.safeParse(last.data).data?.through ?? 0) : 0;
  const fresh = journal.discrepancies({ after: through }, 200).reverse();
  if (!fresh.length) {
    journal.append(reflectionRun, 'reflection', { ...summary, status: 'no-new-discrepancies', through });
    return { ...summary, status: 'no-new-discrepancies' };
  }
  const nextThrough = Math.max(through, ...fresh.map((d) => d.cursor));
  const groups = new Map<string, typeof fresh>();
  for (const d of fresh) {
    if (!beliefs.scopes.includes(d.family)) continue;
    const key = JSON.stringify([d.owner, d.family, d.model]);
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, settings.reflection.max_hypotheses);
  for (const [key, rows] of ordered) {
    const [owner, family, model] = JSON.parse(key) as [string, string, string];
    if (!deps.infer) {
      summary.skipped.push({ family, reason: 'no-inference' });
      continue;
    }
    if (!journal.reserve('reflection_calls', settings.budgets.reflection_calls_per_day, 1, deps.now)) {
      summary.skipped.push({ family, reason: 'budget-exhausted' });
      break;
    }
    const records = rows.slice(-12).map((d) => ({
      rule: d.kind,
      detail: d.detail,
      tasks: (d.evidence as { task?: string }[])
        .slice(-4)
        .map((e) => (e.task ? { excerpt: deps.taskExcerpt(e.task), outcome: journal.outcome(e.task), prediction: journal.prediction(e.task)?.probability ?? null } : null))
        .filter(Boolean),
    }));
    let parsed: z.infer<typeof reply>;
    try {
      const answer = await deps.infer(
        { system: reflectionSystem, user: JSON.stringify({ family, records }), maxTokens: 500 },
        AbortSignal.any([deps.signal, AbortSignal.timeout(120_000)]),
      );
      const text = answer.text;
      const start = text.indexOf('{'),
        end = text.lastIndexOf('}');
      parsed = reply.parse(JSON.parse(text.slice(start, end + 1)));
    } catch {
      summary.skipped.push({ family, reason: 'invalid-reply' });
      continue;
    }
    if ('insufficient' in parsed) {
      summary.skipped.push({ family, reason: 'insufficient-evidence' });
      continue;
    }
    const hypothesis = hypothesisSchema.parse({
      claim: parsed.claim,
      predicted_failure: parsed.predicted_failure,
      strategy: parsed.strategy,
      ...(parsed.authored_strategy ? { authored_strategy: parsed.authored_strategy } : {}),
    });
    const belief = beliefs.propose({
      owner,
      scope: family,
      model,
      claim: hypothesis.claim,
      applicability: ('family=' + family + '; signal=' + parsed.signal + '; ' + hypothesis.predicted_failure).slice(0, 600),
      origin: 'agent-inferred',
      run: id,
    });
    const entry: Record<string, unknown> = {
      family,
      belief: belief.revision,
      lineage: belief.lineage,
      signal: parsed.signal,
      basis: rows.map((d) => d.id),
    };
    summary.proposed.push(entry);
    if (mode === 'observe') {
      entry.study = 'observe-mode';
      continue;
    }
    let strategy: string | null = null;
    if (hypothesis.authored_strategy) {
      const submitted = await submitStrategy(
        journal,
        {
          text: hypothesis.authored_strategy,
          scope: family,
          applicability: hypothesis.predicted_failure.slice(0, 600),
          hypothesis: belief.lineage,
          origin: 'agent-inferred',
          owner,
          model,
          scopes: beliefs.scopes,
        },
        deps.screen,
        AbortSignal.any([deps.signal, AbortSignal.timeout(60_000)]),
      );
      entry.strategy = submitted.strategy.revision;
      entry.screen = { verdict: submitted.screen.verdict, eligibility: submitted.eligibility.reason, review: submitted.review?.id ?? null };
      if (!submitted.eligibility.eligible) {
        entry.study = 'deferred: strategy awaiting operator review';
        continue;
      }
      strategy = submitted.strategy.revision;
    }
    if (!studyFamilies[family]) {
      entry.study = 'no study design for this family';
      continue;
    }
    const request = randomUUID();
    // Pre-register the test before any trial exists, under the request id the study will resolve.
    const registered = beliefs.registerTest(belief.revision, request, id);
    journal.queueStudy({ id: request, owner, model, family, belief: registered.lineage, strategy, hypothesis });
    entry.study = { request, suite: studyFamilies[family], status: 'queued' };
    if (settings.reflection.launch_studies && deps.launch) {
      if (!journal.reserve('study_launches', settings.budgets.study_launches_per_day, 1, deps.now))
        (entry.study as Record<string, unknown>).launch = 'budget-exhausted';
      else (entry.study as Record<string, unknown>).launch = deps.launch({ id: request, owner }) ?? 'not-started';
    }
  }
  journal.append(reflectionRun, 'reflection', { ...summary, status: 'completed', through: nextThrough, discrepancies: fresh.length });
  return { ...summary, status: 'completed', discrepancies: fresh.length };
}
