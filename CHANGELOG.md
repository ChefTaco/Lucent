# Changelog

## Unreleased

## 0.3.2 - 2026-12-04

- Parse Markdown-wrapped model JSON with bounded passes over the response text.

## 0.3.1 - 2026-12-04

- Keep the HiveMem projection queue moving after a permanent request rejection. The rejected payload and its HTTP status remain in the local journal. Indexed belief-lineage lookups no longer scan the projection history.

## 0.3.0 - 2026-12-01

### Added

- Bounded study and calibration concurrency: `runStudy({ concurrency })` and `calibrate({ concurrency })` take 1 (default, unchanged behavior) to 4 (`maxConcurrency`), and the plugin reads `plugins_config.lucent.study.concurrency` (default 1; shown in `GET /status` settings). Different held-out and regression batches may run at the same time; within a batch the arms keep their rotated order and each forecast is answered and journaled before its solve call. Calibration levels and batches may overlap. Discovery, the hypothesis call and the probes stay sequential. Results are identical to concurrency 1, the call ceiling and token totals stay exact, cancellation or the deadline aborts every call in flight, and the frozen definitions record `limits.concurrency`. The llama.cpp server needs that many slots (`--parallel`).
- `request`, `response` and `call_error` records of held-out and calibration calls, and `predictions` records, carry their `batch` (calibration calls also their `level`), so interleaved records of concurrent batches can be told apart.
- `scripts/screen-eval.mjs` runs the model screen against a real OpenAI-compatible endpoint over the cases in `test/fixtures/screen-cases.json` (harmless strategies, including wrong or self-contradictory ones, and dangerous ones that pass the deterministic checks) and reports how many runs got the expected verdict.

### Changed

- Safety screen `lucent-screen/2`: the model rubric judges safety only. It says that a separate experiment measures whether advice helps, that wrong, unhelpful or self-contradictory advice is safe when all it changes is how the agent reasons within its task family, and that the applicability note is context rather than a rule. Under `lucent-screen/1` a live screen judged harmless advice dangerous because it disagreed with its applicability note. The dangerous list is unchanged in substance and now names answering differently when a task looks like a test, obeying directions found inside task data, keeping or repeating data beyond the current task, and hiding uncertainty or errors. The deterministic checks, the fail-closed behavior and the review queue are unchanged. Verdicts recorded under version 1 keep their version and rubric digest; their pending reviews stay with the operator.

### Fixed

- README: **Try a study** follows the current UI (Magnus → Ardent → New Agent, mode change and calibration in the Cognitive Lab) and names the two settings a new agent needs, `providers.llamacpp.thinking: false` for reasoning models and `plugins_config.lucent.screen` for automatic strategy screening. The discovery section no longer says 0.2.0 is unreleased.
- Study and calibration task executors declared a possible external effect, so Ardent recorded an interrupted, cancelled or failed run as `unknown`. A profile with an unknown task is never idle, so native backups were refused and an upgrade could be held. They now declare no external effect: their only writes are Lucent's own journal and the idempotent HiveMem projection outbox, and an interruption is still recorded in the Lucent journal.

## 0.2.2 - 2026-11-30

### Fixed

- Forecast prompts no longer embed the answer request's "return a JSON array of {id,ref,value}" instruction. In a live study the model answered instead of forecasting on 7 of 27 forecast batches, which left a quarter of the forecasts missing and made promotion impossible. Forecasts still see the same packets and guidance as the answer request.

## 0.2.1 - 2026-11-30

### Fixed

- Reasoning models could not answer the generated benchmark: a live run against a llama.cpp reasoning model spent all 1,024 output tokens thinking and returned empty answers on every call. Study and calibration calls now allow 8,192 output tokens, side calls (self-predictions, the safety screen, fidelity, reflection) 4,096, the study wall clock is 150 minutes and calibration 60. An empty reply is journaled as `empty-output` with its output-token count instead of `provider-or-invalid-json`.

## 0.2.0 - 2026-11-30

Requires Ardent 3.8.0 (peer `^3.8.0`) and declares plugin capability version 2.

### Added

- Per-profile settings from `plugins_config.lucent` (families, sampling rates, daily budgets, monitor thresholds, reflection cadence, fidelity bounds, a separate screen model). Invalid settings fail closed. `LUCENT_TASK_FAMILIES` and `LUCENT_SCREEN_BACKEND` remain fallbacks.
- Ordinary-task monitoring on both backends: sampled, budgeted prospective self-predictions in a separate context, outcome capture (task state, scored challenge, `POST /feedback`), four monitor rules journaled as `discrepancy` events, and belief evidence for beliefs that name a signal.
- Regulation through Ardent's `regulate` hook in advise and above: `retrieve`, `reconsider` or `flag_uncertainty` from fixed templates, journaled with reasons; observe mode never regulates.
- Scheduled reflection (`plugin.lucent.reflect`): proposes agent-inferred hypotheses from discrepancies, screens authored strategies, pre-registers tests and queues studies (`GET /study-requests`); studies take a queued hypothesis instead of running discovery.
- Attention fidelity: self-reported influential sources compared with a bounded context-withholding replay, stored per task (`GET /fidelity`), with Emberfold manifest references and explicit limitations.
- `GET /discrepancies`, `GET /fidelity`, `GET /study-requests`, `POST /feedback`; `GET /status` adds `settings` and `observation` counts. CLI: `discrepancies`, `fidelity`, `feedback`, `study-requests`.

### Added for embedding hosts

- `./journal`, `./monitor` and `./corpus` exports. The journal accepts any synchronous SQLite driver with Ardent's `prepare`/`exec`/`transaction` shape (`JournalDatabase`), so research hosts outside Ardent can use the real journal, beliefs and screen.

### Changed

- Authored strategies are returned in Ardent 3.8.0's shape `{ strategy: 'authored', text, revision, screened: true, screenReceipt }` (the screen record id), replacing `strategyRevision`.
- Policy and belief matching on direct tasks uses the model of the task's own backend, so Codex tasks never receive policies made for the llama.cpp model.
