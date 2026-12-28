import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { Effect } from "effect";
import * as z from "zod";
import type { AccessTokensModule } from "./module-contracts.js";
import type { ActivityRequestContext } from "./activity.js";
import { advertisedInputSchema } from "./advertised-schema.js";
import { authFlow, authMethod } from "./auth/native.js";
import { boundedEchoText } from "./errors.js";
import { bindMcpClient, type McpClientContext } from "./mcp-client-context.js";
import { jsonResult, type ToolResult } from "./meta-tools.js";
import { operationActivity } from "./operation-activity.js";
import type { RegistryView } from "./registry.js";
import { readResultHeader, resultAccessAllowed, resultDependencies } from "./result-access.js";
import {
  agentTokenRevision,
  DOWNLOAD_PATH,
  DOWNLOAD_TOOL,
  issueResultLink,
  linkExpiry,
  MAX_FIELD_POINTER_CHARS,
  openDownloadBody,
  PagingRequiredError,
  SelectionBusyError,
  SelectionError,
} from "./result-download.js";
import { sentSecretsForRequest } from "./sent-secrets.js";
import { RESULT_LINK_TTL_SECONDS, resultKeys } from "./storage/keys.js";
import { toolError } from "./tool-error.js";
import type { AuthenticatedIdentity, KVStorage } from "./types.js";
import { upwardStep } from "./upward.js";
import { utilityRecovery } from "./utility-recovery.js";

const DOWNLOAD_DESC = `Get a five-minute link that saves one retained result to a file, without reading it into context.
Run curl -fsS -o <file> '<url>' within ${RESULT_LINK_TTL_SECONDS / 60} minutes; a dropped transfer can be retried, and the link stops once one completes. It needs no sign-in, so whoever has it can read the file: never share or log it. field, a JSON Pointer such as "/0/data", saves one string of a JSON result ("" when the result is itself a string); base64: true decodes it.`;

const DOWNLOAD_INPUT = advertisedInputSchema(
  z.strictObject({
    resultId: z.string(),
    field: z.string().max(MAX_FIELD_POINTER_CHARS).optional(),
    base64: z.boolean().optional(),
  }),
);

interface DownloadArgs {
  resultId: string;
  field?: string | undefined;
  base64?: boolean | undefined;
}

export interface DownloadToolContext {
  readonly baseUrl: string;
  readonly publicUrl: string;
  readonly storage: KVStorage;
  readonly accessTokens: Pick<AccessTokensModule, "slots"> | undefined;
  readonly identity: AuthenticatedIdentity;
  readonly authenticated: boolean;
  readonly readOnly: boolean;
  readonly requestScope: object;
  readonly client: McpClientContext;
  readonly activity: ActivityRequestContext | undefined;
  /** Lets this request's redaction pass the link it just made. */
  readonly keepLink: (url: string) => void;
}

const failure = (code: string, message: string, retryable = false) =>
  toolError(utilityRecovery(code, message, retryable));

async function issueDownload(
  registry: RegistryView,
  context: DownloadToolContext,
  { resultId, field, base64 }: DownloadArgs,
  signal: AbortSignal,
): Promise<ToolResult> {
  const unknown = () => failure("not_found", `Unknown or expired result id "${boundedEchoText(resultId, 96)}"`);
  const results = registry.resultsStorage();
  const owner = registry.resultIdentity();
  const stored = await results.get(resultKeys.chunk(resultId, 0));
  const header = stored === null ? undefined : readResultHeader(stored, owner, context.baseUrl);
  if (stored === null || !header || header.refused) return unknown();
  const { binding } = header;
  const access = {
    registry,
    binding,
    baseUrl: context.baseUrl,
    requestScope: context.requestScope,
    readOnly: context.readOnly,
    signal,
  };
  if (!(await resultAccessAllowed(access))) return unknown();
  if (resultDependencies(binding).some(({ connector }) => registry.getConnector(connector)?.forwardCaller))
    return failure(
      "unsupported_capability",
      "This result came from a connector that needs your own sign-in on every request, which a link does not carry. Page it instead.",
    );
  const selection = { ...(field !== undefined ? { field } : {}), ...(base64 ? { base64 } : {}) };
  const body = await openDownloadBody({
    ...selection,
    storage: results,
    resultId,
    stored,
    header,
    secrets: sentSecretsForRequest(context.requestScope),
    heldUntilMs: Date.now() + RESULT_LINK_TTL_SECONDS * 1000,
  });
  body.release();
  const tokenRevision = await agentTokenRevision(context.accessTokens, context.identity);
  if (tokenRevision === null || !(await resultAccessAllowed(access))) return unknown();
  const expiresAtMs = linkExpiry(binding, Date.now());
  if (expiresAtMs <= Date.now()) return unknown();
  signal.throwIfAborted();
  const token = await issueResultLink(context.storage, {
    ...selection,
    resultId,
    bytes: body.bytes,
    expiresAtMs,
    resultExpiresAtMs: binding.expiresAtMs!,
    caller: {
      identity: context.identity,
      authenticated: context.authenticated,
      owner,
      ...(tokenRevision !== undefined ? { tokenRevision } : {}),
    },
  });
  const url = new URL(`${DOWNLOAD_PATH}${token}`, context.publicUrl).href;
  context.keepLink(url);
  return jsonResult({ url, expiresAt: new Date(expiresAtMs).toISOString(), bytes: body.bytes });
}

const issue = async (...args: Parameters<typeof issueDownload>): Promise<ToolResult> => {
  try {
    return await issueDownload(...args);
  } catch (error) {
    args[3].throwIfAborted();
    if (error instanceof SelectionError) return failure("invalid_args", error.message);
    if (error instanceof PagingRequiredError) return failure("unsupported_capability", error.message);
    return failure(
      "unavailable",
      error instanceof SelectionBusyError
        ? `${error.message} Retry shortly.`
        : "Download links are unavailable because storage did not answer.",
      true,
    );
  }
};

/**
 * Registers the one tool that makes download links. Only the MCP route calls
 * it, so generated code has no function or address that reaches a link.
 */
export function registerDownloadTool(server: McpServer, registry: RegistryView, context: DownloadToolContext): void {
  server.registerTool(
    DOWNLOAD_TOOL,
    {
      description: DOWNLOAD_DESC,
      inputSchema: DOWNLOAD_INPUT,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    authMethod((args: DownloadArgs, request: ServerContext) =>
      authFlow<ToolResult>(function* () {
        bindMcpClient(request, context.client, context.activity);
        return yield* upwardStep(
          operationActivity(
            context.activity,
            registry,
            "link",
            Effect.tryPromise({
              try: () => issue(registry, context, args, request.mcpReq.signal),
              catch: (error) => error,
            }),
          ),
        );
      }),
    ),
  );
}
