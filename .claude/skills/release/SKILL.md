---
name: release
description: Prepare a version bump or changelog, or cut an authorized connecta release by assembling fragments, running release:check, tagging, and publishing a GitHub Release.
---

# Release connecta

Tagging and publishing need the owner's authorization under
[AGENTS.md's agent policy](../../../AGENTS.md#agent-policy). For a version-only or
changelog-only request, do only the preparation.

A GitHub Release runs [publish.yml](../../../.github/workflows/publish.yml), which
publishes `@zackbart/edge-auth`, `@zackbart/connecta-eve` and `@zackbart/connecta`.
Core and the Eve helper share every version and tag; edge-auth keeps its own.
Each package goes to the dist-tag its version names: `latest` when stable, else
the first prerelease word (`1.0.0-rc.1` → `rc`); publish.yml refuses any other
prerelease before publishing. Promote by releasing the stable version: only a
stable version moves `latest`.

## First publish of a new package name

publish.yml authenticates only through npm trusted publishing, and npm attaches
a trusted publisher only to an existing package. Before tagging a release that
publishes a name `npm view <name> version` reports as E404, stop and ask the
owner to:

1. Publish a placeholder such as `0.0.0` by hand with npm login and 2FA, then
   deprecate it, so the real version goes out through the workflow with
   provenance.
2. Add the trusted publisher on npm: repository `zackbart/connecta`, workflow
   `publish.yml`, with **Allow npm publish** enabled. Add it no more than two
   days before the first workflow publish; npm expires an unused configuration
   after two days ([trusted publisher setup](https://docs.npmjs.com/trusted-publishers/#configuring-trusted-publishing)).

If a publish reports a trusted-publisher problem on an existing package, the
owner repairs the npm setting before the same release is retried. Never publish
a placeholder or bump a version to work around a failed publish.

## Steps

1. Branch from `origin/main` and run `pnpm version <version> --no-git-tag-version`.
   `pnpm run release:check` (Node 24) names every other file that must follow
   the version.
2. Bump edge-auth only when its published contents changed since the version on
   npm: move `packages/edge-auth/package.json`, core's exact dependency and its
   README's History section together. publish.yml skips a version npm already
   has, so changed contents under a published version never ship.
3. When updating Eve, change its devDependency pin, supported peer range and
   `pnpm-workspace.yaml`'s `minimumReleaseAgeExclude` entry together.
4. Sweep release-status wording in `README.md`, `guides/`, `documentation/` and
   both package READMEs for `pending`, `coming in`, `planned` and `awaiting
   publication`. Write "available from <version>" for shipped features; keep
   unmerged work planned and historical migration instructions.
5. Write the narrative to a file outside the repository: paragraphs, no
   headings, saying what changes, what breaks and what deployments can ignore.
6. Commit `CHANGELOG.md` and `.changes/`, then run
   `pnpm run changelog:assemble --version <version> --narrative <file>`. If it
   fails after printing a recovery command, use that command only when every
   uncommitted change to those paths came from the failed assembly.
7. Review the assembled section, commit it with the deleted fragments, run
   `pnpm run release:check` again, and get the PR reviewed.
8. After merge, confirm with the owner that every package whose new version
   publish.yml must publish exists on npm and has a trusted publisher that
   allows direct publish; a missing one fails mid-release. Then tag the merge commit
   `v<version>` and publish a GitHub Release (a pre-release for a
   prerelease) with that version's `CHANGELOG.md` section. To finish a partial
   or failed publish, rerun publish.yml with `workflow_dispatch` and the
   existing tag; never retag.

Leave released `CHANGELOG.md` sections unchanged.
