---
type: changed
---

The `connecta/no-comments` lint rule now covers every JS and TS file in the repository. Its exemption for published JSDoc now covers parameters of exported functions. Files that still hold comments are named in `PENDING` in `scripts/comment-policy.mjs`; lint fails when a pending file has no comment left or an entry names no tracked source file.
