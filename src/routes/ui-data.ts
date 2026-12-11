import { accountRestrictionOf } from "../oauth-account.js";
import { describedTools } from "../described.js";
import type { OperatorTool } from "../operator-ui/contract.js";

import { Effect } from "effect";
import { bindActivityRequest } from "../activity-request.js";
import { resolveDiscoveryConcurrency } from "../concurrency.js";
import type { DeferredWork } from "../connector-scope.js";
import type { CredentialVault } from "../credential-contract.js";
import { credentialReads, offersReferences } from "../credential-reads.js";
import { credentialTestRule, describeUndeclaredCredentialFields, storedCredentialShape } from "../credential-rules.js";
import { readVerification } from "../credential-verification.js";
import { failureRecord, failureStatus, logFailure, recordedToolName, statusFailure } from "../operator-record.js";
import type {
  CredentialManagementCapability,
  UiConnector,
  UiSecretSource,
  UiData,
  UiTool,
  UiVerification,
} from "../operator-ui/model.js";
import type { RegistryView } from "../registry.js";
import { closeScope } from "../runtime/connector-scope.js";
import { requestReads } from "../runtime/request-scope.js";
import { withDeadlineEffect } from "../runtime/run.js";
import type { Connector, ConnectorStatus } from "../types.js";
import { uiProblemFor } from "../ui.js";
import { CONNECTA_VERSION } from "../version.js";
import {
  prepareStatusSlot,
  readStatusObservation,
  storeStatusObservation,
  type StatusObservation,
  type StatusSlot,
} from "../connector-status.js";

export interface UiDataOptions {
  activityContext?: import("../activity.js").ActivityRequestContext | undefined;
  serverInfo: { name: string; version: string };
  credentialVault?: CredentialVault | undefined;
  /** The configured secret sources, shown on bound fields and offered by a shared credential's form. */
  secretSources?: ReadonlyArray<UiSecretSource> | undefined;
  activityEnabled: boolean;
  credentialManagement: CredentialManagementCapability;
  defer?: DeferredWork | undefined;
  oauthManagement: boolean;
  oauthConnectUrl?: ((id: string) => Promise<string>) | undefined;
  discoveryConcurrency?: number | undefined;
  personalCredentialOwner?: string | undefined;
  mayManage?: ((id: string) => boolean) | undefined;
  timeoutMs?: number | undefined;
  /**
   * A shorter deadline for the status and catalog observation alone. When it
   * ends first the row reports `connector_timeout` and keeps everything it
   * learned without the downstream, its credential card included.
   */
  observeTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /**
   * Record what a live read observed for this viewer, before answering. With
   * `"stored"`, answer instead from a current stored observation when there
   * is one: its state, problem and tool count without the tools, and
   * everything local (credential, drift, permissions, auth links) fresh.
   */
  statusObservation?: "record" | "stored" | undefined;
}

interface Observed {
  status: ConnectorStatus;
  tools: OperatorTool[];
  catalogFailed: boolean;
  timedOut?: boolean;
  verification?: UiVerification | undefined;
}

const DETAIL_TIMEOUT_MS = 30_000;
const DETAIL_TIMED_OUT = "Connection details timed out. Retry this connection.";
const OBSERVE_TIMED_OUT = "Connector did not answer before the operator page's deadline.";

function attempt<A>(operation: () => Promise<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: operation, catch: (error) => error });
}

export function uiData(registry: RegistryView, baseUrl: string, options: UiDataOptions): Effect.Effect<UiData> {
  return Effect.suspend(() => {
    const vault = options.credentialVault;
    const owner = options.personalCredentialOwner;
    const logStatus = (
      id: string,
      state: ConnectorStatus["state"] | "failed",
      failure: unknown,
      requestScope: object,
    ) => {
      if (state === "ok" || state === "per_caller") return;
      const logger = registry.contextFor(id, baseUrl, requestScope).logger;
      logFailure(
        logger,
        "operator status",
        failureRecord({ connector: id, state }, failure),
        state === "auth_required" ? "info" : "warn",
      );
    };

    const observeStored = (
      c: Connector,
      stored: StatusObservation,
      drift: string | undefined,
      requestScope: object,
    ): Effect.Effect<Observed> =>
      drift
        ? Effect.succeed({ status: { state: "auth_required", message: drift }, tools: [], catalogFailed: false })
        : Effect.map(verificationFor(c, requestScope), (verification) => ({
            status: { state: stored.state },
            tools: [],
            catalogFailed: stored.problem === "catalog_failed",
            ...(stored.problem === "connector_timeout" ? { timedOut: true } : {}),
            verification,
          }));

    const verificationFor = (c: Connector, requestScope: object): Effect.Effect<UiVerification | undefined> =>
      c.credential && vault
        ? attempt(async () => {
            const metadata = await credentialReads(vault, requestReads(requestScope)).metadata(
              c.id,
              c.authScope === "personal" ? owner : undefined,
            );
            return metadata?.revision
              ? readVerification(registry.contextFor(c.id, baseUrl, requestScope).storage, metadata.revision)
              : undefined;
          }).pipe(Effect.orElseSucceed(() => undefined))
        : Effect.succeed(undefined);

    const observe = (
      c: Connector,
      drift: string | undefined,
      signal: AbortSignal,
      requestScope: object,
    ): Effect.Effect<Observed> => {
      if (drift) {
        return Effect.succeed({
          status: { state: "auth_required", message: drift },
          tools: [],
          catalogFailed: false,
        });
      }
      return Effect.gen(function* () {
        const status = yield* attempt(() =>
          registry.statusFor(c.id, baseUrl, requestScope, {
            signal,
            ...(options.defer ? { defer: options.defer } : {}),
          }),
        );
        const verification = yield* verificationFor(c, requestScope);
        if (status.state !== "ok" || signal.aborted) {
          return { status, tools: [], catalogFailed: false, verification };
        }
        return yield* attempt(async () =>
          (
            await registry.getTools(c.id, baseUrl, requestScope, {
              signal,
              ...(options.defer ? { defer: options.defer } : {}),
            })
          )
            .flatMap((t) => describedTools([t]))
            .map((t): OperatorTool => ({
              ...t,
              name: recordedToolName(t),
              address: `${c.id}.${recordedToolName(t)}`,
              classification: t.classification === "read" ? "read" : "write",
            })),
        ).pipe(
          Effect.map((tools) => ({ status, tools, catalogFailed: false, verification })),
          Effect.catch(() => Effect.succeed({ status, tools: [], catalogFailed: !signal.aborted, verification })),
          Effect.map((observed) => ({
            ...observed,
            status: registry.withCatalogObservations(c.id, baseUrl, observed.status),
          })),
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed<Observed>({
            status: failureStatus(c.id, error),
            tools: [],
            catalogFailed: false,
          }),
        ),
      );
    };

    const observeWithin = (
      c: Connector,
      drift: string | undefined,
      signal: AbortSignal,
      requestScope: object,
      timeoutMs: number,
    ): Effect.Effect<Observed, unknown> => {
      const timeoutError = new Error(OBSERVE_TIMED_OUT);
      const timedOut = (): Observed => ({
        status: failureStatus(c.id, timeoutError),
        tools: [],
        catalogFailed: false,
        timedOut: true,
      });
      return withDeadlineEffect(
        (inner) =>
          observe(c, drift, inner, requestScope).pipe(
            Effect.map((observed) => (inner.reason === timeoutError ? timedOut() : observed)),
          ),
        { timeoutMs, signal, timeoutError },
      ).pipe(Effect.catch((error) => (error === timeoutError ? Effect.succeed(timedOut()) : Effect.fail(error))));
    };

    const credentialFor = (c: Connector, requestScope: object): Effect.Effect<UiConnector["credential"]> => {
      const mayManageAuth =
        options.mayManage?.(c.id) ?? (c.authScope === "personal" ? Boolean(owner) : options.oauthManagement);
      const declared = c.credential;
      if (!declared || !vault || !mayManageAuth) return Effect.succeed(undefined);
      const testRule = credentialTestRule(c);
      type FieldMetadata = NonNullable<NonNullable<Awaited<ReturnType<CredentialVault["metadata"]>>>["fields"]>[string];
      const sourceTitle = (id: string) => options.secretSources?.find((source) => source.id === id)?.title ?? null;
      const stored = (fieldMetadata: FieldMetadata | undefined) =>
        fieldMetadata?.binding
          ? {
              updatedAt: fieldMetadata.updatedAt,
              binding: {
                source: fieldMetadata.binding.source,
                sourceTitle: sourceTitle(fieldMetadata.binding.source),
                reference: fieldMetadata.binding.reference,
              },
            }
          : fieldMetadata
            ? {
                ...(fieldMetadata.lastFour !== undefined ? { lastFour: fieldMetadata.lastFour } : {}),
                updatedAt: fieldMetadata.updatedAt,
              }
            : {};
      const credentialFields = (metadata?: Awaited<ReturnType<CredentialVault["metadata"]>>) =>
        declared.fields?.map((field) => {
          const fieldMetadata = metadata?.fields?.[field.name];
          return {
            name: field.name,
            label: field.label,
            ...(field.description ? { description: field.description } : {}),
            ...(field.placeholder ? { placeholder: field.placeholder } : {}),
            inputType: field.inputType ?? "password",
            configured: Boolean(fieldMetadata),
            ...stored(fieldMetadata),
          };
        });
      const card = {
        label: declared.label,
        ...(declared.description ? { description: declared.description } : {}),
        ...(declared.placeholder ? { placeholder: declared.placeholder } : {}),
        ...(c.authScope !== "personal" && options.secretSources?.length && offersReferences(vault)
          ? { secretSources: options.secretSources.map(({ id, title, scheme }) => ({ id, title, scheme })) }
          : {}),
      };
      return attempt(async (): Promise<UiConnector["credential"]> => {
        const metadata = await credentialReads(vault, requestReads(requestScope)).metadata(
          c.id,
          c.authScope === "personal" ? owner : undefined,
        );
        const fields = credentialFields(metadata);
        const shape = storedCredentialShape(declared, metadata?.fields ?? null);
        return {
          ...card,
          ...(fields?.length ? { fields } : {}),
          configured: shape.state === "valid",
          removable: Boolean(metadata),
          ...(metadata
            ? !declared.fields?.length && metadata.fields?.value?.binding
              ? stored(metadata.fields.value)
              : {
                  ...(metadata.lastFour !== undefined ? { lastFour: metadata.lastFour } : {}),
                  updatedAt: metadata.updatedAt,
                }
            : {}),
          testable: testRule.mode !== null && shape.state !== "mismatch",
          ...(shape.state === "mismatch" ? { error: shape.message, problem: "credential_mismatch" as const } : {}),
          ...(shape.state === "valid" && shape.undeclared.length
            ? { notice: describeUndeclaredCredentialFields(shape.undeclared) }
            : {}),
        };
      }).pipe(
        Effect.catch(() => {
          const fields = credentialFields();
          return Effect.succeed({
            ...card,
            ...(fields?.length ? { fields: fields.map((field) => ({ ...field, configured: null })) } : {}),
            configured: null,
            removable: true,
            testable: testRule.mode !== null,
            error: "Stored credential could not be read.",
            problem: "credential_unreadable" as const,
          });
        }),
      );
    };

    const statusLookup = (
      c: Connector,
      requestScope: object,
    ): Effect.Effect<{ slot?: StatusSlot; observation?: StatusObservation }> =>
      options.statusObservation === "stored"
        ? readStatusObservation(registry, c.id, baseUrl, requestScope)
        : options.statusObservation === "record"
          ? Effect.map(prepareStatusSlot(registry, c.id, baseUrl, requestScope), (slot) => (slot ? { slot } : {}))
          : Effect.succeed({});

    const detail = (c: Connector, signal: AbortSignal, requestScope: object, recording: { slot?: StatusSlot }) =>
      Effect.gen(function* () {
        const [drift, stored] = yield* Effect.all(
          [attempt(() => registry.credentialDriftFor(c.id, requestScope)), statusLookup(c, requestScope)],
          { concurrency: 2 },
        );
        const observation = stored.observation;
        const statusSlot = observation ? undefined : stored.slot;
        if (statusSlot) recording.slot = statusSlot;
        const { status, tools, catalogFailed, timedOut, verification } = observation
          ? yield* observeStored(c, observation, drift, requestScope)
          : options.observeTimeoutMs === undefined
            ? yield* observe(c, drift, signal, requestScope)
            : yield* observeWithin(c, drift, signal, requestScope, options.observeTimeoutMs);
        const credential = yield* credentialFor(c, requestScope);
        logStatus(c.id, status.state, statusFailure(status), requestScope);
        const problem = timedOut
          ? ("connector_timeout" as const)
          : uiProblemFor(c, status.state, {
              credentialDrift: Boolean(drift),
              catalogFailed,
            });
        const toolCount = observation ? observation.toolCount : tools.length;
        if (statusSlot && !signal.aborted && !options.signal?.aborted)
          yield* Effect.uninterruptible(
            storeStatusObservation(statusSlot, {
              state: status.state,
              ...(problem ? { problem } : {}),
              toolCount,
              observedAt: Date.now(),
            }),
          );
        const observedAgeMs = observation ? Math.max(0, Date.now() - observation.observedAt) : undefined;
        return {
          id: c.id,
          authScope: c.authScope ?? "shared",
          ...(c.title ? { title: c.title } : {}),
          ...(c.description !== undefined ? { description: c.description } : {}),
          status: status.state,
          ...(problem ? { problem } : {}),
          toolCount,
          tools: tools.map((tool): UiTool => ({
            name: tool.name,
            address: tool.address,
            ...(tool.description ? { description: tool.description } : {}),
            safety: tool.classification === "read" ? "runs_in_programs" : "needs_approval",
          })),
          overlay: {
            id: c.id,
            status: status.state,
            tools,
            ...(problem ? { problem } : {}),
            ...(status.registrationPath ? { auth: { registrationPath: status.registrationPath } } : {}),
            ...(status.state === "ok" && status.account !== undefined ? { account: status.account } : {}),
            catalogAgeMs: registry.catalogAgeMs(c.id),
            lastCall: null,
            ...(observedAgeMs !== undefined ? { observedAgeMs } : {}),
          },
          ...(observedAgeMs !== undefined ? { observedAgeMs } : {}),
          ...(status.catalogAccess ? { catalogAccess: status.catalogAccess } : {}),
          ...(status.resourceTemplateRefusals ? { resourceTemplateRefusals: status.resourceTemplateRefusals } : {}),
          ...(status.state === "auth_required" && c.startAuth && options.mayManage?.(c.id) && options.oauthConnectUrl
            ? { authorizationUrl: yield* attempt(() => options.oauthConnectUrl!(c.id)) }
            : {}),
          oauth: Boolean(c.startAuth && c.disconnectAuth),
          ...(options.mayManage?.(c.id) && accountRestrictionOf(c) ? { reconnectKeepsGrant: true as const } : {}),
          ...(status.registrationPath ? { registrationPath: status.registrationPath } : {}),
          ...(status.state === "ok" && status.account !== undefined ? { account: status.account } : {}),
          ...(verification ? { verification } : {}),
          ...(credential ? { credential } : {}),
        } satisfies UiConnector;
      });

    const unavailable = (c: Connector, error: unknown, requestScope: object, timeoutError: Error) =>
      Effect.sync((): UiConnector => {
        logStatus(c.id, "failed", error, requestScope);
        const problem = error === timeoutError ? "connector_timeout" : "connector_unavailable";
        return {
          id: c.id,
          ...(c.title ? { title: c.title } : {}),
          authScope: c.authScope ?? "shared",
          status: "error",
          problem,
          oauth: Boolean(c.startAuth && c.disconnectAuth),
          ...(options.mayManage?.(c.id) && accountRestrictionOf(c) ? { reconnectKeepsGrant: true as const } : {}),
          toolCount: 0,
          tools: [],
          overlay: {
            id: c.id,
            status: "error",
            problem,
            tools: [],
            catalogAgeMs: registry.catalogAgeMs(c.id),
            lastCall: null,
          },
        };
      });

    const recordRowTimeout = (slot: StatusSlot | undefined): Effect.Effect<void> =>
      !slot || options.signal?.aborted
        ? Effect.void
        : Effect.uninterruptible(
            storeStatusObservation(slot, {
              state: "error",
              problem: "connector_timeout",
              toolCount: 0,
              observedAt: Date.now(),
            }),
          );

    const row = (c: Connector): Effect.Effect<UiConnector> =>
      Effect.suspend(() => {
        const requestScope = {};
        if (options.activityContext) bindActivityRequest(requestScope, options.activityContext);
        const timeoutError = new Error(DETAIL_TIMED_OUT);
        const recording: { slot?: StatusSlot } = {};
        return withDeadlineEffect((signal) => detail(c, signal, requestScope, recording), {
          timeoutMs: options.timeoutMs ?? DETAIL_TIMEOUT_MS,
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutError,
        }).pipe(
          Effect.catchDefect((defect) => Effect.fail(defect)),
          Effect.catch((error) =>
            Effect.andThen(
              recordRowTimeout(error === timeoutError ? recording.slot : undefined),
              unavailable(c, error, requestScope, timeoutError),
            ),
          ),
          Effect.ensuring(
            Effect.suspend(() => closeScope(c, registry.contextFor(c.id, baseUrl, requestScope), options.defer)),
          ),
        );
      });

    return Effect.forEach(registry.listConnectors(), row, {
      concurrency: resolveDiscoveryConcurrency(options.discoveryConcurrency),
    }).pipe(
      Effect.map((connectors) => ({
        serverInfo: options.serverInfo,
        connectaVersion: CONNECTA_VERSION,
        connectors,
        activityEnabled: options.activityEnabled,
        credentialManagement: options.credentialManagement,
        oauthManagement: options.oauthManagement || Boolean(owner),
      })),
    );
  });
}
