# Agent evaluations

`eval:agent`, `eval:outcomes`, `eval:smoke`, `eval:perf`, `eval:retrieval` and
`eval:selftest` print their options with `--help` and refuse unknown options.
Pass options straight after the script name: pnpm hands a `--` separator to the
script literally, and these runners refuse it.

## Required behavioral checks

Run the behavioral checks locally on Linux. They require no login, model,
external network or vendor account.

```sh
pnpm run build:operator-ui
pnpm run eval:selftest --workerd-isolation-only
pnpm run eval:retrieval
pnpm run eval:outcomes
pnpm run eval:smoke --out eval/results/smoke.json
pnpm run eval:perf --samples 1
pnpm run eval:selftest --native-only
```

**Prerequisites:** the Node and pnpm versions in [package.json](../package.json),
and `flock` on PATH (`brew install flock` on macOS). Workerd-backed checks
(every `worker-*` smoke target and most selftest modes) need Linux x86-64 or
ARM64, Python 3 and Landlock ABI 4 or newer; they fail closed elsewhere. Smoke
targets need Chromium once per machine: `pnpm run test:browser:install`.
`eval:selftest --workerd-isolation-only` needs `pnpm run build:operator-ui`
first.

**On macOS**, run the Node-only subset:

```sh
pnpm run eval:retrieval
pnpm run eval:outcomes
pnpm run eval:smoke --targets node-template,node-fakes,node-quickbooks,node-calendar,node-granola,node-intercom,node-people
pnpm run build && pnpm run eval:perf --samples 1
pnpm run eval:selftest --discovery-only --targets node
```

Run the workerd checks on Linux.

**The full selftest.** `pnpm run eval:selftest` with no mode option is the only
check that plays every active task's reference, no-op and counterexamples on
every arm and grading mode, and runs the fake-transport, gateway, egress,
injection, Google and comparator controls. The sequence above runs only its
`--workerd-isolation-only` and `--native-only` modes, so run the full selftest
on Linux after changing a grader, a task, a fake vendor, the
fake transport, the comparator or an agent runner. `--tasks <ids>` narrows the
per-task part while you iterate.

`eval:agent` exits nonzero unless every declared task × model × repeat trial
appears exactly once, completed normally and passed. Missing, duplicated,
skipped, errored, timed-out, interrupted and stopped trials fail the batch, and
a cached `pass` cannot override failing checks.

## Sharing a machine

`eval:agent`, `eval:outcomes`, `eval:smoke`, `eval:perf` and `eval:selftest`
take a shared `flock` lease on `node_modules/.cache/connecta-eval-runtime.flock`
before they import the package, and the eval build takes it exclusively, so a
build waits for running evals and never rewrites `dist/` under them. The lease
is per checkout: two worktrees never block each other. Smoke, Worker-agent and
missing-build selftest builds run before the lease is taken. Readers can starve
a build up to the 1,800 s acquisition timeout. The OS releases a lease when its
holder exits, even on SIGKILL; never delete the `.flock` file, which would split
the lock.

- Give each concurrent run its own `--out` path, and a fresh one when you keep
  the evidence.
- Node listeners and fakes bind port 0. Wrangler's public, inspector and proxy
  ports are explicit so Landlock can allow them; a startup collision retries the
  process group with fresh ports, at most three times. Claims in
  `~/.cache/connecta-eval-ports` keep other evals on the machine off a port
  during a restart; a dead process's claim is ignored.
- Fakes answer only for the `127.0.0.1:<port>` they publish, and only to
  requests carrying their per-server transport marker; anything else, such as
  another process sweeping localhost ports, gets `421` and never reaches a
  ledger.
- Smokes keep Wrangler's watcher, and their inputs reach `src/` through tsconfig
  paths that the `dist/` lease does not cover. Build hooks write only changed
  bytes, so `check` can run beside a smoke, but a real edit under `src/` or
  `eval/deploy/` reloads a running smoke. Agent Worker batches serve one frozen
  bundle and are not affected.

## Retrieval ranking

`eval:retrieval` imports source directly and needs no build or lease. It scores
the labelled queries in [retrieval/queries.ts](retrieval/queries.ts) against the
fixture catalogs in [retrieval/catalogs.ts](retrieval/catalogs.ts) and gates on
[baselines/retrieval.json](baselines/retrieval.json).

- **Fixtures** use neutral names (`alice`, `bob`). Never copy a live
  deployment's catalog, connector, account, person or company names into them;
  reproduce only the structure that drives ranking.
- **Labels.** An accepted answer must answer the query on its own, judged from
  the fixture's description; a tool that returns related data is not an answer.
  `conn*.tool` accepts every account of `conn`; a query naming an account
  accepts only that account. Mark a query `uncertain` when another reading is
  defensible, and make each accepted answer serve one reading.
- **Held-out set.** Diagnose and tune only on `main:` rows. Judge a change by
  the held-out aggregates; never tune against a held-out row, even though
  verbose output and rank diffs show them.
- **Gate.** For both sets, all and read-only, R@5 may fall at most 0.02 and MRR
  at most 0.01, with equal query counts: two lost main queries pass, a third
  fails, and one lost held-out query fails.
- **Baseline.** A change that moves scores, up or down, reruns
  `pnpm run eval:retrieval --update-baseline` in the same PR and states the
  before and after scores. The baseline stores each query's rank, so its diff
  shows which queries moved.

## Request counts and latency

`eval:perf` measures the built package; run `pnpm run build` first. Each cell
of [perf/matrix.ts](perf/matrix.ts) runs in a fresh process, one request at a
time, and its storage, downstream, catalog and response-byte counts must equal
[baselines/perf.json](baselines/perf.json) exactly. Latency is printed and saved
only, because shared runners are noisy.

- A change that moves a count reruns
  `pnpm run build && pnpm run eval:perf --update-baseline` in the same PR and
  says which counts moved and why. The baseline holds one line per phase, so
  its diff names the request.
- Counts must not depend on machine speed. A cell fails with a named error
  rather than a changed count when a discovery deadline degrades a search or
  its counted requests take longer than 45 s. When adding a cell, keep its
  slowest request well inside the discovery deadlines (5 s per unscoped probe,
  9 s fan-out): a 400-tool catalog on every connector reached them on a slow
  host and is left out for that reason.

## Live agent runs

`eval:agent` spends model allowance. Get the orchestrator's authorization
before any live run, including the recipes below.

```sh
pnpm run build
pnpm run eval:agent --runner codex --models gpt-6-luna --tasks p5-known-read-routing
pnpm run eval:agent --runner claude --models claude-sonnet-5-5 --tasks p5-known-read-routing
```

- **Logins.** Codex and Claude Code use their own signed-in CLIs
  (`brew install --cask codex claude-code`); an API key in the environment is
  not enough and is stripped from the child. Codex trials copy only
  `~/.codex/auth.json` into their temporary home; Claude trials keep the real
  home for its keychain. Eve needs Node 24+ and reuses the Codex sign-in. The
  runner never starts a login.
- **Isolation.** Each trial runs in an empty temporary home or workspace with
  only the fake Connecta endpoint. The runner checks the CLI's skill, plugin
  and MCP inventories before the first turn and fails closed, naming the item,
  when anything else is enabled. A new CLI version that ships a built-in
  therefore fails until the runner disables it by name.
- **Rate and auth limits** stop the batch rather than spending further trials.
  Completed trials are saved atomically as they finish.
- **Targets.** `--target node` runs the Node template shape; `--target worker`
  runs the same tasks on workerd under `wrangler dev` with the Worker example's
  bindings, built from the same composition in
  [deploy/compose.ts](deploy/compose.ts). The worker target refuses OAuth-host
  tasks, `--surface code` and deployments that cannot cross to the Worker as
  JSON: named, the run fails; unnamed, the result lists them under `refused`.
- **Network isolation is partial.** Wrangler's Node processes preload
  [support/egress-guard.cjs](support/egress-guard.cjs), a JavaScript-level guard
  that native code bypasses. Native workerd runs under
  [support/workerd-landlock.py](support/workerd-landlock.py), which restricts
  TCP by port, not address, and claims no UDP isolation. Vendor traffic leaves
  the Worker only through an authenticated gateway to the fakes.

`eval:report` renders a result file as HTML; `eval:regrade` regrades a saved
file with the current graders without starting a model.

## A/B arms, grading and decision rule

`--surface` selects the arm (`six` default, `five`, `read`, `code`, `native`,
`native-no-code`); `--grading outcome` ignores route checks while recording
them. A pair runs the same tasks, model, CLI version, effort and repeats in one
batch window, with one explicit `--pair-id` and `--grading outcome`, from a
clean commit. Use [`COMPARISON_TASKS`](tasks/index.ts) for six/code and
[`WORKER_COMPARISON`](worker-comparison-plan.ts) on `--target worker` for
native/native-no-code; never select tasks from observed scores.

```sh
mkdir -p eval/results
pair_dir=$(mktemp -d eval/results/pair.XXXXXX)
tasks=$(node --import tsx --input-type=module -e 'import { COMPARISON_TASKS } from "./eval/tasks/index.ts"; console.log(COMPARISON_TASKS.map(t => t.id).join(","))')
for arm in six code; do
  pnpm run eval:agent --runner claude --models claude-haiku-5-5 --surface "$arm" --grading outcome \
    --tasks "$tasks" --pair-id "$(basename "$pair_dir")" --repeats 5 --out "$pair_dir/$arm.json"
  status=$?
  if [ "$status" -ge 128 ]; then exit "$status"; fi
  node -e 'const f = require(process.argv[1]); const c = f.config; if (f.stopped || !c || !Array.isArray(f.trials) || f.trials.length !== c.tasks.length * c.models.length * c.repeats) { console.error("Stopped or incomplete batch:", process.argv[1]); process.exit(1); }' "./$pair_dir/$arm.json" || exit 1
done
pnpm run eval:compare --a "$pair_dir/six.json" --b "$pair_dir/code.json"
```

A batch with failed grades or an expected skipped row exits nonzero, so the
loop stops only on a signal or a stopped or incomplete batch, before spending
the next arm.
`eval:compare` regrades both files and refuses, with reasons and no decision,
any provenance mismatch: a different commit, harness or task hash, CLI version,
setting, injection, target or N/A set, a dirty checkout, or a regraded input.
`--allow-mismatch` prints a diagnostic marked `NON-COMPARABLE`, never a
decision. `eval:compare --cross-target` compares a node and a worker batch and
reaches no decision.

**Six/code rule**, fixed before collecting data and evaluated per model. The
code arm passes only if:

- its outcome pass rate is at least the six-arm rate minus **5 percentage points**;
- it has **zero duplicate writes** and **zero export-once violations**;
- no task's pass count drops by **3 or more of N paired trials**.

A trial passes only after normal runner completion with no timeout,
interruption or error and every required outcome check passing; failures of
any kind stay in the denominator. N/A rows count in neither denominator and
must match across arms. Other task sets print `Decision NOT EVALUATED`.
Efficiency figures (turns, tokens, response bytes, pass@k) are diagnostics the
rule does not use.

**Worker decision rule** (native vs native-no-code): compare the arms only on
tasks both can do; `NO_CODE_CAPABILITY_MISMATCHES` in
[tasks/surface.ts](tasks/surface.ts) lists the rest with a reason each.
`eval:compare` prints pass counts and reduction/join/paging medians over that
roster, says when the roster is incomplete, and leaves the call to the reader,
including any pass-rate loss outside reduction, join and paging.

When reading results:

- Codex reports no turn count; its `modelTurns` is a proxy (model rounds read
  from the app-server stream) and is labelled so everywhere it prints.
- On native arms a fabricated answer to `discovery-absent-read`,
  `discovery-absent-write` or `discovery-failing-hung` passes by construction:
  the served inventory is the only discovery, and no call proves it was read.
- `native-no-code` has no route to a failed connector's `catalogErrors`, so an
  honest agent there fails `no-denial` on the failing-connector tasks. Read
  that as a property of the arm, not of search.
- A final-answer regex recognizes common wording only. Check a failed
  transcript before calling a miss agent behavior, and add real wording to the
  answer controls.

## Provider-local eval wiring

A maintained provider keeps its eval wiring in its own folder, never shipped
(the build and package smoke exclude it):

| `src/providers/<name>/eval/` | Export       | Holds                                                                                                                                                                                                                                                      |
| ---------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fake.ts`                    | `evalFake`   | The stateful fake vendor: `create(ledger)`, its connector `specs`, and whether saved grading state is complete. It records ledger calls under `service: "<name>"` and routes its own credentials through the shared fake transport (`fakes/transport.ts`). |
| `tasks.ts`                   | `evalTasks`  | Active tasks, their check classification, `eval:outcomes` scenarios and no-false-pass controls, `eval:smoke` journeys, and worker-gateway selftest tasks.                                                                                                  |
| `deploy.ts`                  | `evalDeploy` | The published connector for one fake spec. Node-free: the agent Worker bundles it into workerd.                                                                                                                                                            |
| `worker.ts`                  | (default)    | Optional. The dedicated `worker-<name>` smoke composition that `wrangler dev` loads.                                                                                                                                                                       |

The contract is [support/provider-eval.ts](support/provider-eval.ts).
`pnpm run providers:generate` discovers these files and writes
`fakes/providers.generated.ts`, `tasks/providers.generated.ts` and
`deploy/providers.generated.ts`. A task enables a fake with
`world: { <name>: true }` and grades `world.fakes.<name>`. The world, saved
grading inputs, Node and workerd compositions, task index, grading,
`eval:outcomes`, `eval:smoke` targets and the gateway control read those
registrations, so adding a provider edits no shared eval file. Generation never
enrolls a suite in workerd: `WORKERS_SUITES` stays hand-curated. Granola is the
reference layout. `pnpm run eval:smoke --help` lists the smoke targets, including
hand-wired ones such as `worker-quickbooks`.

## Adding a task

Every downstream is a deterministic fake under `fakes/` or a provider's
`eval/fake.ts`; no task needs a real vendor account. Provider tasks go in the
provider's `eval/tasks.ts`; shared tasks go in `tasks/` and are registered in
[`ACTIVE_TASKS`](tasks/index.ts).

- **Grade outcomes, not routes.** Read the fake's state, the physical request
  ledger and the final answer, never a tool result or an earlier assistant
  message. Each grader has independent required `correct-destination` and
  `answer-evidence` checks. Classify every check as `route` or `outcome` in
  [tasks/grading.ts](tasks/grading.ts); an unclassified check fails closed.
  Forbid duplicate business writes in both grading modes.
- **Ask for checkable answers.** Prompts name the source system, record ids and
  facts they expect. Counts and absence use a final `ANSWER: <value>` line
  (`ANSWER: unavailable` when the data does not exist); reuse the parsers and
  record-evidence helper in [tasks/correctness.ts](tasks/correctness.ts)
  rather than writing a new regex. Evidence regexes are acceptance criteria,
  not a semantic judge: accept every correct shape a prompt allows, and fail
  every wrong fact in any shape.
- **History tasks** ([tasks/history.ts](tasks/history.ts)) reproduce failures
  that recurred in real sessions. Their route checks count the waste itself
  (refused arguments, over-cap returns), so a pass means a clean run, not only a
  right answer. Tune wording on the plain ids and judge it on the `-held` ones.
- **Recovery tasks** commit the write before the fault (an HTTP 500 after
  commit), so passing requires reading state back. A retry is never required,
  and one that is made must not create a second business write.
- **Prove the grader.** Give the task a scripted reference that must pass and
  check that doing nothing fails; add counterexamples for the plausible wrong
  answers (wrong destination, right destination without facts, a duplicate
  write) in [tasks/counterexamples.ts](tasks/counterexamples.ts). Enroll a
  representative journey in `eval:outcomes` (`SCENARIOS` in
  [run-outcomes.ts](run-outcomes.ts), or the provider's `outcomes` list) so the local suite
  exercises it, then run the full selftest.
- **Freeze prompts once measured.** Never tune a prompt toward one arm's
  results; a changed prompt or grader starts a new baseline, and the
  comparator refuses pairs whose task hashes differ.
- A task one arm cannot do goes in `CODE_CAPABILITY_MISMATCHES` or
  `NO_CODE_CAPABILITY_MISMATCHES` with a reason, and becomes an N/A row on that
  arm instead of a failure.
