# Contributing to Lucent

Bug reports, documentation fixes and pull requests are welcome.

## Getting set up

```bash
npm ci      # Node.js from .nvmrc (24.22.3+ or 26.13.1+)
npm test    # builds with tsc, then runs the node:test suites against dist/
```

Lucent is a single npm package, `@hivemagnus/lucent`: a plugin that runs inside an
[Ardent](https://github.com/ChefTaco/Ardent) profile. The tests need no model, network or running
Ardent; they drive the plugin with deterministic fakes. The README's
[Local installation](README.md#local-installation) section shows how to try a local build in a
profile.

## Before opening a pull request

Run the same gates that CI runs:

```bash
npm ci
npm test
npm pack --dry-run
```

- Keep TypeScript strict and follow the style of the surrounding code. See [AGENTS.md](AGENTS.md)
  for the layout and for the invariants a change must not break: Lucent starts in `off`, settings
  never grant anything, the safety screen fails closed, and cognitive evidence is append-only.
- Add or update tests for behaviour changes; security fixes need a regression test. A new test
  file is `test/<name>.test.mjs` and imports from `../dist/`.
- Update `README.md` and `CHANGELOG.md` with the change. If it affects what a requirement in
  `ACCEPTANCE.md` covers, update that row, and keep live observations apart from fixture coverage.
- A new SQLite table, or a new status value of an existing one, also needs a classification in
  Ardent's journal policy before it can ship. Say so in the pull request.
- Never commit `.env` files, keys, certificates, databases, package archives, or details of
  private infrastructure (real hostnames, IPs, usernames, home paths, agent names, transcripts).
  Lab evidence stays in the ignored `output/` directory. This repository has no git hooks, so check
  the staged diff yourself. See [AGENTS.md](AGENTS.md) for the full rules, which apply to people
  and AI agents alike.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`,
`chore:` and so on), with an optional scope such as `fix(screen): ...`.

## Reporting bugs and requesting features

Open a GitHub issue. For security issues, follow [SECURITY.md](SECURITY.md) and do **not** open a
public issue. Everyone taking part is expected to follow the
[Code of Conduct](CODE_OF_CONDUCT.md).

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
