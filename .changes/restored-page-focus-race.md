---
type: fixed
---

The operator UI now reliably focuses the Connectors heading after browser Back from a connector's detail, and the destination heading after any navigation that changes the page kind (Back between two connectors' details still leaves focus in place). Previously, a render still pending from the page being left could spend the new page's focus request, or render the old page again, before the new page appeared. Keyboard focus was then left on the document body. A heading request a recovering page could not take no longer takes focus from a control the operator moved to before recovery finished. A heading the member page cannot show is no longer requested, and so no longer blocks a later notice from taking focus. An arrow key pressed on a connection-map node right after it takes focus now moves focus instead of being dropped.
