const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** Whether `value`, already trimmed, is a Workspace email address. */
export function isWorkspaceAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS.test(value);
}
