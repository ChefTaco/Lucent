import test from 'node:test';
import assert from 'node:assert/strict';
import { decode, defaultSeed, runStudy, studyCorpus } from '../dist/study.js';

test('decode accepts plain JSON and Markdown fences while preserving JSON string content', () => {
  const body = '{"value":"  text  "}';
  for (const text of [body, '  ```JSON\n' + body + '\n  ```  ', '```\n' + body + '\n```']) {
    assert.deepEqual(decode(text), { value: '  text  ' });
  }
  assert.throws(() => decode('```json\nnot JSON\n```'), SyntaxError);
});

test('a prospective discrepancy triggers a paired diagnostic outside the frozen promotion assignments', async () => {
  const corpus = studyCorpus(defaultSeed, 2),
    records = [];
  let label;
  const report = await runStudy({
    run: 'fixture',
    owner: 'operator',
    signal: new AbortController().signal,
    record: (kind, data) => {
      records.push({ kind, data });
      if (kind === 'request') label = data.label;
    },
    infer: async (prompt) => {
      let value;
      if (label === 'discovery-hypothesis')
        value = {
          claim: 'Source order may influence my selection.',
          strategy: 'compare_sources',
          predicted_failure: 'I will sometimes use the wrong source.',
        };
      else {
        const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
        value = items.map((item) => {
          if (label.startsWith('forecast')) return { id: item.id, probability: 0.95 };
          const packet = corpus.find((p) => p.id === item.id);
          return {
            id: item.id,
            ref: label === 'solve-baseline' ? 'wrong' : packet.key.ref,
            value: packet.key.value,
          };
        });
      }
      return { text: JSON.stringify(value), model: 'fixture', inputTokens: 20, outputTokens: 10 };
    },
  });
  // Design revision 3: 24 held-out and 12 regression packets under three arms.
  assert.equal(report.result.forecasts.assigned, 108);
  assert.equal(report.calls, 60);
  const interventions = records.filter((e) => e.kind === 'attention_intervention');
  assert.equal(interventions.length, 2);
  assert.deepEqual(interventions[0].data.admitted.toReversed(), interventions[1].data.admitted);
  assert.equal(records.filter((e) => e.kind === 'diagnostic_outcome').length, 2);
  // The candidate condition (hypothesis plus strategy) is identical on held-out and regression batches.
  assert.equal(records.filter((e) => e.kind === 'workspace_receipt').length, 9);
});

test('a cancelled study preserves partial receipts and never scores an unavailable outcome', async () => {
  const controller = new AbortController(),
    records = [];
  await assert.rejects(
    runStudy({
      run: 'cancel',
      owner: 'operator',
      signal: controller.signal,
      record: (kind, data) => records.push({ kind, data }),
      infer: async () => {
        controller.abort();
        throw Error('cancelled');
      },
    }),
  );
  assert.deepEqual(
    records.map((e) => e.kind),
    ['definition', 'request', 'call_error', 'usage'],
  );
  assert.equal(records.at(-1).data.aborted, true);
});

test('an unmetered provider keeps token totals unknown and cannot activate a policy', async () => {
  const records = [];
  const result = await runStudy({
    run: 'unmetered',
    owner: 'operator',
    signal: new AbortController().signal,
    record: (kind, data) => records.push({ kind, data }),
    infer: async () => ({ text: '[]', model: null, inputTokens: null, outputTokens: null }),
  });
  assert.equal(result.inputTokens, null);
  assert.equal(result.outputTokens, null);
  assert.deepEqual(result.models, []);
  assert.equal(result.eligible, false);
  const usage = records.find((record) => record.kind === 'usage').data;
  assert.equal(usage.meteredCalls, 0);
  assert.equal(usage.unidentifiedCalls, result.calls);
});

test('an empty reply is recorded as empty output, not as invalid JSON', async () => {
  const records = [];
  const report = await runStudy({
    run: 'empty-fixture',
    owner: 'operator',
    signal: new AbortController().signal,
    record: (kind, data) => records.push({ kind, data }),
    infer: async () => ({ text: '', model: 'fixture', inputTokens: 10, outputTokens: 8192 }),
  });
  const errors = records.filter((e) => e.kind === 'call_error');
  assert.ok(errors.length > 0 && errors.every((e) => e.data.reason === 'empty-output' && e.data.outputTokens === 8192));
  assert.notEqual(report.result.status, 'supported');
});
