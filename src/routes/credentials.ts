import { appReaches, appRequestOrigin, configuredAppOrigins } from "../app-origin.js";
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
import { CredentialInputError, type CredentialBindings } from "../credential-contract.js";
import { offersReferences, readCandidateIn, type StoredCredential } from "../credential-reads.js";
import { ConnectorCallError } from "../errors.js";
import { secretSourceMap, unresolvableBinding } from "../secret-resolution.js";
import { admitReference, type SecretSources } from "../secret-source.js";
import type { ConnectorCredentialConfig, ConnectorCredentialValues, CredentialFailureClass } from "../types.js";
import { Answer, authorizedPerson, refuse, serveOperator, managementRegistry } from "./operator.js";
import { boundedText, mayManageConnector, isSameOrigin, privateJson, type RouteContext } from "./shared.js";

interface CredentialInput {
  kind: "single" | "multiple";
  values: ConnectorCredentialValues;
  bindings: CredentialBindings;
}

type TestOutcome = "ok" | CredentialFailureClass | { failure: "source"; message: string; retryable: boolean };

type CredentialBody = { value?: unknown; values?: unknown; binding?: unknown; bindings?: unknown };

const MAX_REFERENCE_CHARS = 2_048;

type SaveMode = "test" | "skip";

const MAX_BODY_CHARS = 20_000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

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

type ReferenceProblem =
  | "secret_reference_invalid"
  | "secret_reference_not_allowed"
  | "secret_source_unknown"
  | "secret_references_unsupported";

function refuseReference(error: string, problem: ReferenceProblem): Effect.Effect<never, Answer> {
  return Effect.fail(new Answer(privateJson({ error, problem }, { status: 400 })));
}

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
    if (body === null) return yield* refuse("invalid JSON body", 400);
    if (body.verify !== undefined && body.verify !== "test" && body.verify !== "skip") {
      return yield* refuse('verify must be "test" or "skip"', 400);
    }
    const input = yield* credentialInput(body, config);
    return { input, verify: body.verify ?? "skip" };
  });
}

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
    const appOrigin = appRequestOrigin(request, configuredAppOrigins(opts.config.auth));
    if (!appOrigin && !isSameOrigin(request, baseUrl)) {
      return yield* refuse("same-origin request required", 403);
    }
    const authz = yield* authorizedPerson(context, "credential management");
    const registry = yield* managementRegistry(context, authz);

    const connector = registry.getConnector(connectorId);
    const credential = connector?.credential;
    if (!connector || !credential) return yield* refuse("unknown credential slot", 404);
    if (!appReaches(appOrigin, opts.config.auth, connector) || !mayManageConnector(opts, authz, connector)) {
      return yield* refuse("credential management is not permitted", 403);
    }
    const personal = connector.authScope === "personal";
    if (personal && !authz.principalKey) return yield* refuse("forbidden", 403);
    const owner = personal ? authz.principalKey : undefined;
    const updatedBy = authz.identity.principal
      ? `${authz.identity.principal.namespace}:${authz.identity.principal.id}`
      : (authz.actor.id ?? authz.actor.kind);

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
                  : await connector.testCredential!(values.value!, ctx);
              return signal.reason === timeoutError ? "timeout" : credentialTestOutcome(result);
            },
            catch: (error) => (signal.reason === timeoutError ? timeoutError : error),
          }).pipe(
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
      const { mode, mismatch } = credentialTestRule(connector);
      if (!mode) return yield* untestable(mismatch);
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
      }).pipe(
        Effect.catch((error) => {
          if (error instanceof CredentialInputError) return refuse(error.message, 400);
          logFailure(opts.config.logger, "credential save failed", failureRecord({ connector: connectorId }, error));
          return refuse("credential could not be saved", 500);
        }),
      );
      const { revision, ...saved } = metadata;
      const verification = yield* record(verify === "test" ? "ok" : "unverified", revision);
      yield* Effect.promise(() => registry.invalidateStored(connectorId));
      return privateJson({ saved: true, credential: saved, ...(verification ? { verification } : {}) });
    }
    if (request.method === "DELETE") {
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
      yield* Effect.tryPromise({
        try: () => vault.delete(connectorId, owner),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => {
          logFailure(opts.config.logger, "credential clear failed", failureRecord({ connector: connectorId }, error));
          return refuse("credential could not be cleared", 500);
        }),
      );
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
  if (context.request.method === "OPTIONS") {
    return privateJson({ error: "method not allowed" }, { status: 405 });
  }
  return serveOperator(credentialRequest(context, connectorId, match[2]));
}
