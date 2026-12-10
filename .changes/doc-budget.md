---
type: changed
---

`pnpm run check:docs` now holds every Markdown file to a byte ceiling in `scripts/doc-budget.json`: listed agent-facing files at about 5% over their size when set, any other file at 12,000 B, with `CHANGELOG.md` exempt; a stale entry fails, and an overage names the fix.
