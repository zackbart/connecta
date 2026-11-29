import { Effect } from "effect";
import { callerOf } from "./connector-caller.js";
import { validIdentityReference } from "./identity.js";
import { sentSecretsFor } from "./sent-secrets.js";
import { withDeadline } from "./timeout.js";
import type { AuthenticatedIdentity, AuthResult, Connector, ConnectorContext, ForwardableCredential } from "./types.js";

const KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^[\x21-\x7e]{1,16384}$/;

const VERIFY_DEADLINE_MS = 3_000;

type KeepAlive = (pending: Promise<unknown>) => void;
const ignore = (): void => {};
type Verify = (signal: AbortSignal, keepAlive: KeepAlive) => Promise<boolean>;

interface Admitted {
  readonly credential: ForwardableCredential;
  verify?: Verify | undefined;
  keepAlive?: KeepAlive | undefined;
  outcome?: Promise<boolean>;
  verified: boolean;
}

const deferred = new WeakMap<AuthResult, { credential: ForwardableCredential; verify: Verify }>();
const admitted = new WeakMap<AuthenticatedIdentity, Admitted>();

export function validForwardableKind(kind: unknown): kind is string {
  return typeof kind === "string" && KIND.test(kind);
}

function forwardableCredential(value: unknown): ForwardableCredential | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { kind, token } = value as Record<string, unknown>;
  if (!validForwardableKind(kind) || typeof token !== "string" || !TOKEN.test(token)) return undefined;
  return Object.freeze({ kind, token });
}

export function deferForwardableVerification(
  result: AuthResult,
  credential: ForwardableCredential,
  verify: Verify,
): AuthResult {
  deferred.set(result, { credential, verify });
  return result;
}

export function admitForwardableCredential(
  identity: AuthenticatedIdentity,
  result: AuthResult,
  keepAlive?: KeepAlive,
): void {
  if (!result.ok || identity.agent !== undefined || !validIdentityReference(identity.principal)) return;
  const pending = result.forwardable === undefined ? deferred.get(result) : undefined;
  const credential = forwardableCredential(pending ? pending.credential : result.forwardable);
  if (!credential) return;
  admitted.set(
    identity,
    pending ? { credential, verify: pending.verify, keepAlive, verified: false } : { credential, verified: true },
  );
}

function admittedFor(ctx: ConnectorContext, kind: string): Admitted | undefined {
  const caller = callerOf(ctx);
  if (!caller?.authenticated) return undefined;
  const { identity } = caller;
  if (identity.agent !== undefined || !validIdentityReference(identity.principal)) return undefined;
  const entry = admitted.get(identity);
  return entry?.credential.kind === kind ? entry : undefined;
}

export function forwardedCredentialFor(ctx: ConnectorContext, kind: string): ForwardableCredential | undefined {
  const entry = admittedFor(ctx, kind);
  return entry?.verified ? entry.credential : undefined;
}

function settle(entry: Admitted, verify: Verify): Promise<boolean> {
  const { keepAlive } = entry;
  entry.verify = entry.keepAlive = undefined;
  const hold: KeepAlive = (pending) => {
    try {
      keepAlive?.(pending.then(ignore, ignore));
    } catch {}
  };
  return withDeadline((signal) => verify(signal, hold), {
    timeoutMs: VERIFY_DEADLINE_MS,
    timeoutError: new Error("Forwarded credential verification timed out"),
  }).then(
    (verified) => (entry.verified = verified === true),
    () => false,
  );
}

export function verifiedForwardedCredential(
  ctx: ConnectorContext,
  kind: string,
): Promise<ForwardableCredential | undefined> {
  const entry = admittedFor(ctx, kind);
  if (!entry) return Promise.resolve(undefined);
  if (entry.verified) return Promise.resolve(entry.credential);
  if (entry.verify) entry.outcome = settle(entry, entry.verify);
  return (entry.outcome ?? Promise.resolve(false)).then((verified) => (verified ? entry.credential : undefined));
}

export function attachForwardedCredential(
  ctx: ConnectorContext,
  connector: Connector | undefined,
): Effect.Effect<void> {
  const kind = connector?.forwardCaller?.kind;
  if (kind === undefined || ctx.forwardedCredential !== undefined) return Effect.void;
  return Effect.promise(() => verifiedForwardedCredential(ctx, kind)).pipe(
    Effect.map((credential) => {
      if (!credential) return;
      sentSecretsFor(ctx).secret(credential.token);
      ctx.forwardedCredential = credential;
    }),
  );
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
