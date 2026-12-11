---
type: fixed
---

The public-key cache behind Cloudflare Access assertions, Vercel OIDC agent tokens and Google ID-token account checks times its periods on both the wall clock and `performance.now()` (one clock on Cloudflare Workers): a key set serves for five minutes at most and a refresh for an unknown `kid` is held off for thirty seconds at most, each ending as soon as either clock reaches its end, and the next read after a failed one is scheduled one second later at most, sooner if the wall clock has already passed that second. Token `exp`, `iat` and `nbf` checks still read the wall clock, since those claims are epoch times.
