import { inject } from "vitest";
import { remoteMcp } from "../../src/connectors/remote-mcp.js";
import { attachCallClassification } from "../../src/call-classification.js";
import { makeRegistry } from "../helpers.js";

export async function probeRemoteAttempt(
  challenge: string,
  operation: "write" | "read" | "resource",
  options: { signal?: AbortSignal } = {},
) {
  const control = inject("remoteMcpAttemptServer");
  const { origin, id } = await (await fetch(`${control}/${challenge}`, { method: "POST" })).json() as {
    origin: string;
    id: string;
  };
  const connector = remoteMcp("remote", { url: `${origin}/mcp`, versionNegotiation: "legacy", headers: { "x-probe": "fixture" } });
  const registry = makeRegistry([connector]);
  const ctx = registry.contextFor("remote", "https://connecta.example", undefined, { signal: options.signal ?? AbortSignal.timeout(10_000) });
  if (operation !== "write") attachCallClassification(ctx, "read");
  let error: unknown;
  try {
    if (operation !== "resource") await connector.listTools(ctx);
    await (operation === "resource"
      ? connector.readResource!("fixture://items", ctx)
      : connector.callTool(operation === "write" ? "create_item" : "list_items", {}, ctx));
  } catch (failure) {
    error = failure;
  } finally {
    await connector.closeScope?.(ctx);
  }
  const inspect = async () => await (await fetch(`${control}/${id}`)).json() as {
    received: string[];
    closed: number;
  };
  return { error, ...await inspect(), inspect };
}
