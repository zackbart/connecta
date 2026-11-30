---
type: fixed
---

The operator UI now reliably focuses the Connectors heading after browser Back from a connector's detail, and the destination heading after any navigation that changes the page kind (Back between two connectors' details still leaves focus in place). Previously, a render still pending from the page being left could spend the new page's focus request, or render the old page again, before the new page appeared. Keyboard focus was then left on the document body. A heading requested while the page is recovering still lands when automatic recovery succeeds, but only if the operator has done nothing in the meantime: any click, key press, focus move or leaving the tab cancels it, and it never lands after recovery gives up. A heading the member page cannot show is no longer requested, and so no longer blocks a later notice from taking focus. An arrow key pressed on a connection-map node right after it takes focus now moves focus instead of being dropped.
