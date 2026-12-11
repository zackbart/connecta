import { Caller, serviceFor, setViewService } from "./runtime/call.js";
import type { AuthenticatedIdentity, ConnectorContext } from "./types.js";

export interface ConnectorCaller {
  identity: AuthenticatedIdentity;
  /**
   * Whether an inbound auth provider admitted this request. An open
   * deployment admits every request as `{ kind: "anonymous" }`, and that is
   * a caller without being anyone: code that acts *as* the caller downstream
   * refuses it. Any provider's `ok` counts — an interactive user, a bearer
   * with or without a subject, a Connecta-issued access token.
   */
  authenticated: boolean;
  /** The admitted pool: a person's at plain `/mcp`, or selected at `/agent/<pool>`. */
  pool?: string;
  /**
   * That pool's configured `owner`, the Workspace address an agent acts as
   * Core copies it from the admitted pool's config; no
   * request can set it, and humans never act as it.
   */
  poolOwner?: string;
}

const callerIdentities = new WeakSet<object>();

/** Mark a connector whose downstream identity depends on the admitted caller. */
export function tagCallerIdentity<C extends object>(connector: C): C {
  callerIdentities.add(connector);
  return connector;
}

/** Provider construction may wrap a connector in an inheriting object. */
export function usesCallerIdentity(connector: object): boolean {
  for (let current: object | null = connector; current; current = Object.getPrototypeOf(current) as object | null) {
    if (callerIdentities.has(current)) return true;
  }
  return false;
}

export function attachCaller(ctx: ConnectorContext, caller: ConnectorCaller | undefined): ConnectorContext {
  setViewService(ctx, Caller, caller);
  return ctx;
}
export function callerOf(ctx: ConnectorContext): ConnectorCaller | undefined {
  return serviceFor(ctx, Caller);
}
