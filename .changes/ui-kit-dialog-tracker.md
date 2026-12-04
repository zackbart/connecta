---
type: fixed
---

The operator UI's Search and Appearance dialogs now handle Escape and Tab pressed right after they open, keep focus where the operator moves it inside them, and always leave the page once closed. Closed without moving to another page, they return focus to what had it before they opened, or to their own trigger when nothing did or that control is gone, and the Search input takes focus as the dialog shows. A palette pick or connector tab followed by a page link in the same task now writes both history entries, in order, with the link's page on top. Operators need do nothing.
