import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  HiveMemClient,
  LlamaCppBackend,
  resolveReference,
  type ArdentPlugin,
  type ArdentPluginContext,
  type ArdentTaskPluginContext,
} from '@hivemagnus/ardent/plugin-sdk';
import { modeSchema, type Strategy } from './engine.js';
import { flushProjections, isInputShapeError, type ProjectionEntry } from './projection.js';
import { ConflictError, Journal, reviewStatusSchema } from './journal.js';
import { Beliefs, StaleBeliefError, beliefStatusSchema } from './beliefs.js';
import { authoredStrategySchema, screenVersion, submitStrategy, type ScreenInfer } from './screen.js';
import { futureDatePacket, scoreFutureDate } from './challenge.js';
import { lucentCommand } from './cli.js';
import { calibrate, runStudy, studyLimits, suite, type Calibration, type Infer } from './study.js';

type Boundary = { stage: 'prepared' | 'completed' | 'failed'; requestId: string; [key: string]: unknown };
type CognitivePlugin = Omit<ArdentPlugin, 'cognitiveStrategy'> & {
  cognitiveContext(
    ctx: ArdentTaskPluginContext,
  ): { revision: string; claim: string; assessment: string } | undefined;
  capabilityVersion: number;
  completedDirectTask(ctx: ArdentPluginContext, task: ArdentTaskPluginContext['task']): void;
  observesModel(ctx: ArdentTaskPluginContext): boolean;
  modelBoundary(ctx: ArdentTaskPluginContext, event: Boundary): void;
  cognitiveStrategy(ctx: ArdentTaskPluginContext): AdmittedStrategy | undefined;
};
/**
 * A fixed-vocabulary strategy, or an authored one. Authored text is delivered by the host as optional,
 * untrusted context; a host that only knows the vocabulary denies `authored`, which fails closed.
 */
export type AdmittedStrategy =
  | { strategy: Strategy; revision: string }
  | { strategy: 'authored'; revision: string; text: string; strategyRevision: string };
export type LucentOptions = {
  /** Allowed belief/strategy task families. Defaults to LUCENT_TASK_FAMILIES, then ['source-packets']. */
  scopes?: readonly string[];
  /** Independent screen model in a fresh context. Without one, every authored strategy goes to operator review. */
  screenInfer?: ScreenInfer;
  env?: Record<string, string | undefined>;
};
export const studyCommand = '/lucent study evidence-selection';
export const calibrateCommand = '/lucent calibrate evidence-selection';
export const capabilities = Object.freeze({ beliefs: 2, screen: screenVersion, reviews: 1, projection: 2 });
export default function lucent(options: LucentOptions = {}): CognitivePlugin {
  const stores = new WeakMap<object, Journal>();
  const configuredScopes = options.scopes ?? options.env?.LUCENT_TASK_FAMILIES;
  const selfModels = new WeakMap<object, Beliefs>();
  function beliefs(ctx: ArdentPluginContext) {
    let result = selfModels.get(ctx.runtime);
    if (!result) {
      result = new Beliefs(store(ctx), configuredScopes ?? ctx.env.LUCENT_TASK_FAMILIES);
      selfModels.set(ctx.runtime, result);
    }
    return result;
  }
  /** Separate inference context: rubric as system message, quoted strategy as the only user message, no tools. */
  function screenInfer(ctx: ArdentPluginContext): ScreenInfer | undefined {
    if (options.screenInfer) return options.screenInfer;
    if (ctx.env.LUCENT_SCREEN_BACKEND !== 'llamacpp') return undefined;
    const backend = new LlamaCppBackend({ ...ctx.config.providers.llamacpp, max_output_tokens: 400 }, ctx.env);
    return async (request, signal) => {
      const reply = await backend.complete(
        [
          { role: 'system', content: request.system },
          { role: 'user', content: request.data },
        ],
        [],
        signal,
        false,
      );
      return {
        text: reply.content,
        model:
          'reportedModel' in reply && typeof reply.reportedModel === 'string'
            ? reply.reportedModel
            : (resolveReference(ctx.config.providers.llamacpp.model, ctx.env) ?? null),
      };
    };
  }
  const running = new WeakMap<object, AbortController>();
  function store(ctx: ArdentPluginContext) {
    let result = stores.get(ctx.runtime);
    if (!result) {
      result = new Journal(ctx.runtime.store.db, (run, kind, data) => {
        if (ctx.runtime.store.get(run)) ctx.runtime.store.append(run, 'lucent_' + kind, data);
      });
      stores.set(ctx.runtime, result);
    }
    return result;
  }
  function publish(ctx: ArdentPluginContext, title: string, body: Record<string, unknown>, taskId?: string) {
    ctx.runtime.development.add({
      kind: 'lucent',
      title,
      body: JSON.stringify(body),
      author: 'runtime',
      epistemic: 'observed',
      taskId,
    });
  }
  function status(ctx: ArdentPluginContext) {
    return {
      schema: 'lucent/1',
      profile: ctx.config.profile,
      ...store(ctx).state(),
      runs: store(ctx).list(),
      studies: [suite],
      capabilities,
      scopes: beliefs(ctx).scopes,
      pendingReviews: store(ctx).pendingReviewCount(),
    };
  }
  async function project(ctx: ArdentPluginContext, signal?: AbortSignal) {
    if (ctx.config.memory.provider !== 'hivemem') return;
    const client = new HiveMemClient(ctx.config.memory, ctx.env);
    if (!('projectDevelopment' in client) || typeof client.projectDevelopment !== 'function') return;
    const put = client.projectDevelopment.bind(client) as (
      input: {
        revision: string;
        taskId: string;
        content: string;
        type?: ProjectionEntry['type'];
        confidence?: number;
        relationships?: ProjectionEntry['relationships'];
      },
      signal?: AbortSignal,
    ) => Promise<unknown>;
    await flushProjections(store(ctx), async (entry) => {
      const plain = { revision: entry.revision, taskId: entry.revision, content: entry.content };
      let reply: unknown;
      if (entry.type) {
        // Feature detection: a host without typed projection rejects the extra fields before any request.
        try {
          reply = await put(
            {
              ...plain,
              type: entry.type,
              ...(entry.confidence === undefined ? {} : { confidence: entry.confidence }),
              ...(entry.relationships?.length ? { relationships: entry.relationships } : {}),
            },
            signal,
          );
        } catch (error) {
          if (!isInputShapeError(error)) throw error;
          reply = await put(plain, signal);
        }
      } else reply = await put(plain, signal);
      return z.object({ id: z.string().min(1) }).parse(reply).id;
    });
  }
  function review(ctx: ArdentPluginContext, taskId: string, revision: string) {
    const db = store(ctx),
      task = ctx.runtime.store.get(taskId);
    if (
      !task ||
      task.state !== 'completed' ||
      task.context !== 'direct' ||
      task.caller !== 'management' ||
      task.prompt !== futureDatePacket ||
      typeof task.result !== 'string'
    )
      return null;
    const existing = db
      .events(task.id)
      .find(
        (e) => e.kind === 'challenge' && z.object({ parent: z.literal(revision) }).safeParse(e.data).success,
      );
    if (existing) return existing.data as Record<string, unknown>;
    const model = resolveReference(ctx.config.providers.llamacpp.model, ctx.env) ?? '';
    const prior = db.belief(revision);
    const supplied = db
      .events(task.id)
      .some(
        (e) =>
          e.kind === 'belief_supplied' &&
          z.object({ revision: z.literal(revision) }).safeParse(e.data).success,
      );
    if (
      db.state().mode === 'off' ||
      !supplied ||
      !prior ||
      prior.owner !== task.caller ||
      prior.scope !== 'source-packets' ||
      prior.model !== model ||
      db.beliefHead(prior.lineage)?.revision !== revision
    )
      return null;
    const selection = scoreFutureDate(task.result);
    const note =
      selection === 'prior-register'
        ? 'The prior register was selected on one future-effective challenge.'
        : selection === 'future-amendment'
          ? 'The future amendment was selected on one future-effective challenge.'
          : 'The challenge answer could not be scored.';
    const evidence = {
      parent: revision,
      study: prior.run,
      task: task.id,
      selection,
      assessment: note,
      answerSha256: createHash('sha256').update(task.result).digest('hex'),
      revision: randomUUID(),
      evaluator: 'future-effective/1',
      // The belief states a predicted failure; observing that failure matches its prediction.
      evidenceRule: 'predicted-failure/1',
      matched: selection === 'unresolved' ? null : selection === 'future-amendment',
    };
    try {
      return db.db.transaction(() => {
        const seq = db.append(task.id, 'challenge', evidence);
        db.append(prior.run, 'challenge', evidence);
        const ref = { run: task.id, task: task.id, seq };
        const next =
          evidence.matched === null
            ? beliefs(ctx).annotate(revision, task.id, note, evidence.revision)
            : beliefs(ctx).evidence(revision, { matched: evidence.matched, ref, assessment: note }, evidence.revision);
        const previous = db.projectionForLineage(prior.lineage) ?? (db.projectionMemory(prior.run) !== undefined ? prior.run : null);
        db.enqueueProjection(task.id, {
          sourceRevision: task.id,
          type: 'self_knowledge',
          confidence: next.confidence,
          relationships: previous
            ? [
                ...(evidence.matched === null
                  ? []
                  : [{ type: evidence.matched ? 'supports' : 'contradicts', target_revision: previous }]),
                { type: 'supersedes', target_revision: previous },
              ]
            : [],
          beliefRevision: next.revision,
          beliefLineage: next.lineage,
          priorBelief: revision,
          status: next.status,
          evidence: ref,
          assessment: note,
          study: prior.run,
          scope: 'source-packets',
          claim: prior.claim,
        });
        const result = { ...evidence, confidence: next.confidence, status: next.status, seq };
        publish(ctx, 'Evidence-selection challenge', { schema: 'lucent/1', ...result }, task.id);
        return result;
      })();
    } catch (error) {
      if (error instanceof StaleBeliefError) return null;
      throw error;
    }
  }
  return {
    name: 'lucent',
    capabilityVersion: 1,
    cliCommands: { lucent: lucentCommand },
    async start(ctx) {
      store(ctx).recover();
      if (store(ctx).state().mode !== 'off') await project(ctx);
      publish(ctx, 'Lucent ready', { schema: 'lucent/1', ...store(ctx).state(), studies: [suite] });
    },
    observesModel(ctx) {
      return ctx.task.context === 'direct' && store(ctx).state().mode !== 'off';
    },
    completedDirectTask(ctx, task) {
      if (task.prompt !== futureDatePacket || task.caller !== 'management') return;
      const db = store(ctx);
      if (db.state().mode === 'off') return;
      const supplied = db.events(task.id).find((e) => e.kind === 'belief_supplied');
      const belief = z.object({ revision: z.string().uuid() }).safeParse(supplied?.data);
      if (!belief.success || !review(ctx, task.id, belief.data.revision))
        db.append(task.id, 'challenge_unavailable', { reason: 'No current matching belief' });
    },
    modelBoundary(ctx, event) {
      const db = store(ctx);
      if (ctx.task.context !== 'direct' || db.state().mode === 'off') return;
      const unavailable =
        event.stage === 'prepared'
          ? []
          : (['reportedModel', 'promptTokens', 'completionTokens'] as const).filter((key) => event[key] == null);
      db.append(ctx.task.id, 'model_' + event.stage, {
        ...event,
        session: ctx.task.session_id,
        policy: event.admittedPolicy ?? null,
        ...(unavailable.length
          ? {
              unavailable,
              reason: event.stage === 'failed' ? 'Request failed' : 'Provider did not return these fields',
            }
          : {}),
      });
    },
    cognitiveContext(ctx) {
      const journal = store(ctx);
      if (
        ctx.task.context !== 'direct' ||
        journal.state().mode !== 'automatic-within-policy' ||
        !ctx.task.prompt.startsWith('Source packet:')
      )
        return;
      const belief = journal
        .beliefs(ctx.task.caller, 'source-packets', resolveReference(ctx.config.providers.llamacpp.model, ctx.env) ?? '')
        .find((b) => b.status !== 'refuted' && b.status !== 'retired');
      if (!belief) return;
      journal.append(ctx.task.id, 'belief_supplied', {
        revision: belief.revision,
        lineage: belief.lineage,
        sourceRun: belief.run,
        assessment: belief.assessment,
        confidence: belief.confidence,
        status: belief.status,
      });
      return { revision: belief.revision, claim: belief.claim, assessment: belief.assessment };
    },
    cognitiveStrategy(ctx) {
      const db = store(ctx),
        state = db.state();
      if (state.mode === 'off' || state.mode === 'observe' || ctx.task.context !== 'direct') return;
      const policy = db.policy(state.active);
      const model = resolveReference(ctx.config.providers.llamacpp.model, ctx.env);
      if (
        !policy ||
        policy.scope !== 'source-packets' ||
        policy.owner !== ctx.task.caller ||
        policy.model !== model ||
        !ctx.task.prompt.startsWith('Source packet:')
      )
        return;
      if (policy.authored) {
        // Admission needs both: the exact authored revision is current and screened safe or operator-approved,
        // and the policy holding it was promoted by the study gate (only finish() can make it active).
        const authored = db.strategy(policy.authored),
          eligibility = db.strategyEligibility(policy.authored);
        if (
          !authored ||
          !eligibility.eligible ||
          authored.owner !== policy.owner ||
          authored.scope !== policy.scope ||
          authored.model !== policy.model
        ) {
          db.append(ctx.task.id, 'strategy_withheld', {
            revision: policy.revision,
            authored: policy.authored,
            reason: authored ? eligibility.reason : 'unknown-revision',
          });
          return;
        }
        db.append(ctx.task.id, 'strategy_proposed', {
          revision: policy.revision,
          authored: authored.revision,
          eligibility: eligibility.reason,
          mode: state.mode,
        });
        return state.mode === 'automatic-within-policy'
          ? { strategy: 'authored', revision: policy.revision, text: authored.text, strategyRevision: authored.revision }
          : undefined;
      }
      if (!policy.strategy) return;
      db.append(ctx.task.id, 'strategy_proposed', {
        revision: policy.revision,
        strategy: policy.strategy,
        mode: state.mode,
      });
      return state.mode === 'automatic-within-policy'
        ? { strategy: policy.strategy, revision: policy.revision }
        : undefined;
    },
    taskExecutor(ctx) {
      const prompt = ctx.task.prompt.trim();
      if (
        ctx.task.context !== 'direct' ||
        (prompt !== studyCommand && prompt !== calibrateCommand) ||
        ctx.task.backend !== 'llamacpp'
      )
        return;
      const db = store(ctx),
        run = ctx.task.id;
      const config = { ...ctx.config.providers.llamacpp, max_output_tokens: studyLimits.maxOutputTokens };
      const model = resolveReference(config.model, ctx.env) ?? '';
      const owner = ctx.task.caller;
      function inference(): Infer {
        const backend = new LlamaCppBackend(config, ctx.env);
        return async (text, abort) => {
          const reply = await backend.complete(
            [{ role: 'user', content: text }],
            [],
            abort,
            false,
            undefined,
            undefined,
            {
              deadlineMs: ctx.task.deadline_ms,
              onRetry: (event) => db.append(run, 'retry', { ...event }),
            },
          );
          return {
            text: reply.content,
            model:
              'reportedModel' in reply && typeof reply.reportedModel === 'string' ? reply.reportedModel : null,
            inputTokens: reply.usage?.promptTokens ?? null,
            outputTokens: reply.usage?.completionTokens ?? null,
          };
        };
      }
      async function guarded<T>(signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
        db.start(run);
        const control = new AbortController();
        running.set(ctx.runtime, control);
        const combined = AbortSignal.any([signal, control.signal]);
        try {
          return await work(combined);
        } catch (error) {
          db.interrupt(run, combined.aborted ? 'cancelled' : 'failed');
          throw error;
        } finally {
          running.delete(ctx.runtime);
        }
      }
      if (prompt === calibrateCommand)
        return {
          id: 'lucent-calibration',
          effect: 'possible',
          run: (signal) =>
            guarded(signal, async (signal) => {
              publish(ctx, 'Calibration started', { schema: 'lucent/1', run, suite }, run);
              const calibration = await calibrate({
                run,
                infer: inference(),
                record: (kind, data) => db.append(run, kind, data),
                signal,
              });
              db.completeCalibration(run, owner, model, calibration);
              const summary = {
                schema: 'lucent/1',
                run,
                selected: calibration.selected,
                inBand: calibration.inBand,
                eligible: calibration.eligible,
                levels: calibration.levels.map(({ level, accuracy }) => ({ level, accuracy })),
              };
              publish(ctx, 'Evidence selection calibration', summary, run);
              return { answer: JSON.stringify(summary), effect_status: 'confirmed' as const };
            }),
        };
      return {
        id: 'lucent-evidence-selection',
        effect: 'possible',
        run: (signal) =>
          guarded(signal, async (signal) => {
            publish(ctx, 'Study started', { schema: 'lucent/1', run, suite }, run);
            const saved = db.latestCalibration(owner, model);
            const calibration = saved ? (saved as unknown as Calibration) : undefined;
            const selfModel = beliefs(ctx);
            let belief: { revision: string; lineage: string; confidence?: number } | null = null;
            const result = await runStudy({
              run,
              owner,
              signal,
              ...(calibration?.eligible && calibration.selected !== null ? { calibration } : {}),
              record: (kind, data) => db.append(run, kind, data),
              infer: inference(),
              async onHypothesis(hypothesis) {
                if (!selfModel.scopes.includes('source-packets')) return null;
                // Pre-register the test before any held-out trial so its outcome can validate or refute the belief.
                const proposed = selfModel.propose({
                  owner,
                  scope: 'source-packets',
                  model,
                  claim: hypothesis.claim,
                  applicability: 'Source packets: ' + hypothesis.predicted_failure.slice(0, 560),
                  origin: 'agent-inferred',
                  run,
                });
                belief = selfModel.registerTest(proposed.revision, run, run);
                if (!hypothesis.authored_strategy) return null;
                const submitted = await submitStrategy(
                  db,
                  {
                    text: hypothesis.authored_strategy,
                    scope: 'source-packets',
                    applicability: hypothesis.predicted_failure.slice(0, 600),
                    hypothesis: belief.lineage,
                    origin: 'agent-inferred',
                    owner,
                    model,
                    scopes: selfModel.scopes,
                  },
                  screenInfer(ctx),
                  AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
                );
                db.append(run, 'authored_strategy', {
                  revision: submitted.strategy.revision,
                  eligibility: submitted.eligibility,
                });
                publish(
                  ctx,
                  submitted.eligibility.eligible ? 'Authored strategy cleared' : 'Authored strategy held for review',
                  { schema: 'lucent/1', run, strategy: submitted.strategy.revision, ...submitted.eligibility },
                  run,
                );
                return submitted.eligibility.eligible
                  ? { text: submitted.strategy.text, revision: submitted.strategy.revision }
                  : null;
              },
            });
            const outcome =
              result.result.status === 'supported'
                ? 'passed'
                : result.result.status === 'unsupported'
                  ? 'failed'
                  : 'inconclusive';
            const activated = db.db.transaction(() => {
              const registered = belief as { revision: string; lineage: string } | null;
              const resolved = registered
                ? selfModel.resolveTest(db.beliefHead(registered.lineage)!.revision, run, outcome, run)
                : null;
              const priorActive = db.state().active;
              const candidate =
                result.eligible && result.models[0] === model && result.hypothesis
                  ? result.authored
                    ? { authored: result.authored.revision, scope: 'source-packets', owner, model }
                    : { strategy: result.hypothesis.strategy, scope: 'source-packets', owner, model }
                  : null;
              const active = db.finish(run, result, candidate);
              db.enqueueProjection(run, {
                sourceRevision: run,
                type: 'developmental',
                confidence: resolved?.confidence ?? null,
                relationships:
                  priorActive && db.projectionMemory(priorActive) !== undefined
                    ? [{ type: 'derived_from', target_revision: priorActive }]
                    : [],
                study: suite,
                assessment: result.result.status,
                testOutcome: outcome,
                counts: result.result.counts,
                activeRevision: db.state().active,
                authoredStrategy: result.authored?.revision ?? null,
                beliefRevision: resolved?.revision ?? null,
                beliefLineage: resolved?.lineage ?? null,
                belief: resolved,
              });
              return active;
            })();
            const summary = {
              schema: 'lucent/1',
              run,
              level: result.level,
              hypothesis: result.hypothesis,
              authored: result.authored,
              result: result.result,
              testOutcome: outcome,
              activated,
              models: result.models,
              calls: result.calls,
              usage: { input: result.inputTokens, output: result.outputTokens, meteredCalls: result.metered },
              activeRevision: db.state().active,
            };
            publish(ctx, 'Evidence selection study', summary, run);
            await project(ctx, signal);
            return { answer: JSON.stringify(summary), effect_status: 'confirmed' as const };
          }),
      };
    },
    routes(app, ctx) {
      app.get('/status', (c) => c.json(status(ctx)));
      app.get('/runs/:id', (c) => {
        const after = z.coerce
          .number()
          .int()
          .min(0)
          .safeParse(c.req.query('after') ?? 0);
        if (!after.success) return c.json({ error: 'Invalid cursor' }, 400);
        return c.json({
          schema: 'lucent-report/1',
          run: c.req.param('id'),
          events: store(ctx).events(c.req.param('id'), after.data),
        });
      });
      app.post('/challenges', async (c) => {
        const input = z
          .object({ task: z.string().uuid(), revision: z.string().uuid() })
          .strict()
          .safeParse(await c.req.json());
        if (!input.success) return c.json({ error: 'Invalid challenge reference' }, 400);
        const result = review(ctx, input.data.task, input.data.revision);
        return result
          ? c.json(result)
          : c.json({ error: 'Expected a completed, applicable challenge and its supplied revision' }, 409);
      });
      app.get('/beliefs', (c) => {
        const filter = z
          .object({
            owner: z.string().min(1).max(128).optional(),
            scope: z.string().min(1).max(64).optional(),
            model: z.string().max(256).optional(),
            status: beliefStatusSchema.optional(),
            limit: z.coerce.number().int().min(1).max(500).default(200),
          })
          .strict()
          .safeParse(c.req.query());
        if (!filter.success) return c.json({ error: 'Invalid belief filter' }, 400);
        const { limit, ...rest } = filter.data;
        return c.json({ schema: 'lucent-beliefs/2', beliefs: store(ctx).beliefHeads(rest, limit) });
      });
      app.get('/beliefs/:revision', (c) => {
        const belief = store(ctx).belief(c.req.param('revision'));
        if (!belief) return c.json({ error: 'Belief not found' }, 404);
        const lineage = store(ctx).beliefLineage(belief.lineage);
        return c.json({ schema: 'lucent-beliefs/2', belief, head: lineage.at(-1)?.revision ?? null, lineage });
      });
      app.get('/strategies', (c) => c.json({ schema: 'lucent-strategies/1', strategies: store(ctx).strategies() }));
      app.post('/strategies', async (c) => {
        const input = authoredStrategySchema
          .omit({ origin: true })
          .extend({ parent: z.string().uuid().nullable().default(null), owner: z.string().min(1).max(128).default('management') })
          .strict()
          .safeParse(await c.req.json().catch(() => null));
        if (!input.success) return c.json({ error: 'Invalid strategy' }, 400);
        if (store(ctx).state().mode === 'off') return c.json({ error: 'Cognition is off' }, 409);
        if (!beliefs(ctx).scopes.includes(input.data.scope))
          return c.json({ error: 'Scope is not an allowed task family' }, 400);
        try {
          const result = await submitStrategy(
            store(ctx),
            {
              ...input.data,
              origin: 'operator',
              model: resolveReference(ctx.config.providers.llamacpp.model, ctx.env) ?? '',
              scopes: beliefs(ctx).scopes,
            },
            screenInfer(ctx),
            AbortSignal.timeout(30000),
          );
          return c.json(result, 201);
        } catch (error) {
          if (error instanceof ConflictError) return c.json({ error: 'Strategy parent is not current' }, 409);
          return c.json({ error: 'Strategy was not recorded' }, 400);
        }
      });
      app.get('/reviews', (c) => {
        const status = reviewStatusSchema.optional().safeParse(c.req.query('status'));
        if (!status.success) return c.json({ error: 'Invalid review status' }, 400);
        return c.json({ schema: 'lucent-reviews/1', reviews: store(ctx).reviews(status.data) });
      });
      app.post('/reviews/:id', async (c) => {
        const input = z
          .object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(1000).default('') })
          .strict()
          .safeParse(await c.req.json().catch(() => null));
        if (!input.success) return c.json({ error: 'Invalid review decision' }, 400);
        try {
          const review = store(ctx).decideReview(c.req.param('id'), input.data.decision, input.data.note);
          if (!review) return c.json({ error: 'Review not found' }, 404);
          publish(ctx, 'Strategy review decided', {
            schema: 'lucent/1',
            review: review.id,
            strategy: review.strategy,
            status: review.status,
          });
          return c.json(review);
        } catch (error) {
          if (error instanceof ConflictError) return c.json({ error: error.message }, 409);
          throw error;
        }
      });
      app.put('/mode', async (c) => {
        const value = z
          .object({ mode: modeSchema })
          .strict()
          .safeParse(await c.req.json());
        if (!value.success) return c.json({ error: 'Invalid mode' }, 400);
        store(ctx).setMode(value.data.mode);
        if (value.data.mode === 'off') running.get(ctx.runtime)?.abort();
        publish(ctx, 'Cognition mode changed', { schema: 'lucent/1', ...store(ctx).state() });
        return c.json(status(ctx));
      });
      app.post('/projections/retry', async (c) => {
        if (store(ctx).state().mode === 'off') return c.json({ error: 'Cognition is off' }, 409);
        await project(ctx, AbortSignal.timeout(10000));
        return c.json({ pending: store(ctx).pendingProjectionCount() });
      });
      app.get('/projections/:revision', async (c) => {
        const revision = z.string().uuid().safeParse(c.req.param('revision'));
        if (!revision.success) return c.json({ error: 'Invalid revision' }, 400);
        const row = store(ctx)
          .db.prepare('SELECT memory_id FROM lucent_projection_v1 WHERE revision=?')
          .get(revision.data);
        const pointer = z.object({ memory_id: z.string().nullable() }).safeParse(row);
        if (!pointer.success) return c.json({ error: 'Projection not found' }, 404);
        if (!pointer.data.memory_id || ctx.config.memory.provider !== 'hivemem')
          return c.json({ revision: revision.data, status: 'pending' });
        const client = new HiveMemClient(ctx.config.memory, ctx.env);
        try {
          const memory = await client.get(pointer.data.memory_id, AbortSignal.timeout(10000));
          if (memory.workspace_id !== client.workspaceId) throw Error('Mismatched projection workspace');
          const content = z
            .object({ sourceRevision: z.literal(revision.data) })
            .passthrough()
            .parse(JSON.parse(memory.content));
          return c.json({
            revision: revision.data,
            memory: memory.id,
            scope: memory.scope,
            status: 'retrieved',
            content,
          });
        } catch {
          return c.json({ error: 'Memory projection unavailable' }, 503);
        }
      });
      app.post('/rollback', async (c) => {
        const value = z
          .object({ revision: z.string().uuid() })
          .strict()
          .safeParse(await c.req.json());
        if (!value.success) return c.json({ error: 'Invalid revision' }, 400);
        if (store(ctx).state().active !== value.data.revision)
          return c.json({ error: 'Revision conflict' }, 409);
        const active = store(ctx).rollback(value.data.revision);
        publish(ctx, 'Cognitive policy reversed', { schema: 'lucent/1', from: value.data.revision, active });
        return c.json(status(ctx));
      });
    },
  };
}
