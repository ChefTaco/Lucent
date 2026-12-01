import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContextCheckpoints,
  parseModelPolicy,
  TaskStore,
  SqliteDatabase,
} from '@hivemagnus/ardent/plugin-sdk';
import lucent from '../dist/plugin.js';
import { Journal } from '../dist/journal.js';

test('a host checkpoint, process reopen and new session preserve scoped belief and policy references', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lucent-continuity-')),
    file = join(dir, 'state.sqlite');
  let store = new TaskStore(file);
  try {
    const owner = 'operator',
      scope = 'source-packets',
      model = 'fixture-model';
    const session = store.session(owner, 'direct', 'old');
    let run;
    for (const prompt of ['old observation', 'middle exchange', 'recent exchange']) {
      const task = store.accept({
        caller: owner,
        context: 'direct',
        sessionId: session.id,
        prompt,
        backend: 'llamacpp',
        deadlineMs: Date.now() + 60000,
      });
      store.startQueued(task.id);
      store.finishWithAssistant(task.id, 'completed', 'Fixture response for ' + prompt);
      run ??= task.id;
    }
    const journal = new Journal(store.db);
    journal.setMode('automatic-within-policy');
    journal.start(run);
    journal.revise({
      revision: 'belief-one',
      owner,
      scope,
      model,
      claim: 'Dates may be overlooked.',
      assessment: 'untested explanation',
      run,
    });
    journal.finish(run, {}, { owner, scope, model, strategy: 'verify_dates' });
    const bytes = JSON.stringify({
      schema_version: 1,
      revision: 1,
      primary: {
        codex: { model: 'fixture-model', reasoning_effort: 'medium' },
        llamacpp: { mode: 'profile' },
      },
      compaction: {
        enabled: true,
        routes: [
          { backend: 'codex', model: 'fixture-small', reasoning_effort: 'low' },
          { backend: 'codex', model: 'fixture-model', reasoning_effort: 'low' },
        ],
        prompt_budget_tokens: 32000,
        output_reserve_tokens: 8000,
        checkpoint_max_tokens: 4000,
        recent_max_tokens: 8000,
        trigger_ratio: 0.7,
      },
    });
    const path = join(dir, 'policy.json');
    writeFileSync(path, bytes, { mode: 0o600 });
    const manager = new ContextCheckpoints(store, async (_route, prompt) =>
      JSON.stringify({
        items: [
          {
            kind: 'open_item',
            text: 'Prior exchange',
            source_message_ids: [JSON.parse(prompt).exchanges[0].user.id],
            historical_status: 'historical_unverified',
          },
        ],
      }),
    );
    const checkpoint = await manager.prepare(
      { id: 'preview:test', session_id: session.id, caller: owner, context: 'direct', prompt: '' },
      'Current policy',
      [],
      { ...parseModelPolicy(bytes), path },
      AbortSignal.timeout(5000),
      { force: true, apply: true },
    );
    assert.equal(checkpoint.compacted, true);
    store.close();
    store = new TaskStore(file);
    const runtime = { store };
    const session2 = store.session(owner, 'direct', 'new');
    const task = store.accept({
      caller: owner,
      context: 'direct',
      sessionId: session2.id,
      prompt: 'Source packet: Current fixture',
      backend: 'llamacpp',
      deadlineMs: Date.now() + 60000,
    });
    const ctx = { task, runtime, config: { providers: { llamacpp: { model } } }, env: {} };
    const plugin = lucent();
    assert.equal(plugin.cognitiveContext(ctx).revision, 'belief-one');
    assert.equal(plugin.cognitiveStrategy(ctx).revision, run);
    assert.equal(plugin.cognitiveContext({ ...ctx, task: { ...task, caller: 'other' } }), undefined);
    assert.equal(
      plugin.cognitiveStrategy({ ...ctx, task: { ...task, prompt: 'Unrelated question' } }),
      undefined,
    );
    assert.equal(new Journal(store.db).rollback(run), null);
    assert.equal(plugin.cognitiveStrategy(ctx), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exit during policy publication cannot leave a partially published revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lucent-crash-')),
    file = join(dir, 'state.sqlite');
  try {
    const script = `import {SqliteDatabase} from '@hivemagnus/ardent/plugin-sdk';
      import {Journal} from './dist/journal.js';
      const db=new SqliteDatabase(process.argv[1]),j=new Journal(db);
      j.setMode('automatic-within-policy');j.start('experiment');
      db.transaction(()=>{j.finish('experiment',{}, {strategy:'verify_dates',model:'sample',scope:'source-packets',owner:'operator'});process.exit(71);})();`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, file], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
    });
    assert.equal(result.status, 71, result.stderr.toString());
    const db = new SqliteDatabase(file);
    try {
      const restored = new Journal(db);
      restored.recover();
      restored.recover();
      assert.equal(restored.state().active, null);
      assert.deepEqual(
        restored.events('experiment').map((e) => e.kind),
        ['interrupted'],
      );
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lucent_policies_v1').get().n, 0);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('study and calibration executors declare no external effect, so an interrupted run never becomes uncertain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lucent-effect-'));
  const store = new TaskStore(join(dir, 'journal.sqlite'));
  try {
    const plugin = lucent();
    for (const prompt of ['/lucent study evidence-selection', '/lucent calibrate evidence-selection']) {
      const task = store.accept({ caller: 'management', context: 'direct', prompt, backend: 'llamacpp', deadlineMs: Date.now() + 60000 });
      const ctx = { task, runtime: { store }, config: { providers: { llamacpp: { model: 'fixture', base_url: 'http://127.0.0.1:9', api_key_env: 'NONE', request_timeout_seconds: 1 } } }, env: {} };
      const executor = plugin.taskExecutor(ctx);
      assert.ok(executor, prompt);
      assert.equal(executor.effect, 'none', prompt);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
