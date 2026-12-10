---
type: added
---

The operator page can bind a shared credential's fields to secret sources. When the deployment configures `secretSources` and its vault stores bindings, each field of a maintainer's shared credential form switches between **Value** and **Reference**: pick a source by title and enter a reference. Fields in one credential may mix values and references, a bound field opens with its source and reference, and Test and save, Save without testing and a source's `failure: "source"` answer behave as the route defines. Personal credentials never offer references. The connector detail row lists the offered sources as `credential.secretSources: [{ id, title, scheme }]`, and the credential route's binding refusals now carry a `problem` (`secret_source_unknown`, `secret_reference_invalid`, `secret_reference_not_allowed`, `secret_references_unsupported`) that the page words for itself.
