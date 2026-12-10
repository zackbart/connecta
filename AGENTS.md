# Working on connecta

This is the canonical agent instruction file. `CLAUDE.md` is its symlink;
keep it that way. Connecta aggregates remote MCP servers and HTTP APIs behind one
MCP endpoint. Agents use JavaScript through `execute_code`, with direct calls
for known operations and writes. One fetch-native core runs on Node and
Cloudflare Workers, with Effect inside and Promises at the published edge.
Read [PRINCIPLES.md](./PRINCIPLES.md) before changing a subsystem, then use the
[agent documentation index](./documentation/README.md) to select the task guide
and contract sections. [Architecture](./documentation/architecture.md) maps the
implementation; subsystem source and tests establish current behavior.
[README.md](./README.md) owns the short human-facing product overview and setup
handoff. [guides/](./guides/) owns human-facing explanations of the mental model,
agent connections, and safety. Keep exact behavior, configuration references,
contracts, and runnable deployment setup in agent docs. This file owns
repository policy; scoped skills and provider guides own their task-specific
detail. Update the owning contract when changing behavior, and keep the README
and explanatory guides consistent without adding a configuration reference.
The [0.35.0 rework plan of record #703](https://github.com/zackbart/connecta/issues/703)
records decisions and authorizations for that completed rework.
[decisions/](./decisions/) explains past choices without binding later PRs.
[spec/coverage.json](./spec/coverage.json) records current MCP support, gaps,
and test evidence. Describe planned work as planned, not shipped behavior.
The roadmap lives in [GitHub issues](https://github.com/zackbart/connecta/issues):
file new work with motivation, behavior, and acceptance criteria, not a TODO.md.

## Shipped documentation audience

Write `documentation/`, `templates/`, and `examples/worker/`
first for an agent operating a deployment from the installed package. Route
operator tasks through `node_modules/@zackbart/connecta/documentation/README.md`.
Write `README.md` and `guides/` for people: short, explanatory, and visual.
Guides may illustrate a concept with a small example, but own no contracts or
complete setup procedures; link to `documentation/` for those and keep the
explanations consistent with it. `guides/` ships in the npm package so README
links also work for installed-package readers. The same neutral-name rule below
applies to the README and guides.
State every operator convention as self-contained rules with a neutral example;
decision records and issues may explain why, never supply required steps.
`decisions/`, `spec/`, and `.claude/` do not ship. Separate contributor-only
source maps, INV citations, and implementation/test evidence under clearly
labeled contributor headings; operator tasks must not need them. Use neutral
names (`assistant`, `alice`, `bob`, `crm`, `tickets`, `notes_alice`,
`alice@example.com`), never real deployments, clients, people, or organizations.
Maintained provider product names remain valid.

## Setup

Use the pnpm version in `package.json`. Pick Node 24 or later for `pnpm install`
of the full workspace, or use Node 22.13 or later and
`pnpm --filter @zackbart/connecta install --frozen-lockfile` for core only.
Run the install in every fresh checkout or worktree; it hardlinks from the
shared store instead of copying the dependencies into each worktree.
The build and full check require `flock` on PATH. On macOS, install it with
`brew install flock`. Never run
`npm install` or `npm ci` here, and never commit a `package-lock.json`.
Pass script flags straight after the name, `pnpm run <script> --flag`:
pnpm hands a `--` separator to the script literally.
If install fails with `ERR_PNPM_IGNORED_BUILDS`, confirm the named package
needs its build script, then add that one package to `allowBuilds` in
`pnpm-workspace.yaml`. Approve each package deliberately, never in bulk.
`npm` stays correct wherever a deployment installs the published package:
`templates/`, `bin/`, `check:package`'s consumer smoke, and the operator
instructions in `examples/` and `documentation/`.

## Verification

Local `typecheck` uses the pinned `typescript-native` alias (TypeScript 7) for
core and operator UI no-emit checks. TypeScript 6 remains installed for its AST
API, emitting builds, declaration validation and installed-consumer/example
checks. Scripts name each compiler by package path because both expose `tsc`;
do not use bare `tsc` in core scripts or move emitting/consumer checks to the
native compiler without proving equivalent output and validation.

`pnpm run check:fast` runs `check:static`, then Vitest's built-in
`--changed origin/main` selection on Node. Fetch `origin/main` first. This is a
partial inner loop. Configuration changes and deleted modules need the full
`check`, since a deleted module's import graph is gone. Use ordinary Vitest
file/name filters for focused runs.

`pnpm run check` runs static checks, all Node and selected workerd suites,
and build/declaration/bundle checks. It must pass before claiming work is done.
Run `eval:outcomes` and `eval:smoke` for changes to `src/`, `eval/`, `templates/`,
`examples/` or `bin/`; see [eval/README.md](./eval/README.md). These journeys
inspect actual data, independent vendor state, physical mutations, identity,
secrecy, recovery and request lifetimes. Their controls reject missing work,
fabricated answers, duplicate writes and interrupted trials.
Run `eval:retrieval` for changes to search ranking or discovery text; a change
that moves its scores updates `eval/baselines/retrieval.json` with
`--update-baseline` in the same PR.
Run `eval:perf` after `pnpm run build` for changes to `src/` request paths,
storage or discovery; a change that moves a request count updates
`eval/baselines/perf.json` with `--update-baseline` in the same PR.

CI runs `build`, `node`, `workers`, `behavior`, `browser`, `audit` and `eve` on
every PR, main push, nightly and manual run:

- `build` is a `fail-fast: false` matrix: `static` runs `check:static`;
  `package` runs build/declarations/bundle caps, example typechecks,
  packed-consumer/generated-deployment/Docker smoke and the edge-auth
  packed-consumer smoke. Each leg installs core.
  Docker is required; an unavailable engine fails the package leg.
- `node` is a `fail-fast: false` matrix of two `test:node --shard=N/2`
  legs through `vitest.config.node.ts`, each with four workers and file isolation.
  `check:node-shards` discovers the full Node suite and uses Vitest's configured
  sequencer to require every Node file in exactly one of the two configured shards.
  `workers` runs the binding-backed `WORKERS_SUITES` in `vitest.config.ts`
  with four Vitest workers on the four-core CI runner.
- `behavior` first builds the operator UI and verifies native workerd isolation
  with `eval:selftest --workerd-isolation-only`. It runs `eval:retrieval`, `eval:outcomes`, `eval:smoke`,
  `eval:perf --samples 1` and `eval:selftest --native-only`, retaining
  `eval/results/` on failure.
- `browser` runs Playwright. Visual comparisons never retry; behavior tests
  keep two CI retries. Unless the run is cancelled, CI uploads available Playwright report and result
  artifacts as `playwright-report` on failure or when test results exist. Visual
  failures retain a trace and screenshot comparisons can produce actual, expected
  and diff images. Behavior tests record traces on the first retry.
- `audit` checks core's production lockfile graph and the helper's full graph
  without installing dependencies, then reports core's full graph
  (`check:security:dev`, development tooling included) as a non-blocking step. The step runs only in the time the job
  has left, two minutes at most, and is skipped when the required audits leave
  it under fifteen seconds, so it cannot run out the job's deadline.
  Development-graph advisories do not fail `check`: most
  arrive in transitive Cloudflare and deployment tooling that a change here
  can sometimes patch only after upstream releases, and blocking every PR on
  them would stall unrelated work. The advisory step warns on an advisory, a timeout, a time-budget skip, or
  another audit error; file an issue and clear one by moving the lockfile, then the
  smallest tool release that fixes it, then a scoped `overrides` entry in
  `pnpm-workspace.yaml` naming the dependent (`miniflare>ws`). Drop an override
  once the dependent's own release resolves a patched version.
- `eve` uses Node 24 for the separate helper's typecheck, tests, build and
  packed-consumer runtime/type smoke against real Eve.

`check` is the single required status, with all seven jobs in `needs` and
`if: always()`. Every job must succeed; failures, cancellations, missing jobs
and unexpected skips fail the gate. The gate also reads the current run's
concrete jobs with `actions: read` and requires exactly one completed,
successful job in the latest attempt for each expected build and Node matrix
leg (retaining successful legs when only failures are rerun). A rolled-up job
result alone is insufficient evidence that every leg completed; the API check
also covers cancellation after a leg's last successful step. It rereads the jobs API for up to about five minutes, because that API can report finished legs as queued; a failed or duplicated leg fails at once, and passing still requires a read proving every leg. Superseded PR runs are cancelled; each main
push retains a full run. Branch protection should require `check` and an
up-to-date branch. Repository settings are managed separately.

Installs use frozen lockfiles and the shared pnpm store cache. Core jobs filter installation to `@zackbart/connecta`, which links its workspace
dependency `@zackbart/edge-auth`. Eve CI installs the full workspace. Separate
lockfiles keep Eve's framework and peers out of the core dependency graph. Mixed boundary
suites use Vitest tags: `workers` marks native cases; workerd skips `node` cases,
and Node runs both. Portable filenames alone do not enroll a suite in workerd.
Focused `.only` tests are refused by Vitest.

Provider layout, evidence, drift, guide and surface checks remain. Every maintained
provider meets the standard without migration exemptions. Invariants are defended by behavioral
assertions and focused fault probes. The contributor behavioral evidence map in
[architecture](./documentation/architecture.md) routes them, and
[spec/coverage.json](./spec/coverage.json) links executable evidence files for
current protocol claims.

`release:check:core` runs the full core check, browser tests, example checks,
production audit, and packed-consumer and generated-deployment smoke tests,
including the separate edge-auth smoke. CI runs it on Node 22. The Docker smoke
skips an unavailable Docker engine locally. Use
`CONNECTA_REQUIRE_DOCKER=1 pnpm run release:check:core` to require it.
`release:check:eve` runs the helper's own check, packed-consumer runtime/type
smoke and complete dependency audit on Node 24. `release:check` composes both and
requires Node 24. Use the release checks for packaging, dependencies, exports
and releases. Install Chromium once per machine with
`pnpm run test:browser:install`. Package smoke reuses built `dist/` and packs
with `--ignore-scripts`.

When changing `packages/connecta-eve/` or the agent-endpoint contract (any `src/`
change), run `pnpm --filter @zackbart/connecta-eve run check` and
`pnpm run check:eve-package` on Node 24. Run browser and audit checks for PRs;
all CI paths now include them.

Provider drift remains a separate advisory workflow, weekly and on demand.
Its summaries separate changed contracts from standing manual reviews;
parser/contract tests still run in Node on every PR. Operator snapshots stay
on demand. Publishing remains release/tag driven and runs the release checks
before publishing.

## Source map

- `packages/edge-auth/` owns the published `@zackbart/edge-auth` token
  verifier: plain TypeScript with no dependencies and no Effect, its own
  version, and its README as its contract. Core pins its exact version; see
  [the edge-auth package](./documentation/architecture.md#the-edge-auth-package-contributor).
- `packages/connecta-eve/` owns the separate Node 24 Eve helper, its README,
  real-Eve tests, build/typecheck configuration and isolated lockfile.
- `src/index.ts` constructs the Promise API; `src/server.ts` composes routes.
- `src/routes/` owns HTTP and upward MCP; `src/meta-tools.ts` and `src/execute.ts` own direct calls and programs.
- `src/registry.ts`, `src/catalog-service.ts`, and `src/invocation.ts` own
  catalogs, discovery, calls, and enforcement.
- `src/connectors/` owns `remoteMcp()` and `api()`; `src/providers/` owns
  maintained integrations, one folder each with `index.ts`, `SKILL.md`,
  `drift.json`, tests and fixtures, plus unshipped eval wiring in `eval/`
  (see `eval/README.md`). `_shared/` holds internal implementation.
  `src/provider.ts` owns their definition and construction path; run
  `providers:generate` for lists and `check:providers-generated` for freshness.
  `src/auth/` owns auth adapters and downstream OAuth.
- `src/runtime/` is the Effect core. `src/runtime/run.ts` owns core entry into
  Effect. The [operator UI browser app](./documentation/architecture.md#operator-ui-browser-app-contributor)
  uses its own boundary in `src/operator-ui/app/run.ts`.
- `src/node.ts`, `src/sqlite.ts`, and `src/executors/quickjs*` are
  Node-only. They must remain unreachable from `src/index.ts`.
- Storage is one SQL key-value store (`src/storage/sql.ts`) with two drivers:
  `/d1` on Workers, `/sqlite` on Node. Every key is built in
  `src/storage/keys.ts`; add a family there, never an ad-hoc key.
- UI, activity, vault, and inbound auth implementations use explicit
  subpaths and typed configuration slots, outside the root import graph.
- `src/operator-ui/` owns the operator UI. Capability changes remain in code.

`test/purity.node.test.ts` guards root imports: no `node:*`, `effect/testing`,
optional implementations, or provider connections. Platform-bound or heavy
modules use explicit subpaths and optional peers. Effect is a core dependency.
`/worker` and `/quickjs` brand executor lifecycles; custom sandboxes opt in with
`customExecutor(executor, { lifecycle: "self-managed" })` and own cleanup.
`test/package-surface.node.test.ts` and the package smoke guard published boundaries.

## Deployment shapes

There are two: [templates/node/](./templates/node/) and
[examples/worker/](./examples/worker/). `connecta init [directory]` copies the
Node template, pins the exact CLI package version, restores `.gitignore` and creates `CLAUDE.md` as a symlink to `AGENTS.md` or
as a copy when symlinking fails. It refuses an existing destination. Its Docker files
containerize that same project. Keep setup changes aligned with the
[deployment guide](./documentation/deploying.md), template and container files,
and `scripts/check-package.mjs`; reflect product-facing changes in README. `connecta doctor`
checks health, executor, and the current meta-tool set.

## Tests

Characterization goldens and their capture/update/determinism machinery are
retired under #1072. Preserve actual data, privacy, failure/recovery, physical
write counts and request lifetimes through the existing outcome journeys and
focused fault probes. Do not require provider snapshot enrollment or byte
equivalence. See architecture's contributor behavioral evidence map.

Core suites live in `test/`, `src/providers/`, and `packages/edge-auth/test/`;
root Node runs every `*.test.ts` in those locations. The separate `packages/connecta-eve/test/` suites
run against real Eve on Node 24 through
`pnpm --filter @zackbart/connecta-eve run check`. Run that check and
`pnpm run check:eve-package` on Node 24 when changing the helper or the
agent-endpoint contract. The helper's suites run separately. workerd runs only the suites listed in `WORKERS_SUITES` in `vitest.config.ts`:
those that need real Workers bindings or isolates (D1, the Worker Loader
executor, service-bound Workers). Each workerd file costs a fresh Miniflare and
a cold module graph, so do not enroll a suite for fetch, stream, timer or Web
Crypto parity; everything else runs once, on Node. A suite that needs Node APIs is named
`*.node.test.ts` and starts with `// Node-only: <reason>`. Test titles may cite
`INV-n` IDs; assertions must check the contract. Add cases to the existing
suite for the subsystem rather than a new file, and do not add standalone
review-round regression, lifetime/race, parity or bundle-shape suites. Record protocol evidence by
executable file in `spec/coverage.json`.

## Conventions

- Effect inside, Promises at the edge. `createConnecta`, `remoteMcp()`, `api()`,
  custom connectors, and published declarations name no Effect types.
  Convert at the boundary. See [Effect inside](./documentation/architecture.md#effect-inside).
  Effect is pinned to one exact version; any Effect upgrade is its own
  deliberate PR, because the `effect/http`, `effect/http-api`, and `effect/sql`
  area modules carry `@stability unstable` within the 4.x LTS line. Keep one
  resolved copy across deployments, Alchemy included. Replacing
  either MCP SDK edge needs proof of wire contracts and request lifetimes.
- `@effect/ui` and `@effect/ui-kit` are operator UI devDependencies pinned to
  one pkg.pr.new commit snapshot until they publish to npm. Bump both to the
  same SHA in their own PR, with a peer range that accepts the exact Effect pin
  and one resolved `effect` copy; see
  [Operator UI browser app](./documentation/architecture.md#operator-ui-browser-app-contributor).
- Run `pnpm run format` before committing; CI checks formatting.
- Keep Oxlint and Knip clean. Remove dead declarations instead of suppressing.
- Commits use imperative behavior summaries with issue refs in parentheses:
  `Normalize maxResultBytes at every intake point (#32) (#39)`.
- Each PR adds `.changes/<pr-or-slug>.md`: `---` frontmatter with
  `type: added|changed|fixed|removed|security`, optional `breaking: true`,
  then `---`, a blank line, and entry text without an outer list marker.
  Use a unique filename; keep released CHANGELOG sections unchanged.

## Skills

Read the matching skill before that work: [add-provider](./.claude/skills/add-provider/SKILL.md)
(including `providers:check`), [add-spec-feature](./.claude/skills/add-spec-feature/SKILL.md),
[release](./.claude/skills/release/SKILL.md), and [triage-ci](./.claude/skills/triage-ci/SKILL.md).

## Agent policy

The builder never reviews its own PR; an independent agent reviews it.
Security reviews run at xhigh reasoning.
Every PR gets an independent review before merge, in at most two rounds: a full first round, then a diff-only second round in which only production-reachable defects block.
Parallel builders use separate worktrees off `origin/main`, or off the lower item's branch when stacked. A build may stack on an unmerged lower item; merges stay in plan order.
One checklist item is one PR; reference its owning issue in the body.
The orchestrator squash-merges clean, green PRs with the PR title as summary and deletes the branch.
Deployments, advisory publication and npm publishing require the owner's authorization
for that release or operation. Authorization given in the session remains valid.
Bundle caps in `scripts/bundle-budget.json` are ceilings, not ratchets: about twice
each entry's size when set, at least 250,000 B. An ordinary change never moves
them. Only when a change passes a cap, raise that cap to about twice the new size,
with no dated note. Cap moves need no owner approval and are not raised with the
owner. `examples/worker` is the exception: it stays at 3,000,000 B, the compressed
script limit of a Cloudflare Workers free-plan Worker, and is never raised. A
change that passes it must shrink the bundle.
