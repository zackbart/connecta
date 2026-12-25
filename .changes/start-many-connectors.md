---
type: changed
---

A deployment with many connectors of one provider starts in less time. Each provider schema is rendered to catalog JSON
Schema once per process and shared, and the setting descriptions behind `describeConfig()` tools and the operator Settings
page are built when first read. Configuration errors still fail at construction. The `inputSchema` and `outputSchema` of a
provider kit tool are now frozen, so code that edited one in place has to assign a changed copy. Recording operation
activity no longer copies every static tool schema on each operation, and a tool whose schema is frozen is validated
instead of served without argument checks.
