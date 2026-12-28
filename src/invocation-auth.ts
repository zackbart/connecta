import { bytesToHex } from "./bytes.js";
import { authCall, authFlow, registerAuth } from "./auth/native.js";
import { upwardStep } from "./upward.js";
import { runEdge } from "./runtime/run.js";
import { Effect } from "effect";
import { requestOwner } from "./runtime/request-scope.js";
import { cloneTool, sourceClassification } from "./tool-safety.js";
import type { Connector, ConnectorContext, ToolDef } from "./types.js";

const checks = new WeakMap<
  Connector,
  {
    callTool: Connector["callTool"];
    check: (ctx: ConnectorContext) => Promise<void>;
  }
>();

export function registerInvocationAuth(connector: Connector, check: (ctx: ConnectorContext) => Promise<void>): void {
  checks.set(connector, { callTool: connector.callTool, check });
}

/**
 * Local credential resolution only, before entering any connector call.
 * `callTool` is the function the invocation will invoke, read once.
 */
export function resolveInvocationAuthEffect(
  connector: Connector,
  callTool: Connector["callTool"],
  ctx: ConnectorContext,
): Effect.Effect<void, unknown> {
  return Effect.suspend(() => {
    const entry = checks.get(connector);
    return entry?.callTool === callTool ? authCall<void>(entry.check, [ctx]) : Effect.void;
  });
}

const storedCredentialReads = new WeakMap<Connector, (ctx: ConnectorContext) => Promise<void>>();

/** `read` reads the credential `peekCatalog` would read for this caller, and nothing a deployment function resolves. */
export function registerStoredCredentialRead(
  connector: Connector,
  read: (ctx: ConnectorContext) => Promise<void>,
): void {
  storedCredentialReads.set(connector, read);
}

/**
 * Put the credential a peek at this connector will read into the request's secret set, so scans of
 * other catalogs that start afterwards already look for it. The peek itself reports any failure.
 */
export function readStoredCredentialEffect(connector: Connector, ctx: ConnectorContext): Effect.Effect<void> {
  return Effect.suspend(() => {
    const read = storedCredentialReads.get(connector);
    return read ? authCall<void>(read, [ctx]) : Effect.void;
  }).pipe(Effect.catchCause(() => Effect.void));
}

export const RECONCILE_CALL_RETRY =
  "This call may have partially run. Reconcile its target before retrying after the operator completes recovery.";

export interface ReplayRead {
  address: string;
  digest: string;
}
interface EnteredCall {
  address: string;
  classification: "read" | "write";
  fresh: boolean;
  definition: ToolDef;
}
function requestFor(scope: object) {
  return requestOwner(scope).retained.invocations;
}

/** Bind the verdict, annotation facts and schemas used for this call. */
export async function classificationDigest(definition: ToolDef): Promise<string> {
  try {
    const schema = { inputSchema: definition.inputSchema, outputSchema: definition.outputSchema };
    const annotations = Object.entries(definition.annotations ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        classification: definition.classification,
        source: sourceClassification(definition),
        annotations,
        schema,
      }),
    );
    return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  } catch {
    return "";
  }
}

/** Called by the host immediately before callTool, using its private scope. */
export function recordCallEntry(scope: object, call: Omit<EnteredCall, "definition">, definition: ToolDef): void {
  requestFor(scope).entered.push({ ...call, definition: cloneTool(definition) });
}

export function bindReplayReads(scope: object, reads: ReplayRead[]): void {
  requestFor(scope).retryReads = new Map(reads.map((read) => [read.address, read.digest]));
}

export function replayClassificationDigest(scope: object, address: string): string | undefined {
  return requestFor(scope).retryReads.get(address);
}

/** Eligibility comes from invocation control flow, never error fields. */
export function recordAuthFailure(scope: object, connector: string, eligible: boolean): void {
  const failures = requestFor(scope).authFailures;
  failures.set(connector, eligible && failures.get(connector) !== false);
}

export function authRecoveryFacts(
  scope: object,
  connector: string,
): Promise<{
  writeEntered: boolean;
  unsafeEntered: boolean;
  eligible: boolean;
  reads: ReplayRead[];
}> {
  return runEdge(authRecoveryFactsNative(scope, connector));
}
const authRecoveryFactsNative = /* @__PURE__ */ registerAuth(authRecoveryFacts, (scope: object, connector: string) =>
  authFlow<Awaited<ReturnType<typeof authRecoveryFacts>>>(function* () {
    const facts = requestFor(scope);
    const writeEntered = facts.entered.some((call) => call.classification === "write");
    const reads = new Map<string, string>();
    let unsafeEntered = writeEntered;
    for (const call of facts.entered) {
      const digest = yield* upwardStep(authCall<string>(classificationDigest, [call.definition]));
      unsafeEntered ||= !call.fresh || !digest || (reads.has(call.address) && reads.get(call.address) !== digest);
      reads.set(call.address, digest);
    }
    return {
      writeEntered,
      unsafeEntered,
      eligible: !unsafeEntered && facts.authFailures.get(connector) === true,
      reads: [...reads].map(([address, digest]) => ({ address, digest })),
    };
  }),
);
