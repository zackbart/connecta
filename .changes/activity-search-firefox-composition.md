---
type: fixed
---

The Activity search no longer writes an abandoned input-method composition to `?q=` in Firefox. Firefox follows `compositionend` with a non-composing `input` carrying the same text, which pushed that text after a Back or other navigation had discarded the composition, and replaced the entry Forward would return to. That trailing `input` is now treated as part of the composition it ends.
