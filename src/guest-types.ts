import type { ConnectorAccount, ToolDef } from "./types.js";
import type { CallErrorDetails } from "./errors.js";

/** TypeScript notation for the JavaScript guest global; programs receive no arguments. */
export interface GuestApi {
  search(args?: CatalogSearchArgs): Promise<CatalogSearchResult>;
  describe(args?: CatalogDescribeArgs): Promise<{ tools: CatalogDescription[] }>;
  call(address: string, args?: unknown, options?: { timeoutMs?: number }): Promise<GuestResult>;
  call(request: { address: string; args?: unknown; timeoutMs?: number }): Promise<GuestResult>;
  read(uri: string): Promise<GuestResourceResult>;
  /** Reads a retained result whole, for one host call; a larger one throws `result_too_large`. */
  result(id: string | GuestResultHandle, options: { all: true }): Promise<Exclude<GuestResult, GuestResultHandle>>;
  result(
    id: string | GuestResultHandle,
    options?: { page?: number; offset?: number; maxBytes?: number },
  ): Promise<GuestResultPage>;
  /** A skill's instructions, or with `file`, one file the skill lists, by relative path. */
  skill(name: string, options?: { file?: string }): Promise<{ name: string; text: string; format: "text" }>;
  /** What this run has left; spends no host call. `msLeft` reaches 0 when calls are refused unsent. */
  budget(): Promise<{ hostCallsLeft: number; writesLeft: number; msLeft?: number }>;
  /** Forwards an authored block or original native call content; data-only results and paged handles are refused. */
  emit(
    block: GuestNativeBlock | (Exclude<GuestResult, GuestResultHandle> & { content: GuestNativeBlock[] }),
  ): PromiseLike<void>;
}

export interface GuestResourceResult {
  contents: Array<{ uri: string; mimeType?: string } & ({ text: string } | { blob: string })>;
}

export interface GuestResultHandle {
  format: "paged";
  valueFormat: "json" | "text";
  resultId?: string;
  totalBytes: number;
  truncated: true;
  hint: string;
}
/** Inline MCP rich results expose original blocks; emit(result) forwards all of them. */
export type GuestResult = ({ data: unknown; format: "json" } | { data: string; format: "text" } | GuestResultHandle) & {
  content?: GuestNativeBlock[];
  /** Paging handle when native content exceeds the inline cap or transfer fails. */
  contentResult?: GuestResultHandle;
  /** The account of the connector that answered, when it declares one. Connecta's own, never downstream data. */
  account?: ConnectorAccount;
};
/** Native call blocks can be forwarded unchanged, including annotations and metadata. */
export type GuestNativeBlock = (
  | GuestBlock
  | { type: "resource"; resource: { uri: string; mimeType?: string } & ({ text: string } | { blob: string }) }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
      size?: number;
    }
) & {
  annotations?: { audience?: Array<"user" | "assistant">; priority?: number; lastModified?: string };
  _meta?: Record<string, unknown>;
};
export interface GuestResultPage {
  resultId: string;
  offset: number;
  bytes: number;
  totalBytes: number;
  hasMore: boolean;
  nextOffset?: number;
  format: "text";
  text: string;
}
export type GuestBlock = { type: "text"; text: string } | { type: "image" | "audio"; data: string; mimeType: string };

type SchemaFormat = "json" | "compact" | "typescript";

interface CatalogSearchArgs {
  query?: string;
  connector?: string;
  safety?: "readOnly" | "approvalRequired" | "all";
  limit?: number;
  offset?: number;
  fullDescriptions?: boolean;
  includeSchemas?: SchemaFormat;
  includeSchemaKeys?: boolean;
}
interface CatalogDescribeArgs {
  address?: string;
  addresses?: string[];
  format?: SchemaFormat;
  fullDescriptions?: boolean;
}
type GuideRequiredReason = "connector_required" | "approval_required" | "schema_truncated";
interface CatalogFailureDetail extends Partial<import("./errors.js").AuthorizationHandoff> {
  nextAction?: CallErrorDetails["nextAction"];
  retry?: string;
  code: string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}
interface CatalogDescriptionFailureDetail extends CatalogFailureDetail {
  configuredConnectors?: string[];
  nextAction?: NonNullable<CallErrorDetails["nextAction"]>;
  suggestions?: string[];
}
interface CatalogSearchFailure extends CatalogFailureDetail {
  connector: string;
  nextAction?: Extract<
    NonNullable<CallErrorDetails["nextAction"]>,
    { tool: "authorize_connector" } | { url: string } | { action: string }
  >;
  retry?: string;
  /** This connector's tools are listed from its last complete catalog; a call still checks the live one. */
  stale?: true;
  /** With `stale`: milliseconds since the downstream last confirmed that catalog. */
  ageMs?: number;
}
interface CatalogSearchPage {
  catalogErrors: CatalogSearchFailure[];
  absence?: {
    service: string;
    message: string;
    configuredConnectors: string[];
  };
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset?: number;
  matchMode?: "partial";
  queryAnalysis?: {
    representedTerms: string[];
    otherResultTerms: string[];
    unmatchedTerms: string[];
    truncated?: true;
    connectorScope?: string;
    unknownConnector?: true;
    configuredConnectors?: string[];
    unavailableConnectorCount?: number;
    catalogError?: CatalogFailureDetail;
    guide?: string;
    guideSummary?: string;
    guideRequired?: true;
    guideRequiredReasons?: GuideRequiredReason[];
    guidance?: string;
  };
}
type CatalogSearchResult = CatalogSearchPage & {
  tools: CatalogSearchTool[];
  /** Complete operation reads: pass args unchanged to connecta.call(address, args). */
  readyCalls?: Array<{
    address: string;
    args: { path: string };
    classification: "read";
    summary: string;
    guideRequired?: true;
    guideRequiredReasons?: GuideRequiredReason[];
  }>;
  /** Facts shared by a connector's rows, keyed by the id before the address's first dot. */
  connectors?: Record<string, { title?: string; account?: ConnectorAccount; guide?: string; guideSummary?: string }>;
};
interface CatalogDescription {
  address: string;
  schemaFormat?: "json" | "text";
  name?: string;
  description?: string;
  descriptionTruncated?: true;
  /** The account of a product this tool's connector reaches. */
  account?: ConnectorAccount;
  guide?: string;
  guideSummary?: string;
  guideRequired?: true;
  guideRequiredReasons?: GuideRequiredReason[];
  inputSchema?: unknown;
  outputSchema?: unknown;
  signature?: string;
  outputSchemaSource?: "observed";
  inputSchemaTruncated?: true;
  outputSchemaTruncated?: true;
  annotations?: ToolDef["annotations"];
  /** False when this endpoint, connector, pool or `execute_read_code` refuses the tool because it can write. */
  callable?: false;
  error?: string;
  errorDetails?: CatalogDescriptionFailureDetail;
}
type CatalogSearchTool = {
  name: string;
  address: string;
  /** Other addresses of this same tool on connectors the caller can see, ranked below `address`. */
  alsoOn?: string[];
  /** Another account of the product offers this tool and search matched none, or the account the query named did not answer: pick the account before calling. */
  accountUnspecified?: true;
  /** The query named another account of this product, and its catalog did not answer: this tool is not that account's. */
  namedAccountUnavailable?: { connector: string; code: string; retryAfterMs?: number };
  description?: string;
  descriptionTruncated?: true;
  inputSchema?: unknown;
  outputSchema?: unknown;
  signature?: string;
  schemaFormat?: "json" | "text";
  outputSchemaSource?: "observed";
  inputSchemaTruncated?: true;
  outputSchemaTruncated?: true;
  inputKeys?: string[];
  requiredInputKeys?: string[];
  outputKeys?: string[];
  annotations?: ToolDef["annotations"];
  classification?: ToolDef["classification"];
  /** False when this endpoint, connector, pool or `execute_read_code` refuses the tool because it can write. */
  callable?: false;
  guideRequired?: true;
  guideRequiredReasons?: GuideRequiredReason[];
};
