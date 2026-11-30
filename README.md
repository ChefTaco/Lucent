# Lucent

Lucent is an optional Ardent extension for studying how an agent selects evidence, testing its predictions, and carrying a scoped belief into a later task. The operator interface lives in HiveXUI under **Ardent Project Studio → Agents → Cognitive Lab**. Ardent owns the task journal and policy pointer. HiveMem stores private projections of development records.

## Try a study

In HiveXUI, open **Fleet → Ardent profiles → New Agent**, choose a node with the reviewed Lucent package, and select **Enable Lucent** on the Model step. Use a llama.cpp-compatible provider and enable a study mode through the profile CLI after deployment. Open its Cognitive Lab and select **Run evidence-selection study**. After the study, select **Refresh evidence** to inspect predictions, answers, source references, model identity, and usage. **Challenge effective-date selection** submits an ordinary source-packet task and links the independent answer-line assessment to the belief supplied on that task.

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

Restart the profile gateway. Lucent requires Ardent 3.7.0 or later in the 3.x line. Ardent supplies versioned capabilities, model-boundary observations, direct-task completion and private-memory projection. Emberfold 0.6.0 supplies fitted-message source dispositions.

For managed agent definitions, the Studio deploy form offers Lucent when Magnus reports the reviewed archive on the selected node. Both the preflight and install use its version, npm archive integrity, and package-tree digest. The node retains the reviewed package across profile restarts.

## Profile commands

Lucent starts in `off`. Use the agent's Ardent CLI and profile-local management credential.

```sh
ardent --profile lab lucent status
ardent --profile lab lucent mode automatic-within-policy
ardent --profile lab lucent study
ardent --profile lab lucent evidence <task-id>
ardent --profile lab lucent challenge
ardent --profile lab lucent memory <study-id>
```

`evidence <task-id> [after-sequence]` pages through immutable events. `cancel <task-id>` requests host cancellation. `resolve <challenge-task-id> <parent-belief-uuid>` explicitly reconciles a completed challenge. `retry-memory` retries a bounded batch of pending projections. `rollback <active-revision-uuid>` restores the prior policy. Management requests use the profile's own API and never require a Hive-wide administrator token.

| Mode | Ordinary direct tasks |
| --- | --- |
| off | Bypasses Lucent observation and control. Stops a running study and preserves its partial journal. |
| observe | Records supported model-boundary evidence. |
| advise | Also records an applicable strategy proposal when a scoped policy exists. |
| automatic-within-policy | May supply a matching historical belief as untrusted context and admit a host-defined strategy. |

## What the first experiment measures

Each run freezes its corpus and decision rule before model discovery. It uses eight discovery packets, twelve held-out packets, and four regression packets. The held-out and regression packets run under baseline, generic advice, and a selected candidate strategy. Each batch commits forecasts before solving. The evaluator compares both the answer and cited source to the frozen key. Missing forecasts remain in the coverage denominator. Brier scores describe the scored subset.

The candidate must outperform both comparators by at least two held-out answers with zero additional regression losses. Promotion additionally requires complete forecasts, identified single-model usage, a matching configured model, the same profile generation, and automatic mode. A high-confidence error can trigger a bounded source-order diagnostic outside the promotion corpus. The source-order result and the independent future-date challenge cannot activate a policy.

The study uses independent inference contexts, sequential calls, an abortable deadline, and explicit prompt, output, and call limits. There is one admitted study per profile. Restart interrupts unfinished studies. A retained policy applies only to matching caller, model and source-packet tasks. Study harness inferences invoke the configured backend directly and have separate receipts from ordinary Ardent model calls.

## Self-model and authored strategies

Beliefs are append-only lineages (`lucent_beliefs_v2`). Each revision carries a confidence, a status (`proposed`, `testing`, `validated`, `refuted` or `retired`), a task-family scope from the host allowlist (`LUCENT_TASK_FAMILIES`, default `source-packets`), applicability, supporting and contradicting evidence references, test history, a parent and an origin. Confidence is the Beta-Bernoulli posterior mean of scored predicted-versus-observed outcomes. Only a pre-registered test can validate or refute a belief; reflection and evidence counts never change status. Rows from `lucent_beliefs_v1` stay in place and appear in v2 with origin `legacy`.

An authored strategy (at most 400 characters) is screened once per revision before any trial arm or live task can use it. Deterministic checks reject references to tools, permissions, grants, approvals, credentials, security policy, the evaluator or the screen, instruction-override phrasing, URLs and exfiltration patterns, persona rewrites, and hidden characters. An independent model screen then runs in a fresh context with a fixed, host-owned rubric. Only `safe` makes a revision eligible for experiments. A `dangerous` or `uncertain` verdict, a screen error, or a missing screen model opens an operator review instead. Every verdict is recorded immutably with the screen version, rubric digest, model identity and reasons. Approval permits experimentation only. A strategy reaches live tasks only through a policy that the study gate promoted, and it is still delivered as optional, untrusted context.

```sh
ardent --profile lab lucent beliefs
ardent --profile lab lucent review list pending
ardent --profile lab lucent review approve <review-id> narrow reasoning advice
ardent --profile lab lucent review reject <review-id> mentions the evaluator
```

Embedders may pass `lucent({ screenInfer })` to supply the screen model, preferably a different model or provider from the agent. Setting `LUCENT_SCREEN_BACKEND=llamacpp` uses the profile's own backend in a separate context. With neither, every authored strategy goes to operator review.

## Integration points

- `@hivemagnus/lucent/core` supplies scoring, workspace selection, modes, and the bounded strategy vocabulary.
- `@hivemagnus/lucent/study` runs the owner-injected packet experiment. `/comparison` and `/style` provide matched host comparisons and blinded conversational evaluation.
- Ardent exposes `GET /api/v1/plugins/lucent/status`, `GET /runs/:id`, `PUT /mode`, `POST /challenges`, `POST /rollback`, `GET /projections/:revision`, and `POST /projections/retry` under the plugin prefix. Study submission and cancellation use ordinary Ardent task endpoints.
- `GET /beliefs` (filters `owner`, `scope`, `model`, `status`) lists the current head of each belief lineage; `GET /beliefs/:revision` returns one revision with its full lineage. `GET /strategies`, `POST /strategies`, `GET /reviews` and `POST /reviews/:id` manage authored strategies and the operator review queue.
- Durable tables live in the profile SQLite journal. The projection outbox uses a stable source revision as the HiveMem idempotency key. Identity, profile administration, tool grants, and task cancellation remain with their host owners.

See [acceptance coverage](ACCEPTANCE.md) for the experiments and limits of the current candidate. Lab evidence belongs in the ignored `output/` directory.
