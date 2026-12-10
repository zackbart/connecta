---
type: added
---

`deadboltSource()` from the new Node-only `@zackbart/connecta/deadbolt` subpath reads bound credential fields from Deadbolt through its CLI on the deployment's host. References must name the vault (`deadbolt://<vault>/<item>/<field>`), `otp` and `totp` fields are refused, and `allow` must name vaults or vault prefixes. The CLI runs with an argument list, no shell, closed stdin, `DEADBOLT_NO_UI=1` and a minimal environment that never carries a passphrase, in its own process group that an abort or the deadline kills, with output capped at 64 KiB and stderr discarded. Exit 3 maps to a retryable locked store, exit 4 to a refusal, and exit 1 to a missing entry or an unavailable daemon according to `deadbolt status --json`. The daemon must run unlocked as the same OS user as connecta.
