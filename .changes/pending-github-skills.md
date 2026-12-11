---
type: changed
---

`src/github-skills.ts` carries no prose comments. The rules they stated are held by new cases in the skills-extension suite: the GitHub check lease is claimed for 30 s, or until 3 s past the request's deadline if that is sooner; a publish needs 2 s of the lease left; a renewed snapshot record never outlives its oldest row's 30-day expiry; intake checks a non-UTF-8 file for the token as the base64 blob a reader is served and a UTF-8 file as its text; a manifest built from a reused `SKILL.md` whose frontmatter holds a rotated token is refused before it is stored; and a reader waiting on another request's lease takes the sync over once that lease expires, within its own budget.
