import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Journal } from './journal.js';

export const beliefStatusSchema = z.enum(['proposed', 'testing', 'validated', 'refuted', 'retired']);
export type BeliefStatus = z.infer<typeof beliefStatusSchema>;
/** `legacy` marks rows migrated from lucent_beliefs_v1; new revisions use the other three. */
export const beliefOriginSchema = z.enum(['agent-inferred', 'observed', 'operator', 'legacy']);
export type BeliefOrigin = z.infer<typeof beliefOriginSchema>;
export const evidenceRefSchema = z
  .object({ run: z.string().min(1).max(128), task: z.string().min(1).max(128).optional(), seq: z.number().int().nonnegative() })
  .strict();
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export const testOutcomeSchema = z.enum(['pending', 'passed', 'failed', 'inconclusive']);
export const beliefTestSchema = z.object({ study: z.string().min(1).max(128), outcome: testOutcomeSchema }).strict();
export type BeliefTest = z.infer<typeof beliefTestSchema>;
export const beliefSchema = z
  .object({
    revision: z.string().min(1).max(128),
    lineage: z.string().min(1).max(128),
    owner: z.string().min(1),
    scope: z.string().min(1).max(64),
    model: z.string(),
    claim: z.string().min(1).max(900),
    assessment: z.string().max(100),
    applicability: z.string().max(600),
    confidence: z.number().min(0).max(1),
    status: beliefStatusSchema,
    origin: beliefOriginSchema,
    supporting: z.array(evidenceRefSchema),
    contradicting: z.array(evidenceRefSchema),
    tests: z.array(beliefTestSchema),
    parent: z.string().nullable(),
    run: z.string().min(1),
    created: z.number().int(),
  })
  .strict();
export type Belief = z.infer<typeof beliefSchema>;
export const defaultScopes = ['source-packets'] as const;
const familyName = /^[a-z][a-z0-9-]{0,63}$/;

/** Host-supplied allowlist of task families. Invalid names are dropped; an empty result falls back to the default. */
export function scopeAllowlist(value?: readonly string[] | string | null) {
  const names = (typeof value === 'string' ? value.split(',') : (value ?? []))
    .map((x) => x.trim())
    .filter((x) => familyName.test(x));
  return Object.freeze([...new Set(names.length ? names : defaultScopes)]);
}

/**
 * Beta-Bernoulli posterior mean under a uniform Beta(1,1) prior. Each evidence reference is one scored
 * predicted-vs-observed outcome: supporting when the observation matched what the belief predicts.
 */
export function confidenceOf(supporting: number, contradicting: number) {
  return (1 + supporting) / (2 + supporting + contradicting);
}

/** Status follows test history only. Reflection and evidence counts never validate a belief. */
export function statusOf(current: BeliefStatus, tests: readonly BeliefTest[]): BeliefStatus {
  if (current === 'retired') return 'retired';
  if (tests.some((t) => t.outcome === 'failed')) return 'refuted';
  if (tests.some((t) => t.outcome === 'passed')) return 'validated';
  if (tests.some((t) => t.outcome === 'pending')) return 'testing';
  return 'proposed';
}

export class StaleBeliefError extends Error {
  constructor() {
    super('Belief revision is not the current head of its lineage');
  }
}

/** Structured self-model over the append-only lucent_beliefs_v2 table. */
export class Beliefs {
  readonly scopes: readonly string[];
  constructor(
    readonly journal: Journal,
    scopes?: readonly string[] | string | null,
  ) {
    this.scopes = scopeAllowlist(scopes);
  }
  list(owner: string, scope: string, model: string, status?: BeliefStatus) {
    return this.journal.beliefs(owner, scope, model, status);
  }
  get(revision: string) {
    return this.journal.belief(revision);
  }
  lineage(lineage: string) {
    return this.journal.beliefLineage(lineage);
  }
  propose(input: {
    owner: string;
    scope: string;
    model: string;
    claim: string;
    assessment?: string;
    applicability?: string;
    origin: Exclude<BeliefOrigin, 'legacy'>;
    run: string;
    revision?: string;
  }) {
    if (!this.scopes.includes(input.scope)) throw Error('Scope is not an allowed task family');
    const revision = input.revision ?? randomUUID();
    return this.journal.appendBelief({
      revision,
      lineage: revision,
      owner: input.owner,
      scope: input.scope,
      model: input.model,
      claim: input.claim,
      assessment: input.assessment ?? 'untested explanation',
      applicability: input.applicability ?? '',
      confidence: confidenceOf(0, 0),
      status: 'proposed',
      origin: input.origin,
      supporting: [],
      contradicting: [],
      tests: [],
      parent: null,
      run: input.run,
      created: Date.now(),
    });
  }
  /** Append the next revision of `parent`'s lineage. Throws StaleBeliefError when `parent` is not the head. */
  #next(
    parent: string,
    run: string,
    change: (prior: Belief) => Partial<Pick<Belief, 'assessment' | 'supporting' | 'contradicting' | 'tests' | 'status'>>,
    revision: string = randomUUID(),
  ) {
    return this.journal.db.transaction(() => {
      const prior = this.journal.belief(parent);
      if (!prior) throw Error('Unknown belief revision');
      if (this.journal.beliefHead(prior.lineage)?.revision !== prior.revision) throw new StaleBeliefError();
      const delta = change(prior);
      const supporting = delta.supporting ?? prior.supporting,
        contradicting = delta.contradicting ?? prior.contradicting,
        tests = delta.tests ?? prior.tests;
      return this.journal.appendBelief({
        ...prior,
        revision,
        assessment: delta.assessment ?? prior.assessment,
        supporting,
        contradicting,
        tests,
        confidence: confidenceOf(supporting.length, contradicting.length),
        status: delta.status ?? statusOf(prior.status, tests),
        parent: prior.revision,
        run,
        created: Date.now(),
      });
    })();
  }
  /** Record one scored predicted-vs-observed outcome and recompute confidence. Status is unchanged. */
  evidence(
    parent: string,
    input: { matched: boolean; ref: EvidenceRef; assessment?: string },
    revision?: string,
  ) {
    const ref = evidenceRefSchema.parse(input.ref);
    return this.#next(
      parent,
      ref.run,
      (prior) =>
        ({
          ...(input.matched
            ? { supporting: [...prior.supporting, ref] }
            : { contradicting: [...prior.contradicting, ref] }),
          ...(input.assessment === undefined ? {} : { assessment: input.assessment.slice(0, 100) }),
        }),
      revision,
    );
  }
  /** Pre-register a test before its outcome exists. Only registered tests can later resolve. */
  registerTest(parent: string, study: string, run = study) {
    return this.#next(parent, run, (prior) => {
      if (prior.status === 'refuted' || prior.status === 'retired') throw Error('Belief is closed');
      if (prior.tests.some((t) => t.study === study)) throw Error('Test already registered');
      return { tests: [...prior.tests, { study, outcome: 'pending' }] };
    });
  }
  /** Resolve a pre-registered test. A failed test refutes; only a passing test validates. */
  resolveTest(parent: string, study: string, outcome: 'passed' | 'failed' | 'inconclusive', run = study) {
    return this.#next(parent, run, (prior) => {
      const index = prior.tests.findIndex((t) => t.study === study && t.outcome === 'pending');
      if (index < 0) throw Error('Test was not pre-registered or is already resolved');
      const tests = prior.tests.map((t, i) => (i === index ? { study, outcome } : t));
      return {
        tests,
        assessment:
          outcome === 'passed'
            ? 'pre-registered test passed'
            : outcome === 'failed'
              ? 'pre-registered test failed'
              : 'pre-registered test inconclusive',
      };
    });
  }
  /** Record an unscored observation: a new revision with a new assessment and unchanged evidence. */
  annotate(parent: string, run: string, assessment: string, revision?: string) {
    return this.#next(parent, run, () => ({ assessment }), revision);
  }
  retire(parent: string, run: string, assessment = 'retired by operator') {
    return this.#next(parent, run, () => ({ status: 'retired', assessment }));
  }
}
