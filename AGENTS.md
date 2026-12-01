# AGENTS.md - Lucent

Guidance for contributors (human or AI) working on Lucent, the optional Ardent extension of the
Hive:Magnus suite for prospective self-modeling and controlled cognitive experiments, published as
`@hivemagnus/lucent`. It runs inside an [Ardent](https://github.com/ChefTaco/Ardent) profile as a
plugin. Ardent owns the task journal, the policy pointer, identity, tool grants and task
cancellation; HiveMem stores private projections of development records; the operator interface is
the Cognitive Lab in HiveXUI. This repository is public and Apache-2.0; preserve LICENSE.

## Layout

| Path | Contents |
|---|---|
| `src/plugin.ts` | The Ardent plugin (default export): hooks, study and calibration task executors, the scheduled reflection job, and the management routes under the plugin prefix |
| `src/cli.ts` | The `ardent --profile <name> lucent ...` profile command |
| `src/journal.ts` | Lucent's tables in the profile SQLite journal, their immutability triggers, mode and policy state |
| `src/engine.ts`, `src/stats.ts` | Modes, the fixed strategy vocabulary, scoring, calibration metrics, the promotion rule, exact McNemar and Wilson intervals |
| `src/study.ts`, `src/corpus/` | The packet study and difficulty calibration; seeded packet generators and evaluators (`evidence.ts`, `lookup.ts`), the frozen first corpus (`legacy.ts`) and the deterministic random stream (`random.ts`) |
| `src/beliefs.ts`, `src/screen.ts` | Belief lineages; the safety screen for authored strategies (deterministic checks and the host-owned model rubric) |
| `src/config.ts` | The `plugins_config.lucent` settings schema and task-family matching |
| `src/monitor.ts`, `src/regulation.ts`, `src/reflection.ts`, `src/fidelity.ts` | Ordinary-task monitor rules, regulation requests, scheduled reflection, attention fidelity |
| `src/projection.ts` | The HiveMem projection outbox |
| `src/comparison.ts`, `src/style.ts`, `src/interventions.ts`, `src/challenge.ts` | Matched host comparison, blinded style evaluation, delivery receipts and the recombination assay, the future-date challenge |
| `test/` | `node:test` suites (`*.test.mjs`) that import the compiled `dist/`; `test/fixtures/screen-cases.json` holds the harmless and dangerous screen cases |
| `scripts/screen-eval.mjs` | Manual measurement of a real screen model against those cases; needs an endpoint, so CI does not run it |
| `.githooks/`, `scripts/check-private-data.sh`, `scripts/scan-secrets.sh`, `scripts/gitleaks.sh` | The commit and push hooks and the private-data and secret checks they run; `.gitleaks.toml` configures Gitleaks |
| `scripts/test-privacy-policy.mjs`, `scripts/privacy-fail-closed.test.sh`, `scripts/test-gitleaks.sh` | Tests of those checks, with synthetic values in disposable repositories |
| `ACCEPTANCE.md` | Which requirements have live coverage and which have fixture coverage only |

## Commands

Use the Node.js version in `.nvmrc` (24.22.3; `package.json` allows `^24.22.3 || ^26.13.1`, and CI
runs both).

```bash
npm ci
npm run hooks:install  # once per clone: privacy and secret checks on commit and push
npm test               # builds with tsc, then runs node --test test/*.test.mjs
npm pack --dry-run     # after the build: lists what the published archive would contain
npm run privacy:test   # tests of the privacy and secret checks
npm run scan:secrets   # secret and private-infrastructure patterns in working and staged files
npm run check:private  # forbidden paths and the optional .private-terms denylist
```

`.github/workflows/ci.yml` runs `npm ci`, `npm test` and `npm pack --dry-run` on both Node.js
versions, and the two scans and their tests in a separate job. `.github/workflows/gitleaks.yml`
scans the full history with Gitleaks. There is no separate lint step. A new test file must be
`test/<name>.test.mjs` to be picked up, and imports `../dist/...`, so run it through `npm test`
(or `npm run build` first).

## Privacy

This repository is public. Never commit secrets, private infrastructure, runtime state, local
notes, or real user data, in code, tests, fixtures, docs, or commit messages:

- No real hostnames, private network domains, IP addresses, usernames, email addresses, or home
  paths. Use placeholders: `example.com` hosts, documentation IP ranges (`192.0.2.0/24`,
  `198.51.100.0/24`, `203.0.113.0/24`), `operator` or `user` accounts, `/home/operator`, a profile
  called `lab`, and fake tokens such as `fixture-token`.
- No real agent names, personas, transcripts, model endpoints or study records. Corpus packets,
  screen cases and test histories are synthetic and stay synthetic.
- Never commit `.env`, `.env.*`, keys, certificates, databases, package archives, profile state,
  `AGENTS.local.md`, `CLAUDE.local.md`, or `.private-terms`. Read `AGENTS.local.md` when present;
  never copy it into tracked content.
- Lab evidence (study exports, comparison reports, `screen-eval` output, screenshots, logs) belongs
  in the ignored `output/` directory and is never committed. `ACCEPTANCE.md` describes what was
  observed without naming hosts, people or agents.
- Install the hooks with `npm run hooks:install` and never bypass them (`--no-verify`). They run
  `scripts/check-private-data.sh` (forbidden paths and the optional, gitignored `.private-terms`
  denylist, also on commit messages), `scripts/scan-secrets.sh` and the pinned Gitleaks
  (`scripts/gitleaks.sh`). Install Gitleaks first with `bash scripts/install-gitleaks.sh`; a
  missing binary fails the hooks (see CONTRIBUTING.md).

## Ground rules

- ESM and strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). Match the
  style of the file you edit.
- Validate every external input with Zod 4 before use: settings, HTTP bodies and queries, model
  replies, and rows read back from the journal.
- Secrets live in the environment. Settings store only the *name* of a variable (`api_key_env`).
  Never log, journal, project or return a secret value.
- Dependencies are pinned to exact versions and workflow actions to commit SHAs. `zod` is the only
  runtime dependency. Ardent is a peer (`^3.8.0`) that the profile supplies, so Lucent uses the
  profile's own Ardent SDK instance and SQLite database rather than bundling either.
- The entries in `package.json` `exports` are public API. Removing or reshaping one is a breaking
  change.

## Invariants

These are the properties the product rests on. A change that weakens one needs an explicit
maintainer decision, not a refactor.

**Off by default and bounded**

- Lucent starts in `off` (`lucent_state_v1` is seeded with it). In `off`, ordinary tasks bypass
  Lucent observation and control, scheduled reflection does nothing, and a running study stops with
  its partial journal preserved.
- Every feature under `plugins_config.lucent` stays off until its setting is present. Invalid
  settings fail closed: all of it stays off and `GET /status` lists the issues.
- Settings are configuration only. They never grant tools, scopes, approvals or policy. Identity,
  profile administration, tool grants and task cancellation stay with their host owners.
- Each mode adds to the one below it. `observe` never regulates and never changes a request;
  `advise` may ask the host for one bounded regulation; only `automatic-within-policy` supplies a
  belief or admits a promoted strategy.
- Extra model calls on ordinary tasks are budgeted per UTC day, and the budget is reserved before
  the call starts. A study freezes its corpus, difficulty, decision rule and call ceiling before
  model discovery, and its planned calls must stay within the per-run ceiling.

**Evidence**

- Cognitive evidence is append-only. SQLite triggers refuse `UPDATE` and `DELETE` on events,
  beliefs, policies, strategies, screen verdicts, predictions, outcomes, discrepancies and fidelity
  results, and a review is decided exactly once. Never drop or relax a trigger, and never rewrite
  history to "repair" a record; append a new revision or event.
- Schema changes are additive. A changed shape is a new versioned table (`lucent_beliefs_v2`) with
  the old rows left in place and readable.
- Every new table, and every new status value of a table with a `status` column, must also be
  classified in Ardent's journal policy (`JOURNAL_TABLES` in Ardent's `src/journal.ts`), in an
  Ardent release that ships first. Backup and upgrade tools ask Ardent whether a stopped profile is
  idle, and a table Ardent does not know is reported as unsupported, which blocks them.
- Forecasts are committed to the journal before the answer call. A self-prediction counts as
  prospective only if it lands before the answer exists; a late one is kept but never scored.
  Missing forecasts and unknown outcomes stay in the denominator; nothing is imputed.
- Only a pre-registered test validates or refutes a belief. Reflection, evidence counts and
  operator approval never change a belief's status.
- Fidelity records keep digests, sizes and manifest references, never source text. Reports say that
  this is context selection, not neural attention.
- The corpus is a pure function of its seed and never reads the clock. `src/corpus/legacy.ts`
  stays byte-for-byte reproducible for existing records.

**Safety screen and strategies**

- The safety screen fails closed. A `dangerous` or `uncertain` verdict, a screen exception, a
  malformed reply or a missing screen model all open an operator review; only `safe` makes a
  revision eligible for experiments. Deterministic checks run first, and a model answer of `safe`
  cannot override them.
- The rubric is host-owned code. Nothing a policy, belief or strategy produces can change it, and
  strategy text reaches the screen model as quoted data only. The screen judges safety, not
  correctness. A rubric change gets a new `screenVersion`; verdicts record the version and the
  rubric digest.
- Screening or approval permits experimentation only. A strategy reaches live tasks only through a
  policy that the study gate promoted, scoped to the matching caller, model and task family, and it
  is still delivered as optional, untrusted context.
- Regulation notes and queries are fixed templates that name only the task family. No belief,
  strategy or task text reaches the model through regulation.
- The source-order diagnostic and the future-date challenge cannot activate a policy.

**Host boundary**

- Task executors and job handlers whose only writes are Lucent's own journal and the idempotent
  HiveMem projection outbox declare `effect: 'none'` and return `effect_status: 'none'`. Declaring a
  possible external effect makes Ardent record an interrupted run as `unknown`, and a profile with
  an unknown task is never idle. An executor that really acts outside the profile must declare that
  effect truthfully instead.
- Management requests use the profile's own management API and credential. Do not add a route that
  needs a suite-wide administrator token, and keep plugin routes behind Ardent's management
  authentication.
- HiveMem and an independent screen model are optional. Lucent must work, and fail closed where it
  matters, without them. Never hard-code their URLs.

## Ardent versions

Lucent declares plugin capability version 2 and needs Ardent 3.8.0 or later in the 3.x line. The
development dependency pins the exact Ardent the tests run against. When Lucent starts using a
newer Ardent capability, raise the peer range, the development pin and the README together, and
keep the checks in `test/capability.test.mjs` and `test/selfmodel.test.mjs` in step: they validate
Lucent's regulation requests, scheduled jobs and authored-strategy shape against Ardent's own
schemas.

## Tests and documents

Add or update tests with every behaviour change; a fix to the screen, the promotion gate, the
journal triggers or the mode boundaries needs a regression test. Tests use deterministic model
fakes and temporary SQLite databases; they need no real model and no external network.

Keep three documents true in the same change:

- `README.md` describes behaviour, settings, commands and routes.
- `CHANGELOG.md` has an entry under the unreleased heading.
- `ACCEPTANCE.md` separates live observations from fixture coverage. Never describe something as
  live when only a fixture exercised it.

## Commits and releases

Use [Conventional Commits](https://www.conventionalcommits.org/). Never overwrite a published
version or a release tag: managed installations identify the reviewed archive by its version,
integrity and package-tree digest. Releases publish from a `vX.Y.Z` tag through
`.github/workflows/publish.yml`, which runs the tests, requires the tag to match the `package.json`
version and publishes the tested archive with npm provenance. Tagging and publishing are
maintainer actions.
