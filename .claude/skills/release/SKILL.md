---
name: release
description: Prepare a version bump or changelog, or cut an authorized connecta release by assembling fragments, running release:check, tagging, and publishing a GitHub Release.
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
initial package creation and the first-publish bootstrap are complete for all
three current package names. Any version the workflow still needs to publish
requires trusted publishing with direct publish allowed. If a publish reports a trusted-publisher configuration
problem, the owner must repair that account setting before retrying the same
release. Do not create a placeholder version or bump any package to work
around a failed publish.

## First publish of a new package name

Mandatory, and the owner's to do, before tagging any release that publishes a
package name npm does not have yet (`npm view <name> version` reports E404).
publish.yml authenticates only through trusted
publishing, and npm attaches a trusted publisher only to an existing package,
so the workflow cannot create one. Stop at this step and ask the owner to:

1. Publish the package once by hand with npm login and 2FA: a placeholder such
   as `0.0.0`, deprecated afterwards, so the release version itself goes out
   through the workflow with provenance. If the owner instead publishes the
   intended release version by hand, the workflow skips it.
2. Add its trusted publisher on npm: repository `zackbart/connecta`, workflow
   filename `publish.yml`, with **Allow npm publish** enabled, because a new
   trusted publisher defaults to staged publishing and publish.yml calls
   `npm publish` directly. Add it no more than two days before the release's
   first successful workflow publish of that package, since npm expires a new
   configuration that has not published within two days; see
   [trusted publisher setup and expiry](https://docs.npmjs.com/trusted-publishers/#configuring-trusted-publishing).

Tag only after `npm view <name> version` succeeds and the owner confirms the
trusted publisher. A release tagged before this fails at that package's publish
step and, for edge-auth, before core, which pins it.

## Steps

For a version-only or changelog-only request, do only the applicable preparation.
Tagging and publishing follow only on the authorized release path.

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
   version: publish.yml skips a version npm already has. When core’s edge-auth
   pin changes, regenerate and commit `pnpm-lock.yaml`. When the helper’s Eve
   dependency changes, regenerate and commit `packages/connecta-eve/pnpm-lock.yaml`.
   Verify the affected filtered install with `--frozen-lockfile`.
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
5. If assembly stops before writing, resolve the reported input error and keep
   your tracked edits. If it fails or is interrupted after printing its recovery
   command, inspect staged and unstaged changes for `CHANGELOG.md` and `.changes/`.
   On a still-uncommitted attempt, use the printed command only if those changes
   all came from the interrupted assembly.
6. Review the assembled section, commit it with the deletions, and complete
   the release checks and PR review required by [AGENTS.md](../../../AGENTS.md#verification).
7. Before tagging, confirm every package publish.yml publishes exists on npm;
   for any that does not, complete [the first-publish bootstrap](#first-publish-of-a-new-package-name).
8. After merge, tag the merge commit `v<version>` (must equal `package.json`;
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
