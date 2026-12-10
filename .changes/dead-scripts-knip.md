---
type: removed
---

Remove unused one-off scripts (the Access agent-bypass probe, the sent-secrets benchmark, the Google index measurements and the Codex fidelity capture) and the `redactBeforeCut` alias of `redactSentSecrets`; `check:unused` now runs Knip in full mode, so an unreferenced script or eval file fails it.
