# Working on connecta

`CLAUDE.md` is a symlink to this file. Connecta serves remote MCP servers and
HTTP APIs behind one MCP endpoint. One fetch-native core runs on Node and
Cloudflare Workers, with Effect inside and Promises at the published edge.

Read [PRINCIPLES.md](./PRINCIPLES.md) before changing a subsystem, then pick the
task guide in [documentation/README.md](./documentation/README.md);
[architecture](./ARCHITECTURE.md) maps the source. Before
provider, MCP spec, release or test work, read the matching skill in
`.claude/skills/`: add-provider, add-spec-feature, release or triage-checks.

## Writing docs

- `documentation/`, `templates/` and `examples/worker/` ship for an agent
  operating a deployment: self-contained rules with neutral examples.
  Contributor-only source maps, INV ids and evidence live in `ARCHITECTURE.md`
  and beside the tests, never in `documentation/`.
- `README.md` and `guides/` are for people: short and explanatory. They own no
  contracts or setup steps; link to `documentation/` for those.
- Use neutral names (`assistant`, `alice`, `crm`, `alice@example.com`), never
  real deployments, clients, people or organizations. Vendor names are fine.
- Change the owning contract with the behavior, and call unshipped work
  planned. File new work as a GitHub issue with motivation, behavior and
  acceptance criteria.

## Setup

- pnpm only; never commit a `package-lock.json`. `npm` is right only where a
  deployment installs the published package: `templates/`, `bin/` and operator
  instructions.
- The full workspace needs Node 24. Core alone runs on Node 22.13 or later with
  `pnpm --filter @zackbart/connecta install --frozen-lockfile`.
- Write `pnpm run <script> --flag`; pnpm passes a `--` to the script literally.
- On `ERR_PNPM_IGNORED_BUILDS`, confirm the named package needs its build
  script, then add only that package to `allowBuilds`.

## Verification

`pnpm run check` must pass before work is done. `check:fast` is a partial
loop. `scripts/check.mjs` runs the stages together: add a new one there with the
stages it needs and the cores it uses. `CHECK_CORES=8` limits the total. Run the full `check` locally for configuration changes and deleted modules.
Run [browser tests](./test/browser/README.md) for UI changes and the
[behavioral checks](./eval/README.md) for eval changes. Run `pnpm run release:check`
locally before publishing. GitHub Actions only builds and publishes releases.
Emitting builds, declarations and consumer
checks stay on `typescript` 6; move one to `typescript-native` only with proof
of equal output.

## Tests

- Defend behavior through the existing outcome journeys and focused fault
  probes. Add cases to the subsystem's suite; add no standalone review-round,
  race, parity or bundle-shape suites.
- Titles may cite `INV-n`; assertions check the contract itself.
- Enroll a suite in `WORKERS_SUITES` only when it needs real Workers bindings
  or isolates (D1, Worker Loader, service bindings). Everything else runs once,
  on Node.

## Conventions

- An Effect upgrade or an `@effect/ui` snapshot bump gets its own PR.
  Replacing either MCP SDK edge needs proof of wire contracts and request
  lifetimes.
- Build storage keys only in `src/storage/keys.ts`.
- Remove dead code instead of suppressing Oxlint or Knip.
- No code comments, except behavior a vendor or platform forces (with its
  link), compiler and linter directives, and JSDoc on published exports. Put
  the meaning in a name, a type or a test.
- Commit and PR titles are imperative behavior summaries with issue refs:
  `Normalize maxResultBytes at every intake point (#32) (#39)`.
- Every PR adds a uniquely named `.changes/<pr-or-slug>.md` fragment.

## Agent policy

The builder never reviews its own PR; an independent agent reviews it.
Security reviews run at xhigh reasoning.
Every PR gets an independent review before merge, in at most two rounds: a full first round, then a diff-only second round in which only production-reachable defects block.
Parallel builders use separate worktrees off `origin/main`, or off the lower item's branch when stacked. A build may stack on an unmerged lower item; merges stay in plan order.
One checklist item is one PR; reference its owning issue in the body.
The orchestrator squash-merges reviewed PRs that pass local checks with the PR title as summary and deletes the branch.
Deployments, advisory publication and npm publishing require the owner's authorization
for that release or operation. Authorization given in the session remains valid.
Bundle caps in `scripts/bundle-budget.json` are ceilings, not ratchets: about twice
each entry's size when set, at least 250,000 B. An ordinary change never moves
them. Only when a change passes a cap, raise that cap to about twice the new size,
with no dated note. Cap moves need no owner approval and are not raised with the
owner. `examples/worker` is the exception: it stays at 3,000,000 B, the compressed
script limit of a Cloudflare Workers free-plan Worker, and is never raised. A
change that passes it must shrink the bundle. Doc caps in `scripts/doc-budget.json`
are ceilings too; `check:docs` says when one may rise.
