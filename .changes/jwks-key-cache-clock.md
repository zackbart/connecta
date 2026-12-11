---
type: fixed
---

The public-key cache behind Cloudflare Access assertions, Vercel OIDC agent tokens and Google ID-token account checks measures each of its periods on both clocks: a key set serves for five minutes of elapsed time at most, an unknown `kid` refreshes the set at most once per thirty seconds of elapsed time, and the next read after a failed one starts one second of elapsed time later at most, and each period also ends as soon as the wall clock passes its end. Token `exp`, `iat` and `nbf` checks still read the wall clock, since those claims are epoch times.
