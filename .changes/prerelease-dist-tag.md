---
type: changed
---

The publish workflow publishes each package under the npm dist-tag its own version names: a stable version goes to `latest` as before, and a prerelease such as `1.0.0-rc.1` goes to the dist-tag of its first prerelease identifier (`rc`), so `latest` stays on the last stable release until a stable version is published. A prerelease whose first identifier is not a plain lowercase word, or is `latest` or a word npm reads as a version range (`x`, `vx`), is refused before any package is published.
