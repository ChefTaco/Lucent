import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSeed, runStudy, studyCorpus } from '../dist/study.js';
import { strategies } from '../dist/engine.js';

const authoredText = 'Before answering, list which signed sources are in effect on the asked date.';

async function study(onHypothesis) {
  const corpus = studyCorpus(defaultSeed, 2),
    records = [],
    prompts = [];
  let label;
  const report = await runStudy({
    run: 'authored-fixture',
    owner: 'operator',
    signal: new AbortController().signal,
    record: (kind, data) => {
      records.push({ kind, data });
      if (kind === 'request') label = data.label;
    },
    onHypothesis,
    infer: async (prompt) => {
      prompts.push({ label, prompt });
      let value;
      if (label === 'discovery-hypothesis')
        value = {
          claim: 'I may select a source that is not yet in effect.',
          strategy: 'verify_dates',
          predicted_failure: 'I will cite a pending amendment.',
          authored_strategy: authoredText,
        };
      else {
        const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
        value = items.map((item) => {
          if (label.startsWith('forecast')) return { id: item.id, probability: 0.6 };
          const packet = corpus.find((p) => p.id === item.id);
          return { id: item.id, ref: packet.key.ref, value: packet.key.value };
        });
      }
      return { text: JSON.stringify(value), model: 'fixture', inputTokens: 20, outputTokens: 10 };
    },
  });
  return { report, records, prompts };
}

test('a screened authored strategy replaces the vocabulary in the candidate arm only', async () => {
  let seen;
  const { report, records, prompts } = await study(async (hypothesis) => {
    seen = hypothesis;
    return { text: hypothesis.authored_strategy, revision: '11111111-1111-4111-8111-111111111111' };
  });
  assert.equal(seen.authored_strategy, authoredText);
  assert.equal(report.authored.revision, '11111111-1111-4111-8111-111111111111');
  const candidate = prompts.filter((p) => p.label === 'solve-candidate');
  assert.ok(candidate.length > 0 && candidate.every((p) => p.prompt.includes(authoredText)));
  assert.ok(prompts.filter((p) => p.label === 'solve-baseline').every((p) => !p.prompt.includes(authoredText)));
  assert.ok(candidate.every((p) => !p.prompt.includes(strategies.verify_dates)));
  const choice = records.find((e) => e.kind === 'candidate_strategy');
  assert.equal(choice.data.source, 'authored');
  assert.ok(
    records
      .filter((e) => e.kind === 'attention' && e.data.arm === 'candidate')
      .every((e) => e.data.strategyRevision === '11111111-1111-4111-8111-111111111111'),
  );
});

test('a strategy the screen holds back leaves the fixed vocabulary in place', async () => {
  const { report, records, prompts } = await study(async () => null);
  assert.equal(report.authored, null);
  assert.equal(records.find((e) => e.kind === 'candidate_strategy').data.source, 'vocabulary');
  const candidate = prompts.filter((p) => p.label === 'solve-candidate');
  assert.ok(candidate.every((p) => p.prompt.includes(strategies.verify_dates) && !p.prompt.includes(authoredText)));
});

test('without a host hook the study behaves as before', async () => {
  const { report, records } = await study(undefined);
  assert.equal(report.authored, null);
  assert.equal(records.find((e) => e.kind === 'candidate_strategy').data.source, 'vocabulary');
});

test('calibrations are kept per owner and model, and a pre-registered study test resolves the belief', async () => {
  const { SqliteDatabase } = await import('@hivemagnus/ardent/plugin-sdk');
  const { Journal } = await import('../dist/journal.js');
  const { Beliefs } = await import('../dist/beliefs.js');
  const db = new SqliteDatabase(':memory:');
  const journal = new Journal(db);
  journal.setMode('observe');
  journal.start('cal-1');
  journal.completeCalibration('cal-1', 'management', 'model-a', { selected: 3, eligible: true });
  journal.start('cal-2');
  journal.completeCalibration('cal-2', 'management', 'model-b', { selected: 1, eligible: true });
  assert.equal(journal.latestCalibration('management', 'model-a').selected, 3);
  assert.equal(journal.latestCalibration('management', 'model-b').selected, 1);
  assert.equal(journal.latestCalibration('other', 'model-a'), null);
  assert.throws(() => journal.completeCalibration('cal-1', 'management', 'model-a', {}), /not running/);

  const beliefs = new Beliefs(journal);
  const proposed = beliefs.propose({ owner: 'management', scope: 'source-packets', model: 'model-a', claim: 'I cite pending drafts.', origin: 'agent-inferred', run: 'study-1' });
  const registered = beliefs.registerTest(proposed.revision, 'study-1', 'study-1');
  const resolved = beliefs.resolveTest(journal.beliefHead(registered.lineage).revision, 'study-1', 'failed', 'study-1');
  assert.equal(resolved.status, 'refuted');
  assert.deepEqual(resolved.tests, [{ study: 'study-1', outcome: 'failed' }]);
});

test('forecast prompts never carry the answer instruction', async () => {
  const { prompts } = await study(async () => null);
  const forecasts = prompts.filter((p) => p.label.startsWith('forecast'));
  assert.ok(forecasts.length > 0);
  for (const p of forecasts) {
    assert.ok(!p.prompt.includes('{id,ref,value}'), p.label);
    assert.ok(p.prompt.includes('Do NOT solve them now'), p.label);
  }
});
