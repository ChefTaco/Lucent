# Changelog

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
