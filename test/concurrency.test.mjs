import test from 'node:test';
import assert from 'node:assert/strict';
import { calibrate, calibrationCorpus, defaultCalibrationSeed, defaultSeed, maxConcurrency, plannedCalls, runStudy, studyCorpus, studyLimits } from '../dist/study.js';
import { resolveSettings } from '../dist/config.js';

const arms = ['baseline', 'generic', 'candidate'];
const corpus = studyCorpus(defaultSeed, 2);
const delay = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

/**
 * A deterministic model: what it answers depends only on the prompt. It logs every call (the request record is
 * written synchronously right before infer is called, so `pending` names the call) and how many calls overlap.
 * `answers(kind, items, prompt)` may override the reply.
 */
function fakeModel({ answers, wait } = {}) {
  const log = { calls: [], records: [], inFlight: 0, maxInFlight: 0, clock: 0 };
  let pending = null;
  const record = (kind, data) => {
    log.records.push({ kind, data });
    if (kind === 'request') pending = data;
  };
  const infer = async (prompt, signal) => {
    const request = pending;
    pending = null;
    const entry = { ...request, start: ++log.clock, end: null, signal };
    log.calls.push(entry);
    log.inFlight++;
    log.maxInFlight = Math.max(log.maxInFlight, log.inFlight);
    try {
      // Vary the latency by call so that concurrent batches finish out of order.
      await (wait ? wait(entry, signal) : delay(1 + (request.call % 5) * 2, signal));
      let value;
      if (prompt.includes('State one scoped hypothesis'))
        value = { claim: 'Source order may influence my selection.', strategy: 'compare_sources', predicted_failure: 'I will sometimes use the wrong source.' };
      else {
        const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
        const kind = prompt.includes('forecast the probability') ? 'forecast' : 'answer';
        value = answers?.(kind, items, prompt);
        if (value === undefined)
          value = items.map((item) => {
            if (kind === 'forecast') return { id: item.id, probability: 0.95 };
            const packet = corpus.find((p) => p.id === item.id);
            // Only the candidate strategy cites the right source.
            const guided = prompt.includes('Compare the authority');
            return { id: item.id, ref: guided ? packet.key.ref : 'wrong', value: packet.key.value };
          });
      }
      return { text: JSON.stringify(value), model: 'fixture', inputTokens: 20, outputTokens: 10 };
    } finally {
      entry.end = ++log.clock;
      log.inFlight--;
    }
  };
  return { log, record, infer };
}
const study = (concurrency, model, signal = new AbortController().signal) =>
  runStudy({ run: 'concurrency', owner: 'operator', signal, record: model.record, infer: model.infer, ...(concurrency !== undefined ? { concurrency } : {}) });
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

test('with concurrency 3 batches overlap, but each forecast is answered and recorded before its solve call', async () => {
  const model = fakeModel();
  const report = await study(3, model);
  assert.equal(model.log.maxInFlight, 3);
  assert.equal(report.frozen.limits.concurrency, 3);
  const heldOut = model.log.calls.filter((c) => c.batch !== undefined);
  const batches = Math.max(...heldOut.map((c) => c.batch)) + 1;
  assert.equal(batches, studyLimits.batches);
  const records = model.log.records;
  const at = (predicate) => records.findIndex(predicate);
  for (let batch = 0; batch < batches; batch++) {
    const calls = heldOut.filter((c) => c.batch === batch);
    // The arms of one batch never overlap and keep the rotated order.
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i - 1].end < calls[i].start, 'arms of a batch run one at a time');
    const solves = calls.filter((c) => c.label.startsWith('solve-')).map((c) => c.label.slice(6));
    assert.deepEqual(solves, arms.map((_, j) => arms[(j + batch) % 3]));
    for (const arm of arms) {
      const forecast = calls.find((c) => c.label === 'forecast-' + arm);
      const solve = calls.find((c) => c.label === 'solve-' + arm);
      assert.ok(forecast.end < solve.start, 'the forecast completes before the solve call starts');
      const response = at((r) => r.kind === 'response' && r.data.call === forecast.call);
      const predictions = at((r) => r.kind === 'predictions' && r.data.batch === batch && r.data.arm === arm);
      const request = at((r) => r.kind === 'request' && r.data.call === solve.call);
      assert.ok(response < predictions && predictions < request, 'the forecast is journaled before the solve request');
    }
  }
  // Different batches did run at the same time.
  assert.ok(heldOut.some((a) => heldOut.some((b) => a.batch !== b.batch && overlaps(a, b))));
  // Discovery, the hypothesis and the probes stay sequential.
  for (const call of model.log.calls.filter((c) => c.batch === undefined))
    assert.ok(model.log.calls.every((other) => other === call || !overlaps(call, other)), call.label + ' overlapped');
});

test('results are identical to concurrency 1 for a deterministic model', async () => {
  const sequential = fakeModel(),
    concurrent = fakeModel();
  const one = await study(undefined, sequential);
  const three = await study(3, concurrent);
  assert.equal(sequential.log.maxInFlight, 1);
  assert.equal(one.frozen.limits.concurrency, 1);
  assert.equal(one.result.status, 'supported');
  assert.equal(one.calls, 60, 'including both probes');
  const normalized = (report) => ({ ...report, frozen: { ...report.frozen, limits: { ...report.frozen.limits, concurrency: null } } });
  assert.deepEqual(normalized(three), normalized(one));
  // The same records, apart from order and call numbers; resolutions and predictions line up by batch and arm.
  const content = (log) =>
    log.records
      .filter((r) => r.kind !== 'definition')
      .map(({ kind, data }) => JSON.stringify({ kind, ...data, call: undefined }))
      .sort();
  assert.deepEqual(content(concurrent.log), content(sequential.log));
  const definition = (log) => log.records.find((r) => r.kind === 'definition').data;
  assert.deepEqual(normalized({ frozen: definition(concurrent.log) }), normalized({ frozen: definition(sequential.log) }));
});

test('the call ceiling and usage stay exact under concurrency', async () => {
  // Every forecast reply is invalid, so each arm takes its retry: the worst case apart from the two probes.
  const model = fakeModel({ answers: (kind) => (kind === 'forecast' ? [] : undefined) });
  const report = await study(maxConcurrency, model);
  assert.equal(model.log.maxInFlight, maxConcurrency);
  assert.equal(report.calls, plannedCalls() - 2);
  assert.ok(report.calls <= studyLimits.calls);
  assert.equal(model.log.calls.length, report.calls);
  const requests = model.log.records.filter((r) => r.kind === 'request').map((r) => r.data.call);
  assert.deepEqual(requests.toSorted((a, b) => a - b), Array.from({ length: report.calls }, (_, i) => i + 1));
  assert.equal(report.inputTokens, 20 * report.calls);
  assert.equal(report.outputTokens, 10 * report.calls);
  const usage = model.log.records.findLast((r) => r.kind === 'usage').data;
  assert.equal(usage.calls, report.calls);
  assert.equal(usage.meteredCalls, report.calls);
});

test('cancelling a concurrent study aborts every call in flight and starts no more', async () => {
  const controller = new AbortController();
  let release;
  const full = new Promise((resolve) => (release = resolve));
  const model = fakeModel({
    wait: (entry, signal) => {
      if (entry.batch === undefined) return delay(1, signal);
      // Held-out calls hang until cancelled; once three are in flight, cancel the run.
      if (model.log.inFlight === 3) release();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const running = study(3, model, controller.signal);
  await full;
  const started = model.log.calls.length;
  controller.abort(Error('operator cancelled'));
  await assert.rejects(running, /operator cancelled/u);
  assert.equal(model.log.calls.length, started, 'no call starts after the abort');
  const inFlight = model.log.calls.filter((c) => c.batch !== undefined);
  assert.equal(inFlight.length, 3);
  assert.ok(inFlight.every((c) => c.signal.aborted && c.end !== null));
  const errors = model.log.records.filter((r) => r.kind === 'call_error');
  assert.deepEqual(errors.map((r) => r.data.reason), Array(3).fill('cancelled-or-deadline'));
  const usage = model.log.records.at(-1);
  assert.equal(usage.kind, 'usage');
  assert.equal(usage.data.aborted, true);
  assert.equal(usage.data.calls, started);
});

test('a failing batch cancels the other batches in flight', async () => {
  const model = fakeModel({
    wait: (entry, signal) =>
      entry.batch === 1
        ? delay(5, signal)
        : entry.batch === undefined
          ? delay(1, signal)
          : new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  });
  const record = model.record;
  model.record = (kind, data) => {
    // The journal fails while recording batch 1's first resolution.
    if (kind === 'resolution' && data.packet === corpus.filter((p) => p.split !== 'discovery')[4].id) throw Error('journal full');
    record(kind, data);
  };
  await assert.rejects(study(2, model), /journal full/u);
  const cancelled = model.log.calls.filter((c) => c.batch === 0);
  assert.ok(cancelled.length > 0 && cancelled.every((c) => c.signal.aborted && c.end !== null));
  assert.ok(model.log.calls.every((c) => c.batch === undefined || c.batch < 2), 'no further batch started');
});

const keys = new Map(
  [0, 1, 2, 3, 4].flatMap((level) => calibrationCorpus(defaultCalibrationSeed, level, 12).map((p) => [p.id, { key: p.key, level }])),
);
test('calibration levels run concurrently with the same result as one at a time', async () => {
  const run = async (concurrency) => {
    const model = fakeModel({
      // Correct on packets whose position in their batch is below the level, so the levels differ.
      answers: (kind, items) =>
        items.map((item, i) => {
          const { key } = keys.get(item.id);
          return { id: item.id, ref: i < keys.get(item.id).level ? key.ref : 'wrong', value: key.value };
        }),
    });
    const result = await calibrate({ run: 'cal', signal: new AbortController().signal, record: model.record, infer: model.infer, ...(concurrency ? { concurrency } : {}) });
    return { result, model };
  };
  const one = await run(undefined);
  const four = await run(4);
  assert.equal(one.model.log.maxInFlight, 1);
  assert.equal(four.model.log.maxInFlight, 4);
  assert.deepEqual(four.result, one.result);
  assert.equal(new Set(one.result.levels.map((l) => l.accuracy)).size, 5);
  assert.equal(four.result.calls, 15);
  const limits = (m) => m.log.records.find((r) => r.kind === 'calibration_definition').data.limits.concurrency;
  assert.equal(limits(one.model), 1);
  assert.equal(limits(four.model), 4);
  const requests = four.model.log.records.filter((r) => r.kind === 'request');
  assert.ok(requests.every((r) => typeof r.data.level === 'number' && typeof r.data.batch === 'number'));
});

test('concurrency is bounded and comes from plugins_config.lucent study settings', async () => {
  for (const concurrency of [0, 5, 1.5])
    await assert.rejects(study(concurrency, fakeModel()), /Concurrency must be an integer from 1 to 4/u);
  await assert.rejects(
    calibrate({ run: 'cal', concurrency: 5, signal: new AbortController().signal, record: () => {}, infer: async () => ({}) }),
    /Concurrency/u,
  );
  assert.equal(resolveSettings({}).study.concurrency, 1);
  assert.equal(resolveSettings({ study: { concurrency: 3 } }).study.concurrency, 3);
  const invalid = resolveSettings({ study: { concurrency: 8 } });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.study.concurrency, 1);
});
