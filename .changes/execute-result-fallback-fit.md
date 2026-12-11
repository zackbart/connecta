---
type: fixed
---

The bounded `{ truncated, preview, totalChars, hint }` fallback for a program return over `execute.maxResultChars` now serializes to at most the cap whenever the notice with an empty preview fits, and its `preview` is the longest prefix of the serialized return that fits, counting JSON escapes, ending on a whole character, never half of a surrogate pair. When the notice alone exceeds the cap, the preview is empty. Returns at or under the cap are unchanged.
