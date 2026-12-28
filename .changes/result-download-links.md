---
type: added
---

`results: { downloads: true }` lists `download_result`, which gives a caller a five-minute link, ended by its first complete download, that saves one of their stored results to a file with `curl`, optionally one JSON field and decoded from base64. Off by default. Behind Cloudflare Access, `/download/*` needs a bypass; see [downloads](documentation/downloads.md).
