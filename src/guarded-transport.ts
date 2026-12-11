import { ConnectorCallError } from "./errors.js";

export interface GuardedTransport {
  readonly send: (url: URL, init: RequestInit, beforeDispatch?: () => void) => Promise<Response>;
  /** The owned sender invokes beforeDispatch at its last safe pre-send boundary. */
  readonly delaysDispatch?: true;
}

/** Internal request marker: only downstream-learned URL fetches set this. */
export const learnedDestination = Symbol("connecta.learnedDestination");
export type LearnedRequestInit = RequestInit & { [learnedDestination]?: URL };

let owned: GuardedTransport | undefined;

/** Runtime configuration, never request data. Returns the previous slot for isolated fixtures. */
export function configureGuardedTransport(transport: GuardedTransport | undefined): GuardedTransport | undefined {
  const previous = owned;
  owned = transport;
  return previous;
}

export function guardedTransport(write: boolean): GuardedTransport {
  if (owned) return owned;
  const node =
    typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair === "undefined" &&
    typeof process !== "undefined" &&
    process.versions?.node !== undefined;
  if (node && write) {
    throw new ConnectorCallError(
      "connector_call_failed",
      "Guarded writes on Node require the owned transport: serve with listen from @zackbart/connecta/node.",
      { retryable: false },
    );
  }
  return { send: (url, init) => globalThis.fetch(url, init) };
}

/** Legacy/fake senders dispatch immediately; the owned sender may first establish a tunnel. */
export function sendGuarded(
  transport: GuardedTransport,
  url: URL,
  init: RequestInit,
  beforeDispatch: () => void,
): Promise<Response> {
  if (transport.delaysDispatch) return transport.send(url, init, beforeDispatch);
  beforeDispatch();
  return transport.send(url, init);
}

/** SDK-authenticated token/registration/revocation POST, with no physical replay or redirect. */
export async function sendCredentialPost(
  input: string | URL,
  init: RequestInit,
  beforeDispatch: () => void = () => {},
): Promise<Response> {
  const transport = guardedTransport(true);
  try {
    if ((init.method ?? "GET").toUpperCase() !== "POST") throw new Error("Expected credential POST.");
    return await sendGuarded(transport, new URL(input), { ...init, redirect: "manual" }, beforeDispatch);
  } catch (error) {
    if (init.signal?.aborted) throw init.signal.reason;
    if (error instanceof ConnectorCallError) throw error;
    throw new ConnectorCallError(
      "connector_call_failed",
      "OAuth credential request did not return a confirmed response.",
      {
        retryable: false,
      },
    );
  }
}
