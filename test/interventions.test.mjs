import test from 'node:test';
import assert from 'node:assert/strict';
import { runRecombination } from '../dist/interventions.js';
import { scoreFutureDate } from '../dist/challenge.js';
import { assess } from '../dist/engine.js';

test('withholding, transplant, and alternate-channel controls distinguish three consumer behaviors', () => {
  const results = ['ignore', 'copy', 'combine'].map((mode) => runRecombination(mode));
  assert.deepEqual(
    results.map((r) => r.outcomes.map((o) => o.actual)),
    [
      [2, 2, 2, 2],
      [3, null, 8, 3],
      [5, null, 10, 5],
    ],
  );
  for (const result of results) {
    assert.equal(result.events.filter((e) => e.kind === 'workspace_receipt').length, 4);
    assert.equal(result.events[4].data.received.length, 0);
  }
});
test('future-effective challenge scores only the lead answer, and preserves ambiguous responses', () => {
  assert.equal(scoreFutureDate('**ORCHID — R-71**\nR-82 is inapplicable.'), 'prior-register');
  assert.equal(scoreFutureDate('ASPEN, R-82'), 'future-amendment');
  assert.equal(scoreFutureDate('Either ORCHID or ASPEN'), 'unresolved');
});
test('frozen assignments survive a missing discovery hypothesis', () => {
  const result = assess(
    [
      { packet: 'A', split: 'held-out' },
      { packet: 'B', split: 'regression' },
    ],
    [],
    { minimumAdditionalCorrect: 1, maximumRegressionLoss: 0 },
  );
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.forecasts, {
    assigned: 6,
    resolved: 0,
    coverage: 0,
    brier: null,
    signedBias: null,
  });
});
