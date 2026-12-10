import { onTestFinished, vi } from "vitest";
import { configureGuardedTransport } from "../../src/guarded-transport.js";

export function installOwnedTransport() {
  const send = vi.fn((url: URL, init: RequestInit) => {
    try {
      return Promise.resolve(globalThis.fetch(url, init));
    } catch (error) {
      return Promise.reject(error);
    }
  });
  const previous = configureGuardedTransport({ send });
  let active = true;
  const restore = () => {
    if (!active) return;
    active = false;
    configureGuardedTransport(previous);
  };
  onTestFinished(restore);
  return { send, restore };
}
