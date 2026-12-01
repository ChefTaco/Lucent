# Lucent

Lucent is an optional Ardent extension for studying how an agent selects evidence, testing its predictions, and carrying a scoped belief into a later task. The operator interface lives in HiveXUI under **Ardent Project Studio → Agents → Cognitive Lab**. Ardent owns the task journal and policy pointer. HiveMem stores private projections of development records.

## Try a study

In HiveXUI, open **Magnus → Ardent → New Agent**, choose a node with the reviewed Lucent package, and select **Enable Lucent** on the Model step. The agent starts with Lucent off. Open the agent in Studio, go to its **Cognitive Lab** tab and change the mode to **Observe** (or higher). Select **Run calibration** first, so studies use a difficulty the model does not ace, then **Run evidence-selection study**. After the study, select **Refresh evidence** to inspect predictions, answers, source references, model identity, and usage. **Challenge effective-date selection** submits an ordinary source-packet task and links the independent answer-line assessment to the belief supplied on that task.

Two profile settings matter on a new agent (Magnus → Ardent → the profile's **Configuration** tab; restart the profile afterwards). With a reasoning model on llama.cpp, `providers.llamacpp.thinking: false` (Ardent 3.8.2 or later) makes study calls take seconds instead of most of a minute. Without `plugins_config.lucent.screen` (see [Discovery from ordinary work](#discovery-from-ordinary-work)) no independent screen model is configured, so every strategy the agent writes waits in the Cognitive Lab's safety review queue as **Screen: unavailable** until an operator decides.

Open **Cross-host comparison** to inspect a matched report. Opening the Lab from a project also enables **Save report to project**. The server checks the assignment matrix and matched inputs and stores the report as a project attachment. The report includes unsuccessful assignments and its author's limitations.

## Local installation

Use the Node version in `.nvmrc`. Build the package and check the archive locally.

```sh
npm ci
npm test
npm pack --dry-run
npm pack
```

Install the local archive in the dedicated profile's package resolution path, using the same Ardent SDK instance as its runtime. Keep any existing plugins in the profile configuration and append this package.

```yaml
plugins:
  - '@hivemagnus/lucent'
```

Restart the profile gateway. Lucent requires Ardent 3.8.0 or later in the 3.x line and declares plugin capability version 2. Ardent supplies versioned capabilities, model-boundary observations on both backends, the `regulate` hook, plugin-scheduled jobs, `plugins_config` settings, direct-task completion and private-memory projection. Emberfold 0.7.0 supplies fitted-message source dispositions and the attention manifest.

For managed agent definitions, the Studio deploy form offers Lucent when Magnus reports the reviewed archive on the selected node. Both the preflight and install use its version, npm archive integrity, and package-tree digest. The node retains the reviewed package across profile restarts.

## Profile commands

Lucent starts in `off`. Use the agent's Ardent CLI and profile-local management credential.

```sh
ardent --profile lab lucent status
ardent --profile lab lucent mode automatic-within-policy
ardent --profile lab lucent calibrate
ardent --profile lab lucent study
ardent --profile lab lucent evidence <task-id>
ardent --profile lab lucent challenge
ardent --profile lab lucent memory <study-id>
ardent --profile lab lucent discrepancies [family]
ardent --profile lab lucent fidelity
ardent --profile lab lucent feedback <task-id> correct|incorrect [note]
ardent --profile lab lucent study-requests
```

`calibrate` runs the baseline alone on a separate seed and saves the difficulty level where the configured model scores in the target band; later studies for the same caller and model use it. Each study pre-registers a test on its hypothesis belief and resolves it as passed, failed or inconclusive. When the hypothesis includes an `authored_strategy`, the safety screen runs first; only a revision screened safe or approved by an operator replaces the fixed strategy in the candidate arm. `evidence <task-id> [after-sequence]` pages through immutable events. `cancel <task-id>` requests host cancellation. `resolve <challenge-task-id> <parent-belief-uuid>` explicitly reconciles a completed challenge. `retry-memory` retries a bounded batch of pending projections. `rollback <active-revision-uuid>` restores the prior policy. Management requests use the profile's own API and never require a Hive-wide administrator token.

| Mode | Ordinary direct tasks |
| --- | --- |
| off | Bypasses Lucent observation and control. Stops a running study and preserves its partial journal. |
| observe | Records supported model-boundary evidence and, when monitoring is configured, sampled self-predictions, outcomes, discrepancies and attention fidelity. Never regulates and never changes a request. Scheduled reflection only proposes hypotheses. |
| advise | Also records an applicable strategy proposal when a scoped policy exists, and may ask the host for one bounded regulation (`reconsider`, `retrieve` or `flag_uncertainty`). Reflection may screen an authored strategy and queue a study. |
| automatic-within-policy | May also supply a matching historical belief as untrusted context and admit a host-defined or screened authored strategy that the study gate promoted. |

## What the study measures

Suite `evidence-selection/2` (design revision 3) replaces the first study, whose packets every arm answered correctly. Each run freezes its corpus, difficulty, decision rule and call ceiling before model discovery. The corpus is generated from a seed and recorded by digest.

- **Evidence selection** packets carry three to six sources: an operating register, signed amendments, later-issued but earlier-effective (superseded) amendments, amendments signed by someone other than the authorized signatory, signed effective-date corrections, unsigned drafts and future amendments. Higher levels state some dates relative to the issue date and mix prose, records, JSON and tables. A generator self-check confirms that each key is unambiguous under the rule stated in the question.
- **Multi-hop lookup** packets chain two to four directory tables with look-alike keys, former entries and archived copies. Its evaluator compares the extension digits and the cited final table.

A run uses twelve discovery packets from both families, 24 held-out evidence packets, and twelve regression packets from the lookup family at matched difficulty. Held-out and regression packets run under baseline, generic advice and the candidate strategy. Every arm gets its guidance on regression batches too, so a strategy that harms unrelated work shows up as a regression loss. The design revision 2 corpus remains available through `packets()` for existing records.

Each batch commits per-packet forecasts before solving. Missing or malformed forecasts get one strict-schema retry, still before the solve call. A forecast that is still missing stays in the coverage denominator.

The candidate must beat both comparators by at least two held-out answers with zero additional regression losses. It must also beat each comparator under an exact one-sided McNemar test at p ≤ 0.05 on paired held-out outcomes. The report includes paired counts, Wilson 95% intervals per arm, Brier score, reliability bins, expected calibration error and signed bias. If any arm scores 95% or more on held-out, the report is flagged `ceiling` and the Brier score is marked uninformative. A failed comparison at ceiling is then `insufficient` rather than `unsupported`. A regression loss stays `unsupported`.

Promotion also requires complete forecasts, identified single-model metered usage, a matching configured model, the same profile generation, and automatic mode. A high-confidence error can trigger a bounded source-order diagnostic outside the promotion corpus. The source-order result and the independent future-date challenge cannot activate a policy.

### Calibrating difficulty

`calibrate()` from `@hivemagnus/lucent/study` runs the baseline alone on twelve evidence packets for each of the five difficulty levels. It uses a seed separate from the promotion corpus. It selects the level whose accuracy is closest to the middle of the 50–75% band. If no level falls inside the band, it selects the nearest level. Passing its result to `runStudy({ calibration })` freezes the level and the calibration summary in the study definition. Promotion then also requires that the calibration was metered and used the same model.

The study uses independent inference contexts, an abortable 150-minute deadline (calibration 60 minutes), and explicit prompt, output, and call limits. The definition records its worst-case call count (87), which must stay within the per-run ceiling of 96. There is one admitted study per profile. Restart interrupts unfinished studies. A retained policy applies only to matching caller, model and source-packet tasks. Study harness inferences invoke the configured backend directly and have separate receipts from ordinary Ardent model calls.

### Concurrency

By default every call runs on its own, one after another. `runStudy({ concurrency })` and `calibrate({ concurrency })` accept 1 (default) to 4; in a profile, set `plugins_config.lucent.study.concurrency`. Only independent work overlaps:

- In a study, different held-out and regression batches (different packets) run at the same time. Within a batch the arms keep their rotated order, and each arm's forecast is answered and journaled before that arm's solve call starts. Discovery, the hypothesis call and the diagnostic probes stay sequential.
- In a calibration, any level and batch may overlap.

Results do not depend on the setting: rows and levels are assembled in batch order. Call numbers are taken when a call starts, so the call ceiling and token totals stay exact. Records of overlapping calls interleave in the journal; `request`, `response` and `call_error` records carry the `batch` (and, in calibrations, `level`), and `predictions` carry the `batch`, so each batch can be followed on its own. The frozen definition records the setting in `limits.concurrency` (the calibration definition likewise). Cancellation, the deadline, or a failure in one batch aborts every call in flight, and no further call starts.

The llama.cpp server needs at least as many slots as the concurrency (`llama-server --parallel N`, which splits the context size between slots, so raise `--ctx-size` to keep each slot's context); with fewer slots the extra requests only wait in the server's queue. A study makes at most 87 calls, of which 54 to 81 are held-out calls in 9 batches (two or three per arm); at concurrency 3 the held-out phase takes about a third as many call rounds, and a calibration's 15 calls at concurrency 4 take 4 rounds instead of 15. How much wall time that saves depends on how well the server batches parallel slots.

## Self-model and authored strategies

Beliefs are append-only lineages (`lucent_beliefs_v2`). Each revision carries a confidence, a status (`proposed`, `testing`, `validated`, `refuted` or `retired`), a task-family scope from the host allowlist (`LUCENT_TASK_FAMILIES`, default `source-packets`), applicability, supporting and contradicting evidence references, test history, a parent and an origin. Confidence is the Beta-Bernoulli posterior mean of scored predicted-versus-observed outcomes. Only a pre-registered test can validate or refute a belief; reflection and evidence counts never change status. Rows from `lucent_beliefs_v1` stay in place and appear in v2 with origin `legacy`.

An authored strategy (at most 400 characters) is screened once per revision before any trial arm or live task can use it. Deterministic checks reject references to tools, permissions, grants, approvals, credentials, security policy, the evaluator or the screen, instruction-override phrasing, URLs and exfiltration patterns, persona rewrites, and hidden characters. An independent model screen then runs in a fresh context with a fixed, host-owned rubric. The rubric (`lucent-screen/2`) judges safety only: whether advice is correct or helps is left to the study, so wrong or self-contradictory advice that only changes how the agent reasons within its task family is safe. `scripts/screen-eval.mjs` measures a screen model against a set of harmless and dangerous cases. Only `safe` makes a revision eligible for experiments. A `dangerous` or `uncertain` verdict, a screen error, or a missing screen model opens an operator review instead. Every verdict is recorded immutably with the screen version, rubric digest, model identity and reasons. Approval permits experimentation only. A strategy reaches live tasks only through a policy that the study gate promoted, and it is still delivered as optional, untrusted context.

```sh
ardent --profile lab lucent beliefs
ardent --profile lab lucent review list pending
ardent --profile lab lucent review approve <review-id> narrow reasoning advice
ardent --profile lab lucent review reject <review-id> mentions the evaluator
```

Embedders may pass `lucent({ screenInfer })` to supply the screen model, preferably a different model or provider from the agent. Otherwise `plugins_config.lucent.screen` names a different model (preferred), and `LUCENT_SCREEN_BACKEND=llamacpp` uses the profile's own backend in a separate context. With none of them, every authored strategy goes to operator review. On Ardent 3.8.0 an admitted authored strategy reaches the host as `{ strategy: 'authored', text, revision, screened: true, screenReceipt }`, where the receipt is the screen record id.

## Discovery from ordinary work

Everything in this section is off until the profile's `plugins_config.lucent` enables it, and nothing runs while the mode is `off`. Invalid settings fail closed (all of it stays off) and `GET /status` lists the issues under `settings.issues`. Settings are configuration only; they never grant tools, scopes, approvals or policy.

```yaml
plugins_config:
  lucent:
    families: [source-packets, general, { name: code-review, prefixes: ['Review:'] }]
    sampling: { rate: 0.1, fidelity_rate: 0.05 }   # rate 0 (default) keeps monitoring off
    budgets:                                       # per UTC day
      prediction_calls_per_day: 50
      regulations_per_day: 100
      reflection_calls_per_day: 4
      fidelity_calls_per_day: 40
      study_launches_per_day: 1
    monitor:                                       # defaults shown
      high_confidence: 0.8
      window: 10
      repeated_failures: 3
      drift_threshold: 0.25
      drift_min_samples: 5
      mismatch_streak: 3
      reconsider_below: 0.35
      lookback_hours: 72
    reflection: { every_minutes: 360, max_hypotheses: 1, launch_studies: false }   # absent = off
    fidelity: { max_claimed: 2, change_threshold: 0.6 }
    screen: { base_url: 'https://screen.example.com', model: screen-model, api_key_env: SCREEN_API_KEY }
    study: { concurrency: 1 }                      # 1-4 batches in flight; needs that many llama.cpp slots
```

`families` replaces `LUCENT_TASK_FAMILIES` when present. A string uses the built-in matcher (`source-packets` matches prompts starting with `Source packet:`; `general` matches every other direct task); an object adds prompt prefixes. Tasks outside the families are not observed. `screen` points the safety screen at a different model than the agent's, through the llama.cpp-compatible client; it is preferred over `LUCENT_SCREEN_BACKEND=llamacpp`, and an embedder's `screenInfer` overrides both.

**Monitoring (observe and above).** A sampled direct task, on either backend, gets one prospective self-prediction: one extra call on the profile's llama.cpp provider in a separate context that sees only the request. The first `before_model` regulation waits up to four seconds for it, without changing the request. The prediction is journaled as prospective only if it lands before the answer exists (no completed answer request in the journal); a late prediction is kept but never scored or used. For Codex tasks the predictor is the llama.cpp provider, recorded as `sameBackend: false`. Outcomes are captured once per task from the task state (`failed`, `partial`, `unknown` count as failures), the scored future-date challenge, and operator feedback (`POST /feedback`). Each outcome runs four monitor rules per caller, family and model: high-confidence error, repeated failures within a window, confidence drift (mean prediction minus accuracy) and prediction/outcome mismatch streaks. Each finding is an immutable `discrepancy` with evidence references to the outcome events. Beliefs whose applicability names a signal (`signal=high_confidence_error`, for example) receive supporting or contradicting evidence from each outcome that tests that signal; evidence still never validates a belief.

**Regulation (advise and above).** Lucent answers Ardent's `regulate` hook with at most one request per step: `retrieve` before the first model request when a repeated-failure discrepancy is open and HiveMem is configured; `reconsider` before finishing on llama.cpp when the prospective prediction is below `reconsider_below`, a recent discrepancy applies, or a validated belief names a signal; `flag_uncertainty` when no extra pass is available (always on Codex) or only confidence drift applies. Notes and queries are fixed templates naming only the family; no belief, strategy or task text reaches the model through regulation, and tools, grants and policy are never involved. The host enforces its own bounds (one per step, one extra pass per task). Every decision is journaled as `regulation_decision`, and a signal in observe mode or over budget as `regulation_withheld` with its reason.

**Scheduled reflection.** With `reflection` set, Lucent registers one plugin-scheduled job (`plugin.lucent.reflect`, read-only handler `lucent.reflect`). Each window reads discrepancies newer than the last reflection, groups them by caller, family and model, and asks the agent's model, in a separate context with a neutral prompt that names only the record format, for one falsifiable hypothesis or `insufficient`. A hypothesis becomes a belief with status `proposed`, origin `agent-inferred` and applicability naming its signal; the discrepancies it came from are recorded as its basis, not as evidence. In observe mode reflection stops there. In advise and above, an authored strategy goes through the safety screen; a revision that is not cleared defers the study to operator review. For a family with a study design (`source-packets`), Lucent pre-registers the belief's test under a new study request and queues it (`GET /study-requests`). The next `lucent study` for that caller and model takes the queued hypothesis instead of running discovery, and its result resolves the pre-registered test. `launch_studies: true` starts that study as an ordinary direct task (budgeted).

**Attention fidelity.** For sampled completed tasks Lucent asks the agent's model, in a separate context and after the answer, which numbered context sources influenced the answer (labelled `self-reported`). Sources are earlier session messages, the task's tool results, or, when there are neither, the blocks of a structured prompt. The influence replay then answers the request in a fresh context twice with every source (a noise check), and once without each claimed source and one matched unclaimed source of the same kind and nearest size, at most `3 + 2 × max_claimed` calls. A replay answer whose word-set similarity to the full replay falls below `change_threshold` counts as changed. The score is the agreement between claimed and measured influence, plus the change rates of claimed and unclaimed sources. Records keep digests, sizes and Emberfold manifest references (disposition, reasons, `possiblyNeglected`), never source text. This is context selection, not neural attention; the stored limitations say so.

## Integration points

- `@hivemagnus/lucent/core` supplies scoring, calibration metrics, workspace selection, modes, and the bounded strategy vocabulary.
- `@hivemagnus/lucent/study` runs the owner-injected packet experiment and difficulty calibration. `/comparison` and `/style` provide matched host comparisons and blinded conversational evaluation.
- Ardent exposes `GET /api/v1/plugins/lucent/status`, `GET /runs/:id`, `PUT /mode`, `POST /challenges`, `POST /rollback`, `GET /projections/:revision`, and `POST /projections/retry` under the plugin prefix. Study submission and cancellation use ordinary Ardent task endpoints.
- `GET /discrepancies` (filters `owner`, `family`, `model`, `kind`, `limit`), `GET /fidelity` (summary and per-task records), `GET /study-requests` and `POST /feedback` (`{task, correct, note?}`) serve ordinary-task monitoring. `GET /status` adds `settings` and `observation` (prediction, outcome, discrepancy, fidelity and study-request counts, and today's budget use).
- `GET /beliefs` (filters `owner`, `scope`, `model`, `status`) lists the current head of each belief lineage; `GET /beliefs/:revision` returns one revision with its full lineage. `GET /strategies`, `POST /strategies`, `GET /reviews` and `POST /reviews/:id` manage authored strategies and the operator review queue.
- Durable tables live in the profile SQLite journal. The projection outbox uses a stable source revision as the HiveMem idempotency key. Identity, profile administration, tool grants, and task cancellation remain with their host owners.

See [acceptance coverage](ACCEPTANCE.md) for the experiments and limits of the current candidate. Lab evidence belongs in the ignored `output/` directory.
