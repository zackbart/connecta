---
type: fixed
---

The Worker example's hosted Notion connector now uses OAuth, which a maintainer connects in the operator UI, instead of a static bearer secret, and the stack no longer requires a downstream token. The Worker example's `wrangler dev` configuration uses the local `http://localhost:8787` origin, so local requests reach Access admission and the operator UI instead of redirecting to a placeholder HTTPS URL. `connecta init` publishes the generated project in one rename onto an exclusively created destination, so a path that appears while it stages the project is refused instead of replaced, and an interrupted init leaves the destination absent or complete.
