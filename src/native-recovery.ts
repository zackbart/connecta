import { carriedLinkAction } from "./authorization-handoff.js";
import type { ToolResult } from "./meta-tools.js";

export function nativeCallAction(
  action: { arguments?: Record<string, unknown>; purpose?: string },
  code: unknown,
  wireName: string,
): { tool: string; arguments: unknown; purpose: string } {
  const purpose =
    code === "destructive_tool_requires_approval"
      ? "Nothing was sent. Refresh the host's tool list, then call this tool only if the write is still wanted; the host asks for approval."
      : (action.purpose ?? "Retry the original native call.");
  return {
    tool: wireName,
    arguments: action.arguments?.args ?? {},
    purpose: `${purpose}${action.arguments?.argsRedacted ? " Resend the original arguments; sensitive fields were omitted." : ""}`,
  };
}

/** Adapt only Connecta error envelopes; successful downstream payloads stay untouched. */
export function nativeRecovery(result: unknown, wireName?: string): unknown {
  const response = result as ToolResult;
  const body = response?.structuredContent;
  if (!response?.isError || !body || typeof body.error !== "object" || !body.error) return result;
  const error = { ...(body.error as Record<string, unknown>) };
  const action = error.nextAction as
    | { tool?: string; arguments?: Record<string, unknown>; purpose?: string }
    | undefined;
  if (action?.tool === "search_tools" || (!action && error.code === "unknown_tool")) {
    error.nextAction = {
      host: "search",
      arguments: { query: action?.arguments?.query ?? wireName },
      purpose: action?.purpose,
    };
  } else if (action?.tool === "authorize_connector") {
    error.nextAction = carriedLinkAction(error) ?? action;
  } else if (action?.tool === "call_tool" || action?.tool === "call_destructive_tool") {
    error.nextAction = wireName
      ? nativeCallAction(action, error.code, wireName)
      : { host: "search", purpose: action.purpose };
  }
  // Recovery text already uses the native wording: native pools build it with
  // native route names. Only the address in retry text becomes the wire name.
  if (wireName && typeof error.operation === "string" && typeof error.retry === "string")
    error.retry = error.retry.replaceAll(error.operation, wireName);
  return {
    ...response,
    structuredContent: { ...body, error },
    content: [{ type: "text", text: JSON.stringify({ ...body, error }) }],
  };
}
