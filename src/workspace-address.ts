const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** Whether `value`, already trimmed, is a Workspace email address. */
export function isWorkspaceAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS.test(value);
}

/** The Workspace address a `subject` mapping answered with, trimmed; undefined for anything else. */
export function mappedAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const address = value.trim();
  return isWorkspaceAddress(address) ? address : undefined;
}
