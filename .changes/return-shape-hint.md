---
type: changed
---

A program that returns nothing after a successful `call`, `search` or `describe` is told what that function returns (`{ data, format }` or `{ tools }`), so an agent that read `.results` instead of `.data.results` can fix the field instead of only being told to add a return.
