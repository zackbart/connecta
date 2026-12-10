# Frozen Google Discovery evidence

[manifest.json](./manifest.json) records the upstream URLs, revisions, SHA-256,
method counts and capture measurements reviewed for the shared Google step-2
prerequisite. The exact official bytes have one owner:
`src/providers/<name>/evidence/discovery.document.json`, pinned by each product's
`discovery.json`. Original documents never enter runtime imports or the package.

The inventory test validates those bytes against this manifest before
normalizing. The Forms #1009 drift-check case also pins its
canonical digests. A provider pin move fails these checks by design. In the
same reviewed PR, re-measure and update that product's manifest entry and
the Forms canonical digests when applicable, or retire the measurement.
Do not update these baselines independently of a reviewed pin move.
Historical originals remain recoverable from Git history.
The shared compiler derives deterministic OpenAPI in memory, separately from
original evidence and reviewed execution admission.
