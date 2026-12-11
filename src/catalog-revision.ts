const revisions = new WeakMap<object, number>();

export function catalogRevision(owner: object | undefined): number {
  return owner ? (revisions.get(owner) ?? 0) : 0;
}

export function advanceCatalogRevision(owner: object): void {
  revisions.set(owner, catalogRevision(owner) + 1);
}
