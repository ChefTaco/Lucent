import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteDatabase } from '@hivemagnus/ardent/plugin-sdk';
import { Journal } from '../dist/journal.js';
import { assess, forecastScores, workspace } from '../dist/engine.js';

const expected = [
  { packet: 'A', split: 'held-out' },
  { packet: 'B', split: 'regression' },
];
const rows = expected.flatMap((p) =>
  ['baseline', 'generic', 'candidate'].map((arm) => ({
    ...p,
    arm,
    correct: arm === 'candidate' || p.split === 'regression',
    forecast: 0.5,
  })),
);
const rule = { minimumAdditionalCorrect: 1, maximumRegressionLoss: 0 };
test('paired promotion requires complete assignments and no regression', () => {
  assert.equal(assess(expected, rows, rule).status, 'supported');
  assert.equal(assess(expected, rows.slice(1), rule).status, 'insufficient');
  assert.equal(assess(expected, [...rows, rows[0]], rule).status, 'insufficient');
  assert.equal(
    assess(
      expected,
      rows.map((r) => ({ ...r, correct: true })),
      rule,
    ).status,
    'unsupported',
  );
  assert.equal(
    assess(
      expected,
      rows.map((r) => ({
        ...r,
        correct: r.arm === 'candidate' && r.split === 'regression' ? false : r.correct,
      })),
      rule,
    ).status,
    'unsupported',
  );
});
test('proper scores exclude unresolved outcomes and disclose coverage', () => {
  const result = forecastScores([
    { correct: true, forecast: 0.8 },
    { correct: false, forecast: 0.6 },
    { correct: null, forecast: 0.2 },
  ]);
  assert.equal(result.resolved, 2);
  assert.ok(Math.abs(result.brier - 0.2) < 1e-12);
  assert.equal(result.coverage, 2 / 3);
  assert.equal(forecastScores([]).brier, null);
});
test('workspace is deterministic, capacity bounded, and scoped before selection', () => {
  const item = (id, owner, scope, priority) => ({ id, owner, scope, priority, revision: '1', text: id });
  const result = workspace(
    'one',
    'a',
    [
      item('z', 'one', 'a', 2),
      item('a', 'one', 'a', 2),
      item('private', 'two', 'a', 9),
      item('outside', 'one', 'b', 10),
    ],
    1,
  );
  assert.deepEqual(
    result.selected.map((x) => x.id),
    ['a'],
  );
  assert.deepEqual(result.omitted, ['z']);
});
test('profile journal fences stale activation, restart and rollback', () => {
  const db = new SqliteDatabase(':memory:');
  try {
    const journal = new Journal(db);
    assert.throws(() => journal.start('off'));
    journal.setMode('automatic-within-policy');
    const candidate = {
      owner: 'one',
      scope: 'source-packets',
      model: 'fixture',
      strategy: 'compare_sources',
    };
    journal.start('r1');
    assert.throws(() => journal.start('concurrent'));
    assert.equal(journal.finish('r1', {}, candidate), true);
    journal.start('r2');
    journal.setMode('advise');
    assert.equal(journal.finish('r2', {}, candidate), false);
    assert.equal(journal.state().active, 'r1');
    assert.throws(() => journal.rollback('r2'));
    assert.equal(journal.rollback('r1'), null);
    journal.start('interrupted');
    new Journal(db).recover();
    assert.deepEqual(
      journal.events('interrupted').map((e) => e.kind),
      ['interrupted'],
    );
    assert.throws(() => journal.finish('interrupted', {}, candidate));
    assert.throws(() => db.prepare('DELETE FROM lucent_events_v1 WHERE run=?').run('r1'), /Immutable/);
  } finally {
    db.close();
  }
});

test('temporary projection failure and concurrent retries preserve a single receipt', async () => {
  const { flushProjections } = await import('../dist/projection.js');
  const db = new SqliteDatabase(':memory:');
  try {
    const journal = new Journal(db);
    db.prepare('INSERT INTO lucent_projection_v1 VALUES(?,?,NULL)').run('r', '{}');
    await flushProjections(journal, async () => {
      throw Error('Unavailable');
    });
    assert.equal(journal.pendingProjectionCount(), 1);
    const put = async (entry) => {
      assert.equal(entry.revision, 'r');
      await Promise.resolve();
      return 'memory';
    };
    await Promise.all([flushProjections(journal, put), flushProjections(journal, put)]);
    assert.deepEqual(
      journal.events('r').map((e) => e.kind),
      ['projection_deferred', 'memory_projection'],
    );
    assert.equal(journal.pendingProjectionCount(), 0);
  } finally {
    db.close();
  }
});

test('a rejected projection does not block a queued backlog and is recorded only once', async () => {
  const { flushProjections } = await import('../dist/projection.js');
  const db = new SqliteDatabase(':memory:');
  try {
    const journal = new Journal(db);
    for (let index = 0; index < 25; index++) journal.enqueueProjection(`revision-${index}`, {});
    const writes = [];
    const put = async (entry) => {
      writes.push(entry.revision);
      if (entry.revision === 'revision-0') throw Object.assign(new Error('Synthetic invalid projection'), { status: 422 });
      return `memory-${entry.revision}`;
    };
    for (let index = 0; index < 3; index++) await flushProjections(new Journal(db), put);
    assert.equal(writes.length, 25);
    assert.equal(journal.pendingProjectionCount(), 0);
    assert.deepEqual(journal.events('revision-0').map(event => event.kind), ['projection_rejected']);
    assert.equal(journal.projectionMemory('revision-0'), null);
    assert.equal(journal.projectionMemory('revision-24'), 'memory-revision-24');
  } finally {
    db.close();
  }
});
