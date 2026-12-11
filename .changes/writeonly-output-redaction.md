---
type: fixed
---

Output redaction now treats a field whose `writeOnly` is not a boolean, such as `"true"`, `1` or `null`, as private, as argument echoes already did, and does the same for a reference it cannot follow within the tool's input schema: an external, missing or anchor `$ref`, a `$dynamicRef` or a `$recursiveRef`. Before, such a schema with no `writeOnly: true` elsewhere registered none of the call's arguments, so a downstream result or error that repeated one reached the caller unredacted. Every submitted value of such a call now joins its output redaction under the existing length rules: values of one to three characters match only as a whole field, four to seven also inside text, and eight or more also by any eight-character run. A schema that holds no `writeOnly` other than `false` and whose references all resolve within it still registers nothing, even when argument echoes withhold it as recursive or too large.
