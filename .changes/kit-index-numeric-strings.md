---
type: fixed
---

A kit vendor's hatch `details` again shows a number carried in a query or form string, such as `limit`, `page` or a Tithe.ly form `amount`, as `type: number` rather than `type: string`. Effect 4.1 changed the pattern it renders for such numbers, so since the 4.1.5 upgrade these fields read as strings. Which requests the hatch admits is unchanged: no path parameter is affected, and query and body scalars are not type-checked. A refusal for an object or array passed to one of these fields now reads "expected number" where it read "expected string".
