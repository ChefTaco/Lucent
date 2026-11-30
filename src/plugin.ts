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
import { flushProjections } from './projection.js';
import { Journal } from './journal.js';
import { futureDatePacket, scoreFutureDate } from './challenge.js';
import { lucentCommand } from './cli.js';
import { runStudy, studyLimits, suite } from './study.js';

type Boundary = { stage: 'prepared' | 'completed' | 'failed'; requestId: string; [key: string]: unknown };
type CognitivePlugin = ArdentPlugin & {
  cognitiveContext(
    ctx: ArdentTaskPluginContext,
  ): { revision: string; claim: string; assessment: string } | undefined;
  capabilityVersion: number;
  completedDirectTask(ctx: ArdentPluginContext, task: ArdentTaskPluginContext['task']): void;
  observesModel(ctx: ArdentTaskPluginContext): boolean;
  modelBoundary(ctx: ArdentTaskPluginContext, event: Boundary): void;
  cognitiveStrategy(ctx: ArdentTaskPluginContext): { strategy: Strategy; revision: string } | undefined;
};
export const studyCommand = '/lucent study evidence-selection';
export default function lucent(): CognitivePlugin {
  const stores = new WeakMap<object, Journal>();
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
    };
  }
  async function project(ctx: ArdentPluginContext, signal?: AbortSignal) {
    if (ctx.config.memory.provider !== 'hivemem') return;
    const client = new HiveMemClient(ctx.config.memory, ctx.env);
    if (!('projectDevelopment' in client) || typeof client.projectDevelopment !== 'function') return;
    const put = client.projectDevelopment.bind(client) as (
      input: { revision: string; taskId: string; content: string },
      signal?: AbortSignal,
    ) => Promise<unknown>;
    await flushProjections(store(ctx), async (entry) => {
      const memory = z
        .object({ id: z.string().min(1) })
        .parse(
          await put({ revision: entry.revision, taskId: entry.revision, content: entry.content }, signal),
        );
      return memory.id;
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
    const prior = db.latestBelief(task.caller, 'source-packets', model);
    const supplied = db
      .events(task.id)
      .some(
        (e) =>
          e.kind === 'belief_supplied' &&
          z.object({ revision: z.literal(revision) }).safeParse(e.data).success,
      );
    if (db.state().mode === 'off' || !supplied || prior?.revision !== revision) return null;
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
    };
    db.db.transaction(() => {
      db.revise({
        revision: evidence.revision,
        owner: task.caller,
        scope: 'source-packets',
        model,
        claim: prior.claim,
        assessment: note,
        run: task.id,
      });
      db.db
        .prepare('INSERT INTO lucent_projection_v1 VALUES(?,?,NULL)')
        .run(
          task.id,
          JSON.stringify({
            sourceRevision: task.id,
            beliefRevision: evidence.revision,
            priorBelief: revision,
            assessment: note,
            study: prior.run,
            scope: 'source-packets',
            claim: prior.claim,
          }),
        );
      db.append(task.id, 'challenge', evidence);
      db.append(prior.run, 'challenge', evidence);
      publish(ctx, 'Evidence-selection challenge', { schema: 'lucent/1', ...evidence }, task.id);
    })();
    return evidence;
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
      const belief = journal.latestBelief(
        ctx.task.caller,
        'source-packets',
        resolveReference(ctx.config.providers.llamacpp.model, ctx.env) ?? '',
      );
      if (!belief) return;
      journal.append(ctx.task.id, 'belief_supplied', {
        revision: belief.revision,
        sourceRun: belief.run,
        assessment: belief.assessment,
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
      if (
        ctx.task.context !== 'direct' ||
        ctx.task.prompt.trim() !== studyCommand ||
        ctx.task.backend !== 'llamacpp'
      )
        return;
      const db = store(ctx),
        run = ctx.task.id;
      return {
        id: 'lucent-evidence-selection',
        effect: 'possible',
        async run(signal) {
          db.start(run);
          const control = new AbortController();
          running.set(ctx.runtime, control);
          signal = AbortSignal.any([signal, control.signal]);
          const config = { ...ctx.config.providers.llamacpp, max_output_tokens: studyLimits.maxOutputTokens };
          const model = resolveReference(config.model, ctx.env) ?? '';
          const backend = new LlamaCppBackend(config, ctx.env);
          try {
            publish(ctx, 'Study started', { schema: 'lucent/1', run, suite }, run);
            const result = await runStudy({
              run,
              owner: ctx.task.caller,
              signal,
              record: (kind, data) => db.append(run, kind, data),
              async infer(prompt, abort) {
                const reply = await backend.complete(
                  [{ role: 'user', content: prompt }],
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
                    'reportedModel' in reply && typeof reply.reportedModel === 'string'
                      ? reply.reportedModel
                      : null,
                  inputTokens: reply.usage?.promptTokens ?? null,
                  outputTokens: reply.usage?.completionTokens ?? null,
                };
              },
            });
            const activated = db.db.transaction(() => {
              if (result.hypothesis)
                db.revise({
                  revision: randomUUID(),
                  owner: ctx.task.caller,
                  scope: 'source-packets',
                  model,
                  claim: result.hypothesis.claim,
                  assessment: 'untested explanation',
                  run,
                });
              const active = db.finish(
                run,
                result,
                result.eligible && result.models[0] === model && result.hypothesis
                  ? {
                      strategy: result.hypothesis.strategy,
                      scope: 'source-packets',
                      owner: ctx.task.caller,
                      model,
                    }
                  : null,
              );
              db.db
                .prepare('INSERT INTO lucent_projection_v1 VALUES(?,?,NULL)')
                .run(
                  run,
                  JSON.stringify({
                    sourceRevision: run,
                    study: suite,
                    assessment: result.result.status,
                    counts: result.result.counts,
                    activeRevision: db.state().active,
                    belief: db.latestBelief(ctx.task.caller, 'source-packets', model),
                  }),
                );
              return active;
            })();
            const summary = {
              schema: 'lucent/1',
              run,
              hypothesis: result.hypothesis,
              result: result.result,
              activated,
              models: result.models,
              calls: result.calls,
              usage: { input: result.inputTokens, output: result.outputTokens, meteredCalls: result.metered },
              activeRevision: db.state().active,
            };
            publish(ctx, 'Evidence selection study', summary, run);
            await project(ctx, signal);
            return { answer: JSON.stringify(summary), effect_status: 'confirmed' };
          } catch (error) {
            db.interrupt(run, signal.aborted ? 'cancelled' : 'failed');
            throw error;
          } finally {
            running.delete(ctx.runtime);
          }
        },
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
