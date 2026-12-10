# Operator UI browser tests

Screenshots cover presentation only. Keep secret disclosure, auth and grant
boundaries, CSRF, identity fences, cancellation, request lifetime and error
sanitization in unit and server tests; keep keyboard and focus, XSS, real CSP
enforcement and popup lifetimes in browser specs. A screenshot cannot prove
these rules.

## Linux snapshots

The baselines are `*-linux.png` from `ubuntu-latest` with the lockfile's
Playwright Chromium. macOS runs routing and readiness checks but skips
screenshot comparison, and `pnpm run test:browser:snapshots` refuses non-Linux
hosts; never commit Darwin baselines. Missing baselines fail CI, and visual
comparisons never retry.

Without a matching Linux Chromium, use the manual **Operator snapshots**
workflow, which uploads baselines and never commits them:

```sh
git push origin <branch>
gh workflow run operator-snapshots.yml --ref <branch>
gh run download <run-id> --name operator-linux-snapshots \
  --dir test/browser/operator-visual.spec.ts-snapshots
```

Review the images, commit the intended changes and push; the normal browser job
must then pass against that commit. On a matching Linux host, run
`pnpm run test:browser:install --with-deps`, then
`pnpm run test:browser:snapshots`. `OPERATOR_VISUAL_INSPECT=1` keeps local
screenshots under the ignored `test-results/` without touching baselines.

## Fixtures

`test/fixtures/operator-visual.ts` builds the visual data through the current
server routes, and its Tokens agents are real slots in the deployment's store,
so the contract and `GET /ui/access-tokens` agree; only timestamps are fixed.
`operator-flows.spec.ts` runs production code over `listen()`, a real SQLite
file and loopback OAuth and downstream servers, intercepting only Clerk's own
traffic; it fails on CSP violations and unexpected network traffic. No
credential enters visual fixtures or baselines.
