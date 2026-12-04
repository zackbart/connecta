---
name: triage-ci
description: Diagnose a red connecta CI run - read the aggregate check gate, recognize known flakes (Chromium/apt install, load-induced timeouts, pnpm audit advisories), and rerun the right thing in isolation. Use for CI check failures and Publish workflow diagnosis.
---

# Triage connecta CI

## Read the gate

Read [AGENTS.md's verification policy](../../../AGENTS.md#verification) for
CI jobs, the aggregate gate and advisory workflows. Inspect the newest head's
run; [ci.yml](../../../.github/workflows/ci.yml) is the executable definition.

`build` has `static` and `package` matrix legs; `node` has shards `1` and `2`.
Inspect every leg. `check` requires all seven job results and uses the Actions
jobs API for the current run to require exactly one completed success in each
expected matrix leg's latest attempt, including when only failures are rerun. Missing, duplicated, cancelled, failed or skipped
legs fail even if GitHub rolls the matrix up as success. An API/auth failure
also fails closed after its rereads, and the step prints each job's state; only the gate receives `actions: read`. Run `pnpm run check:node-shards` for missing/duplicate membership.

Start with available connected GitHub PR/check and workflow tools to select the
run and inspect failed job logs. As a fallback, use `gh pr checks <pr>`, then
`gh run view <run-id> --log-failed`.

## Known failure shapes

- **Visual mismatch.** The `visual` project fails on the first attempt; a retry
  would repeat the same pixels. Download the artifact with connected workflow tools (or
  `gh run download <run-id> --name playwright-report`) and compare the `*-actual.png`,
  `*-expected.png` and `*-diff.png` files. Intentional changes need reviewed
  Linux Chromium baselines. Follow the baseline update procedure in
  [documentation/operator-tests.md](../../../documentation/operator-tests.md).
- **Chromium install.** CI, publishing and operator snapshots share
  [.github/actions/install-chromium/action.yml](../../../.github/actions/install-chromium/action.yml).
  The browser cache uses the frozen lockfile's installed Playwright version;
  cache hits skip the browser download, but always install OS dependencies.
  Each dependency attempt first runs [scripts/ci-settle-apt.sh](../../../scripts/ci-settle-apt.sh)
  with a 90 s process wait and a 120 s overall bound, then gives
  `playwright install-deps chromium` 180 s. Both run under root-owned
  `timeout` so privileged apt children cannot survive the timeout. Browser
  downloads have a separate 120 s bound. Each install retries once; timeout
  escalates to SIGKILL after 15 s. apt uses three acquisition retries, 30 s
  network timeouts and a 60 s dpkg lock timeout. The helper switches the hosted
  runner's Azure HTTP Ubuntu mirror to Ubuntu's HTTPS archive. Keep the index
  refresh: observed failures spent minutes downloading font packages, while
  `apt-get update` finished in seconds. Inspect the named sub-step before
  rerunning the affected CI job by its Actions job database ID with connected
  workflow tools, or `gh run rerun <run-id> --job <database-id>` as fallback.
  Reserve `--failed` for the whole failed set. For Publish recovery with the
  existing tag, see the [release skill](../release/SKILL.md).
- **Load-induced timeouts** ([#692](https://github.com/zackbart/connecta/issues/692)).
  Request-admission deadlines, QuickJS executor tests, `drift-check`, and
  some provider budget tests hit 5 s timeouts on a busy runner or a shared
  machine. For a Node job, rerun the file in isolation before believing it:
  `pnpm exec vitest run --project node test/<file>.test.ts -t "<title>" --maxWorkers=1`.
  For a failing Workers job, use `--project workers` with the same file and test
  filters. For the collection cases below, use `test/auth-admission-binding.test.ts`
  and verify the target case ran.
  Report the flake with the isolated pass. Distinguish the deadline being
  asserted from a runner hang guard: static scans, type checking and real child
  processes need explicit generous test budgets. When a case proves another
  contract, give incidental request/admission deadlines headroom or inject the
  failure after dispatch. Keep deadline assertions deterministic with a
  controllable clock when supported; do not relax correctness or performance
  assertions to hide a failure.
- **Authentication-admission collections** ([#1493](https://github.com/zackbart/connecta/issues/1493)).
  `test/auth-admission-binding.test.ts` forces full V8 collections through
  `--expose-gc`, which `vitest.config.ts` adds to `MINIFLARE_WORKERD_V8_FLAGS`;
  locally every sentinel finalizes on the first one. A lost flag fails the
  first collection request with `workerd runs without --expose-gc`. `Forced
  collections never finalized the expected sentinels` points first at the
  fixture or the runtime; `never released the cancelled charges` can be real
  retention in `src/auth-admission.ts`. Neither depends on allocation pressure
  any more, though connection-close and collection-round bounds remain, so
  investigate before rerunning. The old `Allocation pressure never produced
  the expected collection` came from code before the fix; rebase.
- **pnpm audit.** Moderate-or-higher advisories in core’s production graph or the Eve helper’s
  full dependency graph fail the required audit and block publishing. The nightly run also
  audits main without a new commit. Fix it in its own PR that moves the
  dependency, then rebase; publishing stays blocked until audit passes.
  A `Development graph audit` warning annotation in a green
  `audit` job does not fail `check`. GitHub shows the step as passed because
  it continues on error, so read the annotation and the step's log: an
  advisory in development tooling means file an issue rather than rerunning,
  and an audit that timed out, was skipped or could not complete confirms
  nothing.

## Locally

Follow [AGENTS.md](../../../AGENTS.md#verification) for local and release
checks. Other agents share this machine; check `uptime` before blaming a
timeout on your change.
