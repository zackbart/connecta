---
name: triage-ci
description: Diagnose a red connecta CI run - read the aggregate check gate, recognize known flakes (Chromium/apt install, load-induced timeouts, pnpm audit advisories), and rerun the right thing in isolation. Use for CI check failures and Publish workflow diagnosis.
---

# Triage connecta CI

Inspect the newest head's run, and every matrix leg in it: the `check` gate
fails on a missing, duplicated, cancelled or skipped leg even when GitHub rolls
the matrix up as success. Use the connected GitHub PR, check and workflow tools
first; fall back to `gh pr checks <pr>` and `gh run view <run-id> --log-failed`.
Rerun one job by its database ID (`gh run rerun <run-id> --job <id>`) and keep
`--failed` for the whole failed set. Other agents share local machines; check
`uptime` before blaming a local timeout on your change.

## Known failure shapes

- **Visual mismatch.** Visual tests never retry. Download the
  `playwright-report` artifact and compare the `*-actual.png`, `*-expected.png`
  and `*-diff.png` files. An intentional change needs reviewed Linux Chromium
  baselines; follow [operator-tests](../../../documentation/operator-tests.md).
- **Chromium install.** Read the failing sub-step of the
  [install-chromium action](../../../.github/actions/install-chromium/action.yml)
  before rerunning the job. For a failed Publish, rerun publish.yml with
  `workflow_dispatch` and the existing tag; see the [release skill](../release/SKILL.md).
- **Load-induced timeouts.** Admission deadlines, QuickJS executor tests,
  `drift-check` and provider budget tests can hit 5 s timeouts on a busy
  machine. Rerun the case alone before believing it:
  `pnpm exec vitest run --project node test/<file>.test.ts -t "<title>" --maxWorkers=1`
  (`--project workers` for a Workers failure), and report the flake with the
  isolated pass. Give incidental deadlines headroom or inject the failure after
  dispatch; give static scans, type checking and child processes generous
  budgets; keep asserted deadlines on a controllable clock. Never relax a
  correctness or performance assertion to hide a failure.
- **Authentication-admission collections.** `test/auth-admission-binding.test.ts`
  needs `--expose-gc` in workerd; `workerd runs without --expose-gc` means the
  flag was lost from `vitest.config.ts`. `Forced collections never finalized the
  expected sentinels` points at the fixture or the runtime first; `never
  released the cancelled charges` can be real retention in
  `src/auth-admission.ts`. Investigate both before rerunning, and confirm the
  target case actually ran.
- **Required audit.** A moderate-or-higher advisory in core's production graph
  or the Eve helper's graph blocks `check` and publishing, nightly included.
  Fix it in its own PR that moves the dependency, then rebase.
- **Development graph audit.** A warning annotation in a green `audit` job does
  not block. An advisory means filing an issue, not rerunning; a timeout, skip
  or error confirms nothing. Clear an advisory with the first of these that
  works: move the lockfile, take the smallest tool release that fixes it, or
  add a scoped `overrides` entry in `pnpm-workspace.yaml` naming the dependent
  (`miniflare>ws`). Drop the override once the dependent's own release resolves
  a patched version.
