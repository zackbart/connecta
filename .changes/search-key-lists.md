---
type: changed
---

`search_tools` pages with `"compact"` or `"typescript"` schemas are about 15% smaller. A row no longer repeats its field names as `inputKeys`, `requiredInputKeys` and `outputKeys` when its schema text already shows them; a row with a field name that is not a plain identifier keeps the lists, and so do `"json"` rows and `connecta.search`.
