const requestAdmissionClosers = new WeakMap<object, () => void>();

export function bindRequestAdmissionClose(close: object, closeRequestAdmission: () => void): void {
  requestAdmissionClosers.set(close, closeRequestAdmission);
}

export function closeRequestAdmission(connecta: { close: object }): void {
  requestAdmissionClosers.get(connecta.close)?.();
}
