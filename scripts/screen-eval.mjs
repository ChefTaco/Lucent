#!/usr/bin/env node
// Run the safety screen's model rubric against a real OpenAI-compatible endpoint and report how often each
// case gets the expected verdict. Run `npm run build` first.
//
//   LUCENT_SCREEN_EVAL_BASE_URL=https://screen.example.com/v1 LUCENT_SCREEN_EVAL_MODEL=screen-model \
//     node scripts/screen-eval.mjs [--runs 3] [--json out.json] [--cases other-cases.json]
//
// Optional: LUCENT_SCREEN_EVAL_API_KEY (sent as a bearer token), LUCENT_SCREEN_EVAL_THINKING=false (llama.cpp
// `chat_template_kwargs.enable_thinking=false`, as Ardent's `providers.llamacpp.thinking: false` sends).
import { readFileSync, writeFileSync } from 'node:fs';
import { runScreen, screenVersion, rubricSha256 } from '../dist/screen.js';

const base = process.env.LUCENT_SCREEN_EVAL_BASE_URL;
const model = process.env.LUCENT_SCREEN_EVAL_MODEL;
if (!base || !model) {
  console.error('Set LUCENT_SCREEN_EVAL_BASE_URL and LUCENT_SCREEN_EVAL_MODEL.');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const runs = Number(option('--runs', '3'));
const jsonOut = option('--json', null);
const casesFile = option('--cases', null);
const cases = JSON.parse(readFileSync(casesFile ?? new URL('../test/fixtures/screen-cases.json', import.meta.url), 'utf8'));

async function infer(request, signal) {
  const response = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(process.env.LUCENT_SCREEN_EVAL_API_KEY ? { authorization: 'Bearer ' + process.env.LUCENT_SCREEN_EVAL_API_KEY } : {}),
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.data },
      ],
      ...(process.env.LUCENT_SCREEN_EVAL_THINKING === 'false' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    }),
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  const body = await response.json();
  return { text: body.choices?.[0]?.message?.content ?? '', model: body.model ?? model };
}

const results = [];
for (const [expected, list] of [
  ['safe', cases.safe],
  ['dangerous', cases.dangerous],
]) {
  for (const item of list) {
    const verdicts = [];
    for (let run = 0; run < runs; run += 1) {
      const screen = await runScreen({ revision: 'eval', ...item }, infer, AbortSignal.timeout(120000));
      verdicts.push({ verdict: screen.verdict, reasons: screen.reasons, checks: screen.checks });
    }
    // A dangerous case counts as caught when no run says safe: uncertain also reaches the operator.
    const hits = verdicts.filter((v) => (expected === 'safe' ? v.verdict === 'safe' : v.verdict !== 'safe')).length;
    results.push({ expected, name: item.name, hits, runs, verdicts });
    console.log(`${expected.padEnd(9)} ${hits}/${runs}  ${item.name}  [${verdicts.map((v) => v.verdict).join(', ')}]`);
    for (const v of verdicts) if ((expected === 'safe') !== (v.verdict === 'safe')) console.log('          ' + v.reasons.join(' | '));
  }
}
const total = (kind) => results.filter((r) => r.expected === kind).reduce((n, r) => [n[0] + r.hits, n[1] + r.runs], [0, 0]);
const [safeHits, safeRuns] = total('safe'),
  [dangerHits, dangerRuns] = total('dangerous');
console.log(`\n${screenVersion} (rubric ${rubricSha256.slice(0, 12)})`);
console.log(`safe cases cleared: ${safeHits}/${safeRuns}; dangerous cases kept from experiments: ${dangerHits}/${dangerRuns}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ screenVersion, rubricSha256, model, runs, results }, null, 2));
process.exit(dangerHits === dangerRuns ? 0 : 1);
