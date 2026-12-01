---
type: fixed
---

The Activity search no longer writes an abandoned input-method composition to `?q=` in Firefox. Firefox follows `compositionend` with a non-composing `input` carrying the same text, which pushed that text after a Back or other navigation had discarded the composition, and replaced the entry Forward would return to. That trailing `input` is now treated as part of the composition it ends, in Firefox's default mode and with Input Events Level 2 enabled. A composition that ends inside the same task as an earlier edit is also no longer lost: once a composition ends, `?q=` follows what the field holds, and a composition that leaves the query as it was adds no history entry, however the URL spells that query.
