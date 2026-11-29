import { callerOf } from "./connector-caller.js";
import { validIdentityReference } from "./identity.js";
import type { AuthenticatedIdentity, ConnectorContext, ForwardableCredential } from "./types.js";

const KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^[\x21-\x7e]{1,16384}$/;

const admitted = new WeakMap<AuthenticatedIdentity, ForwardableCredential>();

export function validForwardableKind(kind: unknown): kind is string {
  return typeof kind === "string" && KIND.test(kind);
}

function forwardableCredential(value: unknown): ForwardableCredential | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { kind, token } = value as Record<string, unknown>;
  if (!validForwardableKind(kind) || typeof token !== "string" || !TOKEN.test(token)) return undefined;
  return Object.freeze({ kind, token });
}

export function admitForwardableCredential(identity: AuthenticatedIdentity, value: unknown): void {
  const credential = forwardableCredential(value);
  if (credential && identity.agent === undefined && validIdentityReference(identity.principal))
    admitted.set(identity, credential);
}

export function forwardedCredentialFor(ctx: ConnectorContext, kind: string): ForwardableCredential | undefined {
  const caller = callerOf(ctx);
  if (!caller?.authenticated) return undefined;
  const { identity } = caller;
  if (identity.agent !== undefined || !validIdentityReference(identity.principal)) return undefined;
  const credential = admitted.get(identity);
  return credential?.kind === kind ? credential : undefined;
}

export const CALLER_HEADERS = {
  "cf-access-jwt-assertion": { header: "Cf-Access-Jwt-Assertion", scheme: null },
  authorization: { header: "Authorization", scheme: "Bearer" },
} as const satisfies Record<string, { header: string; scheme: string | null }>;

export type CallerHeader = keyof typeof CALLER_HEADERS;

export function validCallerHeader(header: unknown): header is CallerHeader {
  return typeof header === "string" && Object.hasOwn(CALLER_HEADERS, header);
}

/** `value` when it is exactly an HTTPS origin, without path, query or fragment. */
export function exactHttpsOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.href === `${url.origin}/` ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
