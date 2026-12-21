---
name: triage-checks
description: Diagnose failures in local Connecta checks, Chromium snapshots, timeouts and pnpm audits.
---

# Triage local Connecta checks

Run the failed command locally and inspect its first failure. Check `uptime`
before blaming a timeout on a code change. For npm publication failures, see
the [release skill](../release/SKILL.md).

- **Visual mismatch.** Compare the actual, expected and diff images in
  `test-results/`. Follow the [Linux snapshot guide](../../../test/browser/README.md).
- **Chromium install.** Run `pnpm run test:browser:install --with-deps` on Linux.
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
  or the Eve helper's graph blocks the local release check.
  Fix it in its own PR that moves the dependency, then rebase.
- **Development graph audit.** Development advisories are informational. An advisory means filing an issue, not rerunning; a timeout, skip
  or error confirms nothing. Clear an advisory with the first of these that
  works: move the lockfile, take the smallest tool release that fixes it, or
  add a scoped `overrides` entry in `pnpm-workspace.yaml` naming the dependent
  (`miniflare>ws`). Drop the override once the dependent's own release resolves
  a patched version.
