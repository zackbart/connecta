---
type: added
---

`githubSkills()` takes `tokenIdentity` beside a token function whose tokens rotate but always read the same contents, such as GitHub App installation tokens. Snapshots are stored under the identity instead of under each token, so a new token revalidates the stored snapshot with one request instead of downloading the directory again, a failed check keeps serving it, and a process that has not resolved a token yet serves it when the function fails. Without `tokenIdentity`, partitions stay per token as before.
