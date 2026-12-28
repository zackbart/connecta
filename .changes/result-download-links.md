---
type: added
---

`results: { downloads: true }` lists `download_result`, which gives a caller a five-minute link, ended by its first complete download, that saves one of their stored results to a file with `curl`, optionally one JSON field and decoded from base64. A link accepts five starts, so a dropped transfer can be retried; a fetch refused for lack of memory answers 503 with `Retry-After` and gives its start back, up to 24 times per link. Off by default. Behind Cloudflare Access, `/download/*` needs a bypass; see [downloads](documentation/downloads.md).
