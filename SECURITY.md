# Security Policy

## Supported versions

Security fixes are released for the latest `0.x` version of `@hivemagnus/lucent`.

## Reporting a vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Report them privately through
[GitHub private vulnerability reporting](https://github.com/ChefTaco/Lucent/security/advisories/new).
Please include:

- the affected version or commit
- steps to reproduce, or a proof of concept
- the impact you expect

You should get an acknowledgement within a few days. Once a fix is available, a GitHub security
advisory will credit you unless you ask not to be named.

Reports of particular interest: an authored strategy that reaches a trial arm or a live task
without a `safe` screen verdict or an operator approval, a setting or model output that grants
tools, scopes, approvals or policy, a way to rewrite or delete cognitive evidence, and Lucent
acting on ordinary tasks while its mode is `off`.

## Hardening notes for operators

- Lucent starts in `off`. Raise the mode per profile and only as far as you need; `observe` never
  changes a request.
- Configure an independent screen model (`plugins_config.lucent.screen`), preferably a different
  model or provider from the agent. Without one, every authored strategy waits for operator review.
- Read an authored strategy before approving it. Approval permits experiments only; a strategy
  reaches live tasks only through a policy the study gate promoted.
- Store the screen model's key in the environment. Settings hold only the variable name
  (`api_key_env`).
- Lucent's routes sit behind the profile's Ardent management API. Keep that API on loopback or a
  private network, and its credential private to the profile.
- Lucent's records live in the profile's SQLite journal. Keep the profile's state directory
  readable only by the profile owner, and treat study exports and comparison reports as private.
- Install the reviewed package archive on managed nodes; the installer checks its version,
  integrity and package-tree digest.
