---
type: fixed
---

The operator UI now writes each navigation's history entry in the order the operator acts, before the new page shows, so the last link, palette pick, tab or Back decides the page and Back returns through the pages in the order they were opened. Previously, under load, a page could show before its history entry was written, so Back skipped it; quick clicks in the top bar and on a page could reach history out of order; a link clicked while its page was being replaced could do nothing; and a late address correction could replace a newer entry. Section links, page links and connection-map nodes are now followed by the browser router in the click itself, and a palette pick, tab or list/matrix switch that a later action has overtaken is dropped instead of being written on top of it. A route change is applied from the address the browser holds when the change is applied.
