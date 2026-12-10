import { failureRecord, logFailure } from "../operator-record.js";
import { Effect } from "effect";
import { claimConnectorScopeCleanup } from "../connector-scope.js";
import { credentialTestRule, describeCredentialTestMismatch, storedCredentialShape } from "../credential-rules.js";
import {
  credentialFailureClass,
  credentialTestOutcome,
  writeVerification,
  type CredentialVerification,
} from "../credential-verification.js";
import { closeScope } from "../runtime/connector-scope.js";
import { withDeadlineEffect } from "../runtime/run.js";
import type { CredentialBindings } from "../credential-contract.js";
import { offersReferences, readCandidateIn, type StoredCredential } from "../credential-reads.js";
import { ConnectorCallError } from "../errors.js";
import { secretSourceMap, unresolvableBinding } from "../secret-resolution.js";
import { admitReference, type SecretSources } from "../secret-source.js";
import type { ConnectorCredentialConfig, ConnectorCredentialValues, CredentialFailureClass } from "../types.js";
import { Answer, authorizedPerson, refuse, serveOperator, managementRegistry } from "./operator.js";
import { boundedText, mayManageConnector, isSameOrigin, msg, privateJson, type RouteContext } from "./shared.js";

interface CredentialInput {
  kind: "single" | "multiple";
  values: ConnectorCredentialValues;
  bindings: CredentialBindings;
}

/** A test's result: `ok`, the vendor's failure class, or a secret source that produced no value. */
type TestOutcome = "ok" | CredentialFailureClass | { failure: "source"; message: string; retryable: boolean };

type CredentialBody = { value?: unknown; values?: unknown; binding?: unknown; bindings?: unknown };

const MAX_REFERENCE_CHARS = 2_048;

/**
 * How a save treats its value. `test` tests the candidate in memory and
 * stores it only if the test passes; `skip` stores it unverified, which is
 * also what a body without `verify` asks for.
 */
type SaveMode = "test" | "skip";

/** The longest body, in characters, a credential write accepts. */
const MAX_BODY_CHARS = 20_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A binding as sent, checked for shape only; the source and allowlist come later. */
function bindingInput(field: string, raw: unknown): { source: string; reference: string } | string {
  if (!isObject(raw) || typeof raw.source !== "string" || typeof raw.reference !== "string") {
    return `${field} must be bound as { source, reference }`;
  }
  const reference = raw.reference.trim();
  if (!reference || reference.length > MAX_REFERENCE_CHARS) {
    return `${field} needs a reference of 1 to ${MAX_REFERENCE_CHARS} characters`;
  }
  return { source: raw.source, reference };
}

/** Why a binding was refused, as a closed set the operator page words for itself. */
type ReferenceProblem =
  | "secret_reference_invalid"
  | "secret_reference_not_allowed"
  | "secret_source_unknown"
  | "secret_references_unsupported";

function refuseReference(error: string, problem: ReferenceProblem): Effect.Effect<never, Answer> {
  return Effect.fail(new Answer(privateJson({ error, problem }, { status: 400 })));
}

/** Field-by-field checks, in words the Credentials page shows as written. */
function credentialInput(
  body: CredentialBody,
  config: ConnectorCredentialConfig,
): Effect.Effect<CredentialInput, Answer> {
  if (!config.fields?.length) {
    if (body.binding !== undefined) {
      if (body.value !== undefined) return refuse("send either value or binding, not both", 400);
      const binding = bindingInput("value", body.binding);
      return typeof binding === "string"
        ? refuseReference(binding, "secret_reference_invalid")
        : Effect.succeed({ kind: "single", values: {}, bindings: { value: binding } });
    }
    if (typeof body.value !== "string" || !body.value.trim()) {
      return refuse("value must be a non-empty string", 400);
    }
    return Effect.succeed({ kind: "single", values: { value: body.value }, bindings: {} });
  }
  if (body.values !== undefined && !isObject(body.values)) return refuse("values must be an object", 400);
  if (body.bindings !== undefined && !isObject(body.bindings)) return refuse("bindings must be an object", 400);
  if (body.values === undefined && body.bindings === undefined) return refuse("values must be an object", 400);
  const rawValues = (body.values ?? {}) as Record<string, unknown>;
  const rawBindings = (body.bindings ?? {}) as Record<string, unknown>;
  const expected = new Set(config.fields.map((field) => field.name));
  const unexpected = [...Object.keys(rawValues), ...Object.keys(rawBindings)].find((field) => !expected.has(field));
  if (unexpected) {
    return refuse(`unexpected credential field "${unexpected}"`, 400);
  }
  const values: ConnectorCredentialValues = {};
  const bindings: CredentialBindings = {};
  for (const field of config.fields) {
    if (Object.hasOwn(rawBindings, field.name)) {
      if (Object.hasOwn(rawValues, field.name)) {
        return refuse(`${field.name} must hold either a value or a reference, not both`, 400);
      }
      const binding = bindingInput(field.name, rawBindings[field.name]);
      if (typeof binding === "string") return refuseReference(binding, "secret_reference_invalid");
      bindings[field.name] = binding;
      continue;
    }
    const value = rawValues[field.name];
    if (typeof value !== "string" || !value.trim()) {
      return refuse(`${field.name} must be a non-empty string`, 400);
    }
    values[field.name] = value;
  }
  return Effect.succeed({ kind: "multiple", values, bindings });
}

/**
 * Whether these bindings may be saved here: a vault that stores them, a
 * shared credential, and for each one a configured source whose syntax and
 * allowlist admit the reference. Nothing is resolved.
 */
function admitBindings(
  bindings: CredentialBindings,
  sources: SecretSources,
  context: { vaultStoresBindings: boolean; personal: boolean },
): Effect.Effect<void, Answer> {
  const bound = Object.entries(bindings);
  if (bound.length === 0) return Effect.void;
  if (context.personal) return refuse("secret references are available only on shared credentials", 403);
  if (!context.vaultStoresBindings) {
    return refuseReference("this credential vault does not store secret references", "secret_references_unsupported");
  }
  for (const [field, binding] of bound) {
    const source = sources.get(binding.source);
    if (!source) return refuseReference(`${field}: unknown secret source "${binding.source}"`, "secret_source_unknown");
    const admitted = admitReference(source, binding.reference);
    if (admitted === "invalid") {
      return refuseReference(
        `${field}: the reference is not valid for secret source "${source.title}"`,
        "secret_reference_invalid",
      );
    }
    if (admitted === "outside_allowlist") {
      return refuseReference(
        `${field}: secret source "${source.title}" does not allow that reference`,
        "secret_reference_not_allowed",
      );
    }
  }
  return Effect.void;
}

function readCredentialInput(
  request: Request,
  config: ConnectorCredentialConfig,
): Effect.Effect<{ input: CredentialInput; verify: SaveMode }, Answer> {
  return Effect.gen(function* () {
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return yield* refuse("Content-Type must be application/json", 415);
    }
    const raw = yield* Effect.promise(() => boundedText(request, MAX_BODY_CHARS));
    if (raw === undefined) return yield* refuse("request body is too large", 413);
    let body: (CredentialBody & { verify?: unknown }) | null;
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return yield* refuse("invalid JSON body", 400);
    }
    // `null` parses, but a credential cannot be read from it.
    if (body === null) return yield* refuse("invalid JSON body", 400);
    if (body.verify !== undefined && body.verify !== "test" && body.verify !== "skip") {
      return yield* refuse('verify must be "test" or "skip"', 400);
    }
    const input = yield* credentialInput(body, config);
    return { input, verify: body.verify ?? "skip" };
  });
}

/** The test hook's refusal when the declared shape picks none, in the page's words. */
function untestable(mismatch: ReturnType<typeof credentialTestRule>["mismatch"]): Effect.Effect<never, Answer> {
  return refuse(
    mismatch
      ? "this connector cannot test its credential: " + describeCredentialTestMismatch(mismatch)
      : "this connector does not support credential testing",
    400,
  );
}

function credentialRequest(
  context: RouteContext,
  connectorId: string,
  action: string | undefined,
): Effect.Effect<Response, Answer> {
  const { request, baseUrl, opts } = context;
  return Effect.gen(function* () {
    const vault = opts.config.vault;
    if (!vault) return yield* refuse("credential storage is not configured", 503);
    const sources = secretSourceMap(opts.config.secretSources);
    if (!isSameOrigin(request, baseUrl)) {
      return yield* refuse("same-origin request required", 403);
    }
    const authz = yield* authorizedPerson(context, "credential management");
    const registry = yield* managementRegistry(context, authz);

    const connector = registry.getConnector(connectorId);
    const credential = connector?.credential;
    if (!connector || !credential) return yield* refuse("unknown credential slot", 404);
    if (!mayManageConnector(opts, authz, connector)) {
      return yield* refuse("credential management is not permitted", 403);
    }
    const personal = connector.authScope === "personal";
    if (personal && !authz.principalKey) return yield* refuse("forbidden", 403);
    const owner = personal ? authz.principalKey : undefined;
    const updatedBy = authz.identity.principal
      ? `${authz.identity.principal.namespace}:${authz.identity.principal.id}`
      : (authz.actor.id ?? authz.actor.kind);

    /**
     * Run the connector's test hook on `candidate` — the stored credential or
     * an unsaved candidate, which stays in this request's memory. Bound
     * fields are resolved first, under each source's own deadline and before
     * the deployment's probe deadline starts, so a slow source is never
     * reported as the vendor's timeout. The test's context reads `candidate`,
     * never the vault, and the hook and `ctx.credential` both see the
     * resolved values, resolved once. Settles to an outcome and never fails:
     * whatever goes wrong is the test's result, not the route's. A secret
     * source that cannot produce a value settles to `source` with the
     * resolution's own message, which names the field and the source (by id
     * when the deployment no longer configures it) and never the reference
     * or the store's text; the vendor is not asked. Each run
     * gets its own context and request scope, so concurrent tests share no
     * connection.
     *
     * Otherwise only the class leaves. A hook's message, and anything it
     * throws, can quote the downstream's reply, and that reply can quote the
     * credential it just rejected — so neither the page nor the log repeats
     * it (INV-6): the page says fixed copy for the class, and the log records
     * a failure's class.
     */
    const runTest = (mode: "single" | "multiple", candidate: StoredCredential) => {
      const refused = unresolvableBinding(sources, candidate, { config: credential, personal, operator: true });
      return (refused ? Effect.fail(refused) : resolveAndTest(mode, candidate)).pipe(
        Effect.catch((error) =>
          Effect.succeed<TestOutcome>({ failure: "source", message: error.message, retryable: error.retryable }),
        ),
        Effect.map((outcome): TestOutcome => {
          if (outcome !== "ok")
            logFailure(opts.config.logger, "credential test failed", failureRecord({ connector: connectorId }));
          return outcome;
        }),
      );
    };
    const resolveAndTest = (
      mode: "single" | "multiple",
      candidate: StoredCredential,
    ): Effect.Effect<TestOutcome, ConnectorCallError> => {
      const request = {};
      readCandidateIn(request, candidate);
      return Effect.tryPromise({
        try: async (signal) =>
          (await registry.contextFor(connectorId, baseUrl, request, { signal }).credential!.getAll())!,
        catch: (error) => error,
      }).pipe(
        Effect.matchEffect({
          onFailure: (error): Effect.Effect<TestOutcome, ConnectorCallError> => {
            if (error instanceof ConnectorCallError) return Effect.fail(error);
            logFailure(opts.config.logger, "credential test threw", failureRecord({ connector: connectorId }, error));
            return Effect.succeed(credentialFailureClass(error));
          },
          onSuccess: (values) => runHook(mode, request, values),
        }),
      );
    };
    const runHook = (mode: "single" | "multiple", request: object, values: ConnectorCredentialValues) => {
      const timeoutError = new Error("credential test timed out");
      return withDeadlineEffect(
        (signal) => {
          const ctx = registry.contextFor(connectorId, baseUrl, request, { signal });
          const releaseCleanup = claimConnectorScopeCleanup(ctx, connectorId);
          return Effect.tryPromise({
            try: async (): Promise<TestOutcome> => {
              const result =
                mode === "multiple"
                  ? await connector.testCredentials!(values, ctx)
                  : // The single-value shape guarantees this key.
                    await connector.testCredential!(values.value!, ctx);
              // A hook that turned the deadline's abort into a result still ran out of time.
              return signal.reason === timeoutError ? "timeout" : credentialTestOutcome(result);
            },
            catch: (error) => (signal.reason === timeoutError ? timeoutError : error),
          }).pipe(
            // The scope closes here, once, however the test ends: a hook that
            // never settles is interrupted by the deadline, and a cleanup in
            // its Promise would never run (INV-7).
            Effect.ensuring(
              Effect.suspend(() => {
                releaseCleanup();
                return closeScope(connector, ctx, context.defer);
              }),
            ),
          );
        },
        { timeoutMs: opts.config.discovery.probeTimeoutMs, timeoutError },
      ).pipe(
        Effect.catch((error) => {
          if (error === timeoutError) return Effect.succeed("timeout" as const);
          logFailure(opts.config.logger, "credential test threw", failureRecord({ connector: connectorId }, error));
          return Effect.succeed(credentialFailureClass(error));
        }),
      );
    };
    /**
     * Record what was observed about the save with `revision`, or (`null`)
     * forget it, in the connector's own owner-partitioned storage. A save
     * without a revision (a vault that keeps none) is never recorded. Best
     * effort: a lost record only leaves status saying the credential is not
     * verified, so it never fails the request.
     */
    const record = (outcome: CredentialVerification["outcome"] | null, revision?: string) =>
      Effect.promise(async () =>
        outcome && !revision
          ? undefined
          : writeVerification(registry.contextFor(connectorId, baseUrl).storage, outcome, revision).catch(
              (error: unknown) =>
                void logFailure(
                  opts.config.logger,
                  "credential verification record failed",
                  failureRecord({ connector: connectorId }, error),
                ),
            ),
      );

    if (action === "test") {
      if (request.method !== "POST") return yield* refuse("method not allowed", 405);
      // The declared credential shape picks the hook — the same single rule the
      // Credentials page asks for its Test affordance, so a shown button reaches
      // that reads the shape the credential was stored in.
      const { mode, mismatch } = credentialTestRule(connector);
      if (!mode) return yield* untestable(mismatch);
      // One envelope read gives both the values tested and the revision of
      // the save they came from, so the record can never vouch for another
      // save. A vault without snapshots is tested but never recorded.
      const stored = yield* Effect.tryPromise({
        try: async (): Promise<
          | { values: ConnectorCredentialValues | null; bindings: CredentialBindings }
          | { values: ConnectorCredentialValues; bindings: CredentialBindings; metadata: { revision?: string } }
        > => {
          if (!vault.snapshot) return { values: await vault.getAll(connectorId, owner), bindings: {} };
          const snapshot = await vault.snapshot(connectorId, owner);
          if (!snapshot) return { values: null, bindings: {} };
          return {
            values: snapshot.values,
            bindings: offersReferences(vault) ? (snapshot.bindings ?? {}) : {},
            metadata: snapshot.metadata,
          };
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => {
          logFailure(opts.config.logger, "credential test threw", failureRecord({ connector: connectorId }, error));
          return Effect.succeed(undefined);
        }),
      );
      if (!stored) return privateJson({ ok: false, failure: "failed" });
      const shape = storedCredentialShape(credential, stored.values && { ...stored.values, ...stored.bindings });
      // Both refusals are the route's own words, and each carries the
      // problem kind the page keys its copy and fix prompt off.
      if (shape.state === "missing") {
        return privateJson(
          {
            error:
              mode === "multiple"
                ? "configure the credentials before testing them"
                : "configure the credential before testing it",
            problem: "credential_required",
          },
          { status: 409 },
        );
      }
      if (shape.state === "mismatch") {
        return privateJson({ error: shape.message, problem: "credential_mismatch" }, { status: 409 });
      }
      const outcome = yield* runTest(mode, { values: stored.values!, bindings: stored.bindings });
      if (typeof outcome === "object") return privateJson({ ok: false, ...outcome });
      if ("metadata" in stored) yield* record(outcome, stored.metadata.revision);
      return privateJson(outcome === "ok" ? { ok: true } : { ok: false, failure: outcome });
    }

    if (action) return yield* refuse("not found", 404);
    if (request.method === "PUT") {
      const { input, verify } = yield* readCredentialInput(request, credential);
      yield* admitBindings(input.bindings, sources, { vaultStoresBindings: offersReferences(vault), personal });
      const bound = Object.keys(input.bindings).length > 0;
      if (verify === "test") {
        // Test then save: the candidate is tested in memory and stored only
        // if the test passes. A failure stores nothing and names its class;
        // the operator may still save it unverified with `verify: "skip"`,
        // so an outage at the vendor never blocks a replacement.
        const { mode, mismatch } = credentialTestRule(connector);
        if (!mode) return yield* untestable(mismatch);
        const outcome = yield* runTest(mode, { values: input.values, bindings: input.bindings });
        if (typeof outcome === "object") return privateJson({ saved: false, ...outcome });
        if (outcome !== "ok") return privateJson({ saved: false, failure: outcome });
      }
      const metadata = yield* Effect.tryPromise({
        try: () =>
          bound && offersReferences(vault)
            ? vault.setBound(connectorId, input.values, input.bindings, updatedBy, owner)
            : input.kind === "single"
              ? vault.set(connectorId, input.values.value!, updatedBy, owner)
              : vault.setAll(connectorId, input.values, updatedBy, owner),
        catch: (error) => error,
      }).pipe(Effect.catch((error) => refuse(msg(error), 400)));
      // The write's own revision: a concurrent save cannot lend it one.
      const { revision, ...saved } = metadata;
      const verification = yield* record(verify === "test" ? "ok" : "unverified", revision);
      yield* Effect.promise(() => registry.invalidateStored(connectorId));
      return privateJson({ saved: true, credential: saved, ...(verification ? { verification } : {}) });
    }
    if (request.method === "DELETE") {
      // Clearing nothing is refused, as testing nothing is, so the route
      // agrees with the operator contract, which offers `clear` only once a
      // value is stored in the caller's partition. A value that cannot
      // be read may still be cleared: removing it is how one recovers.
      const stored = yield* Effect.tryPromise({
        try: () => vault.metadata(connectorId, owner),
        catch: (error) => error,
      }).pipe(Effect.orElseSucceed(() => "unreadable" as const));
      if (stored === null) {
        return privateJson(
          { error: "no credential is stored to clear", problem: "credential_required" },
          { status: 409 },
        );
      }
      yield* Effect.promise(() => vault.delete(connectorId, owner));
      // A record about a value no longer stored would match nothing anyway;
      // removing it keeps the partition clean.
      yield* record(null);
      yield* Effect.promise(() => registry.invalidateStored(connectorId));
      return new Response(null, {
        status: 204,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      });
    }
    return yield* refuse("method not allowed", 405);
  });
}

export async function routeCredentials(context: RouteContext): Promise<Response | null> {
  const match = /^\/ui\/credentials\/([a-z0-9_-]+)(?:\/([a-z]+))?$/.exec(context.path);
  if (!match) return null;
  const connectorId = match[1];
  if (!connectorId) return null;
  // Never opt these mutation routes into the server's wildcard CORS
  // preflight behavior.
  if (context.request.method === "OPTIONS") {
    return privateJson({ error: "method not allowed" }, { status: 405 });
  }
  // No signal: a write that has started runs through to its invalidation.
  return serveOperator(credentialRequest(context, connectorId, match[2]));
}
