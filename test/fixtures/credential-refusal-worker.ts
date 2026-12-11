import { CredentialVault } from "../../src/credentials.js";
import { memoryStorage } from "../../src/storage/memory.js";

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const refusalOf = (save: Promise<unknown>) =>
  save.then(
    () => "saved",
    (error: Error) => error.message,
  );

export default {
  async fetch() {
    const reported: unknown[] = [];
    addEventListener("unhandledrejection", (event) =>
      reported.push(((event as Event & { reason: Error }).reason).message),
    );
    const vault = new CredentialVault(memoryStorage(), VAULT_KEY);
    const refusals = [
      await refusalOf(vault.set("service", "  ", "operator")),
      await refusalOf(vault.set("service", "x".repeat(16_385), "operator")),
    ];
    const returnsRejectedPromise = async () => Promise.reject(new Error("adopted after the gap"));
    await returnsRejectedPromise().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return Response.json({ refusals, reported });
  },
};
