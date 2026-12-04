---
type: security
---

An open deployment's anonymous operator catalog (`/ui/api/config`, `/ui/data`, `/ui/connectors/<id>`) no longer names or probes a connector whose `members` omit it, including in pool `writes`, `unlisted` and a connector's `grantOwner`; only a real maintainer keeps every connector. A pool member's `/ui/api/config` no longer lists a pool's exact `writes` on a connector whose `members` withhold it, and names a connector's `grantOwner` only when the owner's `members` admit them, keeping the dependent listed without management actions otherwise. The connector matrix marks each write by the endpoint's actual refusal, so a read-only pool's ungranted write is struck through even when the pool grants another write as an exception.
