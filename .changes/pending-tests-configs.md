---
type: changed
---

The Deadbolt and request-binding test fixtures, the package-surface, secret-source and write-provenance suites, and the Node Vitest config carry no prose comments: the rules they stated are held by Upstream citations and by new cases in the executor-requests, package-surface and write-provenance suites. The write-provenance Sheets timeout case now aborts only after its write reaches the server, so it passes when run alone. The purity suite also checks that `api()` stays free of the grant machinery and that every provider's eval deploy module loads in workerd.
