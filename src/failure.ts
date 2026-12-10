export function bestEffort(work: () => unknown): void {
  try {
    work();
  } catch {}
}

export function orAbsent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
