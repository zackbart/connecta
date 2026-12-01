---
type: changed
---

The operator UI now moves focus to the new connector's heading whenever the path moves from one connector's detail to another's, by link, command palette, or browser Back and Forward. In 0.59.0, Back or Forward between two connectors' details left focus in place, so a keyboard or screen-reader user had no sign that the page now showed a different connector. Changing tabs within one connector (`#tools`, `#connection`, `#activity`), by click or by Back and Forward, still leaves focus where it is. The detail heading's element id is now `connectorHeading-<id>`, such as `connectorHeading-notes`, instead of `connectorHeading`, so a request for one connector's heading can never land on another connector's.
