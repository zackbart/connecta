const requestAdmissionClosers = new WeakMap<object, () => void>();

export function bindRequestAdmissionClose(registry: object, closeRequestAdmission: () => void): void {
  requestAdmissionClosers.set(registry, closeRequestAdmission);
}

export function closeRequestAdmission(connecta: { registry: object }): void {
  requestAdmissionClosers.get(connecta.registry)?.();
}
