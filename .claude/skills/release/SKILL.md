---
name: release
description: Cut a connecta release - assemble .changes/ fragments into CHANGELOG.md, run release:check, tag, and publish a GitHub Release. Use when asked to release, bump the version, or assemble the changelog.
---

# Release connecta

Follow [AGENTS.md's agent policy](../../../AGENTS.md#agent-policy) for release
authorization and review, and its [verification policy](../../../AGENTS.md#verification)
for release checks and Node versions.

Publishing a GitHub Release runs [publish.yml](../../../.github/workflows/publish.yml),
which publishes `@zackbart/edge-auth`, `@zackbart/connecta-eve` and
`@zackbart/connecta` to npm, in that order. Core and the Eve helper share every
release version and tag. Edge-auth (`packages/edge-auth`) keeps its own version:
core depends on its exact version, so it must be on npm before core.

## Inputs

- Merged PR fragments under `.changes/`, using the format in
  [AGENTS.md](../../../AGENTS.md#conventions); `pnpm run check:changes` validates them.
- A hand-written narrative for the upcoming release: paragraphs, no headings.
  Say what changes, what breaks, and what deployments can ignore. Write it to
  a temporary file outside the repository and pass its path to `--narrative`.
  Assembly keeps the final text in `CHANGELOG.md`; do not commit a duplicate
  release-note input.

## Publishing prerequisite

All three packages need npm trusted publishing configured for `zackbart/connecta`,
workflow `publish.yml`. Confirm that configuration when preparing a release;
initial package creation and the first-helper bootstrap are complete for core
and the Eve helper. `@zackbart/edge-auth` does not exist on npm until its first
release: npm configures trusted publishing only on an existing package, so the
owner either creates it by hand before that release or adds the trusted
publisher right after the first publish. If a
publish reports a trusted-publisher configuration problem, the owner must repair
that account setting before retrying the same release. Do not create a placeholder
version or bump either package to work around a failed publish.

## Steps

1. Branch from current `origin/main`. Bump the version in `package.json` with
   `pnpm version <version> --no-git-tag-version`. Set the same version in
   `packages/connecta-eve/package.json` with
   `pnpm --filter @zackbart/connecta-eve version <version> --no-git-tag-version --no-git-checks`.
   The second command skips the clean-tree check because the core bump is already uncommitted.
   The helper and core share every release tag and version; retain both lockfiles.
   Set `templates/node/package.json`'s exact `@zackbart/connecta` dependency to
   that version too. Run `node scripts/generate-version.mjs` and commit its
   three generated version files with the manifests.
   When updating Eve, change its devDependency pin, supported peer range and
   `pnpm-workspace.yaml`'s exact `minimumReleaseAgeExclude` entry together.
   Edge-auth's version moves only when its published contents change since the
   version on npm (`npm view @zackbart/edge-auth version`): bump
   `packages/edge-auth/package.json` and core's exact `@zackbart/edge-auth`
   dependency together in that release, and record the change in its README's
   History section. Never ship different contents under a published edge-auth
   version: publish.yml skips a version npm already has.
2. Review release-status wording in `README.md`, `guides/`, `documentation/`,
   `packages/connecta-eve/README.md` and `packages/edge-auth/README.md` before publishing. Search for
   `pending`, `coming in`, `planned`, and `awaiting publication`; check each
   occurrence against what this release actually includes. Prefer durable
   wording such as “available from <version>” for included features. Keep
   unmerged work marked planned, retain historical migration instructions,
   and leave released changelog sections unchanged.
3. Commit `CHANGELOG.md` and everything under `.changes/` first. Assembly
   refuses untracked or modified inputs.
4. `pnpm run changelog:assemble --version <version> --narrative <file> [--date YYYY-MM-DD]`.
   It inserts `## <version> — <date>`, groups Added/Changed/Fixed/Removed/Security,
   marks breaking entries, and deletes the consumed fragments. Released
   sections stay untouched.
5. On failure or interruption: `git restore --source=HEAD --staged --worktree -- CHANGELOG.md .changes`.
6. Review the assembled section, commit it with the deletions, and complete
   the release checks and PR review required by [AGENTS.md](../../../AGENTS.md#verification).
7. After merge, tag the merge commit `v<version>` (must equal `package.json`;
   publish.yml verifies) and publish a GitHub Release with the narrative from
   that version's `CHANGELOG.md` section.
   publish.yml reruns the two checks on their respective Node versions, then
   publishes edge-auth, the helper and core, in that order, with provenance.
   Each step checks `npm view "$name@$version" version` and skips versions
   already on npm, so a `workflow_dispatch` rerun with the same tag completes a
   partial release, and an unchanged edge-auth version is never republished.
   Never bump core or the helper independently.

If a Chromium install fails in publish.yml, see the `triage-ci` skill; rerun
the workflow with `workflow_dispatch` and the existing tag instead of retagging.
