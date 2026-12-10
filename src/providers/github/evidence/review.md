# GitHub review

## Permissions

`lib/operations.ts` selects one fine-grained permission per admitted operation, from these references:

- `metadata:read`: [repositories](https://docs.github.com/en/rest/repos/repos#get-a-repository).
- `issues:read`: [issues](https://docs.github.com/en/rest/issues/issues), [comments](https://docs.github.com/en/rest/issues/comments), [labels](https://docs.github.com/en/rest/issues/labels).
- `pull_requests:read`: [pull requests](https://docs.github.com/en/rest/pulls/pulls), [reviews](https://docs.github.com/en/rest/pulls/reviews), [review comments](https://docs.github.com/en/rest/pulls/comments). PR commits need this, not `contents:read`.
- `contents:read`: [commits](https://docs.github.com/en/rest/commits/commits), [contents](https://docs.github.com/en/rest/repos/contents), [releases](https://docs.github.com/en/rest/releases/releases).
- `actions:read`: [workflows](https://docs.github.com/en/rest/actions/workflows), [runs](https://docs.github.com/en/rest/actions/workflow-runs), [jobs](https://docs.github.com/en/rest/actions/workflow-jobs).
- `checks:read`: [checks permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps#repository-permissions-for-checks).
- `statuses:read`: [commit statuses permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps#repository-permissions-for-commit-statuses).

## Vendor behavior

- A 403 proves a refusal, not its cause: GitHub answers 403 after repeated invalid credentials ([authenticating](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api)), secondary rate limits arrive unmarked, and policies refuse sufficient permissions. Permission headers describe the endpoint, not the token.
- A mint's 422 means validation failure or spam protection ([create an installation access token](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)).
- GitHub serves fork-network objects through the authorized parent repository, so confinement is by repository ID, not object origin.
- Omitting the contents path returns the root directory ([contents](https://docs.github.com/en/rest/repos/contents#get-repository-content)).
- Compare accepts cross-repository `USERNAME:BASE...USERNAME:HEAD` ([compare](https://docs.github.com/en/rest/commits/commits#compare-two-commits)), so an owner-prefixed basehead is refused. The PR list `head` filter takes `user:ref-name` ([list pull requests](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests)), and GitHub ignores a bare head.
- A merge can succeed over HTTP with `merged: false`.
- GitHub's 404 is ambiguous and proves no absence.
