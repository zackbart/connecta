import { describe, expect, it, vi } from "vitest";
import { MAX_COMPACT_DISCOVERY_SCHEMA_BYTES, compactDiscoverySchema } from "../src/catalog.js";
import { RESPONSE_BUDGET } from "../src/http/hatch-response.js";
import { canonicalJson } from "../src/canonical-json.js";
import {
  HARNESS_CREDENTIALS,
  QUICKBOOKS_REALM,
  expectRedactedOnRead,
  populated,
  readWorld,
  valuesAt,
} from "./fixtures/provider-reads.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { Connector, ConnectorContext, JsonSchema, ToolDef } from "../src/types.js";
import { guideHolder, sharedGuides } from "../src/skills.js";
import { GOOGLE_PRODUCTS } from "../src/google-account.js";
import { validateToolInput } from "../src/validate.js";
import { silentLogger } from "./helpers.js";
import { CONVENTION_EVIDENCE, authoredTools, surfaceViolations, type SuiteEvidence } from "./provider-standard.js";
import { authoredFixtures, providerFixtures, providerKinds } from "./providers.generated.js";

type HandWrittenId = `H${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14}`;
type ProxyId = `P${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13}`;
type ConventionId = HandWrittenId | ProxyId;

type Decided =
  | { readonly in: "this suite"; readonly reviewOnly?: string }
  | { readonly in: "other suites"; readonly evidence: readonly SuiteEvidence[] }
  | { readonly in: "review"; readonly because: string }
  | { readonly in: "a hosted-proxy suite" };

interface Convention {
  readonly statement: string;
  readonly fix: string;
  readonly decided: Decided;
}

const HAND_WRITTEN: Readonly<Record<HandWrittenId, Convention>> = {
  H1: {
    statement:
      "Identity is deployment-owned: an id, a required purpose that throws at construction when blank, an optional title, and instructions appended to the maintained guide, never replacing it. Two instances of one provider differ only by title and guide summary.",
    fix: "Build the provider with defineProvider() so purpose, title and instructions are validated and the instructions appended.",
    decided: {
      in: "other suites",
      evidence: CONVENTION_EVIDENCE.H1,
    },
  },
  H2: {
    statement:
      "Names are snake_case verb_object and the leading verb is the safety class: a read never opens with a write verb and a write never hides behind a neutral one. Escape hatches are <provider>_api_<class>. Name and description are all lexical search indexes; id and title are displayed, not indexed.",
    fix: "Rename the tool to open with a verb from the provider fixture's conventions.verbs (adding a verb there is a decision), or name a hatch <provider>_api_<class>.",
    decided: { in: "this suite", reviewOnly: "Whether the leading verb matches the tool's safety class." },
  },
  H3: {
    statement:
      "Sentence one is complete inside 160 characters and the whole description inside 240, the budgets search and describe cut at, so anything past them reaches only a caller that pays for a second, larger read.",
    fix: "Lead with the selection sentence and move the rest into the schema or the guide.",
    decided: {
      in: "review",
      because: "The 160 and 240 character checks left this suite in #933, and shipped descriptions now run past 240.",
    },
  },
  H4: {
    statement:
      "The description names the disqualifier, not the pitch: it says what the tool will not do wherever an agent would assume it does. One clause of honest negative space beats three of capability.",
    fix: "Replace a capability clause with what the tool refuses or leaves out.",
    decided: { in: "review", because: "Whether a description names the right disqualifier is a reading." },
  },
  H5: {
    statement:
      "Input schemas are hand-written and closed (additionalProperties: false), with an accurate required list, an enum on every constrained field, explicit numeric and string bounds, and a description on every property at every depth, nested objects and array items included. api() refuses a schema its validator cannot enforce, so a stray argument is refused locally as invalid_args instead of becoming a round trip that fails inside the provider.",
    fix: "Declare the input schema as a closed object with its required list, and keep it to keywords the validator evaluates.",
    decided: {
      in: "this suite",
      reviewOnly:
        "An accurate required list, nested closedness, nested property descriptions, enums and explicit bounds.",
    },
  },
  H6: {
    statement:
      "A local bound says whose bound it is: the description states when a cap is the provider's and when it is narrower, because an unexplained refusal reads as a bug and gets retried.",
    fix: "Say in the description whether the cap is the provider's or connecta's narrower one.",
    decided: { in: "review", because: "Whose bound a cap is cannot be read from the schema." },
  },
  H7: {
    statement:
      "The common path's compact input and output renders stay inside 1,024 bytes and each constraint annotation inside 256. Truncating an enum that honestly cannot fit is acceptable only if name and description already carry enough to choose the tool, leaving expansion for the call.",
    fix: "Shrink the schema's compact render: shorter descriptions, fewer enum values, or a narrower common-path schema.",
    decided: {
      in: "this suite",
      reviewOnly: "Whether a truncated enum leaves enough in name and description to choose the tool.",
    },
  },
  H8: {
    statement:
      "Every tool declares an outputSchema, so outputKeys exist and a program can project a result without first fetching one to look at.",
    fix: "Declare the tool's outputSchema.",
    decided: { in: "this suite" },
  },
  H9: {
    statement:
      "Every read projects (the payload flattened, renamed, plan and presentation noise dropped) and surfaces what it dropped, including a provider's own truncation and the id needed to fetch the rest. S6 recovers omitted data through a wider projection or the S1 hatch.",
    fix: "Project the read's payload and report what it dropped in the result.",
    decided: {
      in: "other suites",
      evidence: CONVENTION_EVIDENCE.H9,
    },
  },
  H10: {
    statement:
      "One pagination convention per connector: an explicit page argument, an opaque cursor passed back verbatim, a default page size below the provider maximum, and exactly one branchable hasMore-shaped signal. Continuation is stated in the schema where the agent acts, never in the guide, so no guide line names a tool an excluded product removed. Only a hatch can report more data it cannot continue. An endpoint that paginates differently says so in schema and guide.",
    fix: "Describe continuation on the cursor argument and the page output, and drop the guide's paging section.",
    decided: {
      in: "this suite",
      reviewOnly:
        "A default page size below the provider maximum, and the guide line for an endpoint that paginates differently.",
    },
  },
  H11: {
    statement:
      "Errors map to what the caller does next, never to the provider's name for the cause: retryAfterMs where the provider states a wait, a message that states an ambiguity rather than picking the convenient reading, a local invalid_args refusal for a call that can only fail, and never a classification invented from provider prose. not_found applies only where the provider distinguishes absence from a permission gap; otherwise the honest code stays connector_call_failed, or auth_required where a credential really is the fix. It never appears on the proxy path, because P1 forbids re-shaping downstream framing.",
    fix: "Map the provider status to the caller's next step, and keep connector_call_failed where the provider does not distinguish absence.",
    decided: {
      in: "other suites",
      evidence: CONVENTION_EVIDENCE.H11,
    },
  },
  H12: {
    statement:
      "One operator credential slot with a labeled field per secret, and a testCredential or testCredentials that makes the cheapest call proving the secret is live and reports the identity or workspace it reached. A delegated provider declares neither, and an OAuth provider authorizes through startAuth instead. Nothing probes a credential behind the operator's back.",
    fix: "Declare the credential slot and a testCredential, or for delegated or OAuth access declare no credential at all.",
    decided: {
      in: "this suite",
      reviewOnly:
        "A labeled field per secret, a test that makes the cheapest proving call and reports what it reached, and no probe the operator did not ask for.",
    },
  },
  H13: {
    statement:
      "The guide carries only what a schema cannot: a structured usageGuide with content and an explicit summary inside 120 bytes, required: true only when correct use depends on a sequence or convention no complete schema can express, the routing fact as its first content line (the summary fallback), and nothing restating a schema.",
    fix: "Give the provider a structured usageGuide with a summary of at most 120 bytes.",
    decided: {
      in: "this suite",
      reviewOnly: "When required: true is earned, the first line's routing fact, and schema restatement.",
    },
  },
  H14: {
    statement:
      "Guarded raw access is accepted, not required; a finite surface may have none and say so. Where it exists it splits by safety class: reviewed reads, always-destructive JSON mutation, and always-destructive upload, with connecta owning the method, host, auth and framing. A named tool earns its catalog bytes only by beating the hatch on schema, projection or safety routing. S1 permits reviewed read-only POST.",
    fix: "Annotate the hatch's reads read-only and its write and upload destructive, and say in the guide what the hatch refuses.",
    decided: { in: "this suite", reviewOnly: "Whether a named tool earns its place beside the hatch." },
  },
};

const PROXY: Readonly<Record<ProxyId, Convention>> = {
  P1: {
    statement:
      "Normalize by adding, never by rewriting: a proxy may add annotations, a title, a guide and an admission policy, but never rewrites a downstream name, description or schema or re-shapes a result, so the catalog stays a true report of what the downstream accepts.",
    fix: "Pass the downstream name, description, schema and result through unchanged and add only annotations, title, guide or admission policy.",
    decided: { in: "a hosted-proxy suite" },
  },
  P2: {
    statement:
      "Identity is H1's: id, required purpose, optional title, and instructions appended to the guide, and never able to change the safety classification.",
    fix: "Take identity through the shared provider options and keep classification out of them.",
    decided: { in: "a hosted-proxy suite" },
  },
  P3: {
    statement:
      "The fact that decides routing (production or sandbox, read-only or read-write, region, account) appears in the default title and as the guide's first content line. It may also appear in the description, never only there, because search never returns it.",
    fix: "Put the routing fact in the default title and the guide's first line.",
    decided: { in: "a hosted-proxy suite" },
  },
  P4: {
    statement:
      "Endpoint selection is a constructor option whose default is the safe one. Where the provider publishes one endpoint and the environment rides the credential, the mode is required with no default and construction throws when a recognizable credential contradicts it. Deprecated transports stay unreachable.",
    fix: "Default the endpoint option to the safe endpoint, or require the mode and refuse a contradicting credential at construction.",
    decided: { in: "a hosted-proxy suite" },
  },
  P5: {
    statement:
      "Classification is a reviewed allowlist that fails closed: reads listed by name, writes listed with their destructive verdict, anything unlisted not read-only. The lists are deliberate supersets, since hosted catalogs vary by plan and flag. A release-reviewed destructive verdict outranks a contradictory readOnlyHint: true, and an additive write leaves destructiveHint unset.",
    fix: "List the tool in the reviewed read or write list with its verdict.",
    decided: { in: "a hosted-proxy suite" },
  },
  P6: {
    statement:
      "The guide says the catalog is not a fixed set: search this connector for what the workspace exposes, and expect absence in the plan- or beta-gated areas it names.",
    fix: "Say in the guide that the catalog varies and name the gated areas.",
    decided: { in: "a hosted-proxy suite" },
  },
  P7: {
    statement:
      "The guide carries the reduction advice no schema can, because a proxy cannot project: page with the cursor rather than raising page size, reduce inside execute_code before returning, and state any rendering rule that is the provider's rather than the schema's.",
    fix: "Add the paging, reduction and provider rendering advice to the guide.",
    decided: { in: "a hosted-proxy suite" },
  },
  P8: {
    statement:
      "Identity resolution comes before action: where writes take ids, the guide names the read tools that produce them, says not to guess, and says which of a human-readable identifier and a UUID is which.",
    fix: "Name in the guide the reads that resolve each id a write takes.",
    decided: { in: "a hosted-proxy suite" },
  },
  P9: {
    statement:
      "Authentication defaults to per-instance OAuth in connector-scoped storage. A headless credential is explicit headers auth or { type: \"credential\" } with an operator slot, framed as the provider's published MCP contract frames it, paired with the narrowest mode, with requireHttps set. Recovery is the ordinary auth_required to authorize_connector route, and no route is advertised that the deployment's mounted modules cannot serve.",
    fix: "Default to OAuth, frame a headless credential the published way with requireHttps, and advertise only mounted recovery routes.",
    decided: { in: "a hosted-proxy suite" },
  },
  P10: {
    statement:
      "Nothing probes a credential unasked. A proxy declares a slot exactly when auth is { type: \"credential\" }, and then inherits H12 whole: testCredential runs only from the operator's Test action (no timer, no warmup, no check on a read path) and reports how many tools the downstream served. The other auth shapes pay H12 through P4's construction-time contradiction check and a loud auth_required at use.",
    fix: "Declare the slot only for credential auth and run testCredential only from the operator's Test action.",
    decided: { in: "a hosted-proxy suite" },
  },
  P11: {
    statement:
      "Connecta classifies the transport; the downstream owns the tool error. An authorization failure, a session teardown, a timeout, and a capability the proxy will not relay become explicit refusals; a downstream tool-level failure passes back as it arrived, never repackaged as invalid_args and never classified from its prose.",
    fix: "Refuse transport failures explicitly and pass downstream tool errors back unchanged.",
    decided: { in: "a hosted-proxy suite" },
  },
  P12: {
    statement:
      "Declare an admission budget only when the provider documents a number, and say in the guide that it is a per-runtime approximation rather than an enforcement. Where nothing is published, or the limit is metered per user, declare none and document how an operator supplies one. A maxConcurrency beside a budget is labeled as connecta's choice.",
    fix: "Drop an undocumented budget, or cite the provider's number and call it a per-runtime approximation.",
    decided: { in: "a hosted-proxy suite" },
  },
  P13: {
    statement:
      "A drifting downstream must be visible, not absorbed: one classification structure per provider, built once by vettedCatalog() and used both to classify and to compare, so the annotation a caller gets and the verdict the drift check reads never disagree. Drift surfaces as a loud unclassified tool on the approval path, never a quiet re-guess.",
    fix: "Classify and compare through the one vettedCatalog() structure.",
    decided: { in: "a hosted-proxy suite" },
  },
};

const CONVENTIONS: Readonly<Record<ConventionId, Convention>> = { ...HAND_WRITTEN, ...PROXY };

function breaks(id: ConventionId): string {
  const { statement, fix } = CONVENTIONS[id];
  return `${id}: ${statement} Fix: ${fix}`;
}

const decidedHere = new Set<HandWrittenId>();

function decides(id: HandWrittenId): HandWrittenId {
  decidedHere.add(id);
  return id;
}

const CONTEXT: ConnectorContext = {
  storage: memoryStorage(),
  logger: silentLogger,
  baseUrl: "https://connecta.example",
  credential: {
    get: async () => "token",
    getAll: async () => ({ value: "token", email: "operator@example.com" }),
  },
};

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

interface Conventions {
  readonly verbs: readonly string[];
  readonly auth: string;
}

interface Audited {
  readonly connector: Pick<Connector, "usageGuide" | "credential" | "startAuth" | "testCredential" | "testCredentials">;
  readonly tools: readonly ToolDef[];
  readonly conventions: Conventions;
}

const SNAKE_CASE = /^[a-z][a-z0-9_]*$/;
const HATCH_NAME = /^[a-z][a-z0-9]*_api_[a-z]+$/;
const GUIDE_PAGING_SECTION = "**Paging:**";
const HATCH_CONTINUATION =
  "Put nextCursor unchanged in query[param] or body[param], as page.in says, and keep every other argument";
const INCOMPLETE_WITHOUT_CURSOR = "True without nextCursor means this data is incomplete";
const GUIDE_SUMMARY_BYTES = 120;
const UNEVALUABLE = "could not be evaluated";

function fixedLastPage(hasMore: any): boolean {
  return hasMore?.const === false || (hasMore?.enum?.length === 1 && hasMore.enum[0] === false);
}

const CHECKS = {
  H2: ({ tools, conventions }: Audited) => {
    const hatchPrefixes = new Set(
      tools.filter((tool) => HATCH_NAME.test(tool.name)).map((tool) => tool.name.split("_api_")[0]!),
    );
    return tools.flatMap((tool) => {
      if (!SNAKE_CASE.test(tool.name)) return [`${tool.name}: not snake_case`];
      if (HATCH_NAME.test(tool.name)) return [];
      const verb = tool.name.split("_")[0]!;
      if (hatchPrefixes.has(verb)) return [`${tool.name}: opens with its hatch prefix, not a verb`];
      return conventions.verbs.includes(verb) ? [] : [`${tool.name}: opens with an unlisted verb`];
    });
  },
  H5: ({ tools }: Audited) =>
    tools.flatMap((tool) => {
      const schema = tool.inputSchema as Record<string, unknown>;
      return [
        ...(schema["type"] !== "object" ? [`${tool.name}: not an object`] : []),
        ...(schema["additionalProperties"] !== false ? [`${tool.name}: open`] : []),
        ...(!Array.isArray(schema["required"]) ? [`${tool.name}: no required list`] : []),
      ];
    }),
  H7: ({ tools }: Audited) =>
    tools.flatMap((tool) =>
      (
        [
          ["input", tool.inputSchema],
          ["output", tool.outputSchema],
        ] as const
      ).flatMap(([kind, schema]) => {
        if (!schema) return [];
        const rendered = compactDiscoverySchema(schema);
        const bytes = utf8Length(rendered.text);
        return bytes > MAX_COMPACT_DISCOVERY_SCHEMA_BYTES || rendered.truncated
          ? [`${tool.name} ${kind}: ${bytes} bytes`]
          : [];
      }),
    ),
  H8: ({ tools }: Audited) => tools.filter((tool) => tool.outputSchema === undefined).map((tool) => tool.name),
  H10: ({ connector, tools }: Audited) => {
    const found: string[] = [];
    const guide = connector.usageGuide;
    if (typeof guide === "object" && guide.content.includes(GUIDE_PAGING_SECTION))
      found.push(`guide states continuation in ${GUIDE_PAGING_SECTION}`);
    for (const tool of tools) {
      const page = (tool.outputSchema as any)?.properties?.page;
      if (!page || fixedLastPage(page.properties?.hasMore)) continue;
      const pageFields = page.properties;
      if (!pageFields) {
        found.push(`${tool.name}: page declares no properties`);
        continue;
      }
      const cursor = (tool.inputSchema as any)?.properties?.cursor;
      if (cursor) {
        if (!/nextCursor/.test(cursor.description)) found.push(`${tool.name}: cursor does not mention nextCursor`);
      } else {
        if (!String(pageFields.param?.description).includes(HATCH_CONTINUATION))
          found.push(`${tool.name}: page.param does not say how to continue`);
        if (canonicalJson(pageFields.in?.enum) !== canonicalJson(["query", "body"]))
          found.push(`${tool.name}: page.in is not query or body`);
      }
      const incomplete = String(pageFields.hasMore?.description).includes(INCOMPLETE_WITHOUT_CURSOR);
      if (pageFields.param && !incomplete) found.push(`${tool.name}: hatch hasMore does not say data is incomplete`);
      if (!pageFields.param && incomplete) found.push(`${tool.name}: a named tool reports data it cannot continue`);
    }
    return found;
  },
  H12: ({ connector, conventions }: Audited) => {
    const test = connector.testCredential ?? connector.testCredentials;
    if (conventions.auth === "delegated")
      return [
        ...(connector.credential !== undefined ? ["delegated, yet declares an operator credential"] : []),
        ...(connector.startAuth !== undefined ? ["delegated, yet starts an authorization"] : []),
        ...(test !== undefined ? ["delegated, yet tests a credential"] : []),
      ];
    if (conventions.auth === "oauth")
      return [
        ...(connector.credential !== undefined ? ["oauth, yet declares an operator credential"] : []),
        ...(typeof connector.startAuth !== "function" ? ["oauth without startAuth"] : []),
      ];
    return [
      ...(connector.credential === undefined ? ["no operator credential"] : []),
      ...(typeof test !== "function" ? ["no testCredential or testCredentials"] : []),
    ];
  },
  H13: ({ connector }: Audited) => {
    const guide = connector.usageGuide;
    if (typeof guide !== "object") return ["usageGuide is not structured"];
    return [
      ...(!guide.summary ? ["guide declares no summary"] : []),
      ...(utf8Length(guide.summary ?? "") > GUIDE_SUMMARY_BYTES
        ? [`guide summary is ${utf8Length(guide.summary ?? "")} bytes`]
        : []),
      ...(String(guide.content).includes("undefined") ? ["guide content renders undefined"] : []),
    ];
  },
} satisfies Partial<Record<HandWrittenId, (provider: Audited) => string[]>>;

type CheckedId = keyof typeof CHECKS;
const CHECKED = Object.keys(CHECKS) as CheckedId[];

function unevaluable(address: string, schema: JsonSchema): boolean {
  const failure = validateToolInput(schema, {} satisfies Record<string, never>, {
    address,
    logger: silentLogger,
    failClosed: true,
  });
  return failure?.message.includes(UNEVALUABLE) ?? false;
}

function proxiesAmong(kinds: Readonly<Record<string, string>>): string[] {
  return Object.entries(kinds)
    .filter(([, kind]) => kind !== "api")
    .map(([name]) => name);
}

interface Excused {
  readonly because: string;
  readonly excuses: RegExp;
}

interface Exemption {
  readonly auditedAs: Conventions;
  readonly exemptFrom: Readonly<Partial<Record<CheckedId, Excused>>>;
}

const UNAUDITED: Readonly<Record<string, Exemption>> = {
  github: {
    auditedAs: { verbs: [], auth: "credential" },
    exemptFrom: {
      H2: {
        because: "Its fixture lists no verbs for its names to open with.",
        excuses: /^[a-z][a-z0-9_]*: opens with an unlisted verb$/,
      },
      H12: {
        because:
          "Its GitHub App credential has no testCredential or testCredentials for the operator's Test action to run.",
        excuses: /^no testCredential or testCredentials$/,
      },
    },
  },
};

const providers = await Promise.all(
  providerFixtures
    .filter((fixture) => fixture.conventions !== undefined)
    .map(async (fixture) => {
      const connector = fixture.create();
      return {
        name: fixture.name,
        connector,
        tools: await connector.listTools(CONTEXT),
        conventions: fixture.conventions!,
      };
    }),
);

describe.each(providers)("$name meets the hand-written provider conventions", (provider) => {
  it(`names every tool snake_case, opening with a listed verb or as a hatch (${decides("H2")})`, () => {
    expect(CHECKS.H2(provider), breaks("H2")).toEqual([]);
  });

  it(`gives every tool a closed, required-listing top-level schema (${decides("H5")})`, () => {
    expect(CHECKS.H5(provider), breaks("H5")).toEqual([]);
  });

  it(`keeps every compact input and output render inside the budget (${decides("H7")})`, () => {
    expect(CHECKS.H7(provider), breaks("H7")).toEqual([]);
  });

  it(`declares an output schema on every tool (${decides("H8")})`, () => {
    expect(CHECKS.H8(provider), breaks("H8")).toEqual([]);
  });

  it(`states continuation on the cursor and the page, never in the guide (${decides("H10")})`, () => {
    expect(CHECKS.H10(provider), breaks("H10")).toEqual([]);
  });

  it(`declares an operator credential and a test for it (${decides("H12")})`, () => {
    expect(CHECKS.H12(provider), breaks("H12")).toEqual([]);
  });

  it(`carries a structured guide with a declared summary (${decides("H13")})`, () => {
    expect(CHECKS.H13(provider), breaks("H13")).toEqual([]);
  });
});

const tool = (name: string, extra: Partial<ToolDef> = {}): ToolDef => ({
  name,
  inputSchema: { type: "object", properties: {}, additionalProperties: false, required: [] },
  outputSchema: { type: "object" },
  ...extra,
});
const auditing = (overrides: Partial<Audited>): Audited => ({
  connector: { usageGuide: { content: "# Acme\n\nRoute here.", summary: "Acme records." } },
  tools: [],
  conventions: { verbs: ["list"], auth: "delegated" },
  ...overrides,
});
const paged = (hasMore: object, page: object = {}) => ({
  type: "object",
  properties: { page: { type: "object", properties: { hasMore, ...page } } },
});
const CURSOR = {
  type: "object",
  properties: { cursor: { type: "string", description: "Pass nextCursor back." } },
  additionalProperties: false,
  required: [],
};
const HATCH_PAGE = {
  param: { type: "string", description: HATCH_CONTINUATION },
  in: { type: "string", enum: ["query", "body"] },
};

const VIOLATIONS: readonly [CheckedId, Audited, readonly unknown[]][] = [
  ["H2", auditing({ tools: [tool("listRecords")] }), ["listRecords: not snake_case"]],
  ["H2", auditing({ tools: [tool("fetch_records")] }), ["fetch_records: opens with an unlisted verb"]],
  ["H2", auditing({ tools: [tool("acme_api")] }), ["acme_api: opens with an unlisted verb"]],
  ["H2", auditing({ tools: [tool("listing_records")] }), ["listing_records: opens with an unlisted verb"]],
  ["H2", auditing({ tools: [tool("acme_api_read_all")] }), ["acme_api_read_all: opens with an unlisted verb"]],
  [
    "H2",
    auditing({
      tools: [tool("acme_api_read"), tool("acme_records")],
      conventions: { verbs: ["list", "acme"], auth: "delegated" },
    }),
    ["acme_records: opens with its hatch prefix, not a verb"],
  ],
  [
    "H5",
    auditing({ tools: [tool("list_rows", { inputSchema: { type: "array" } })] }),
    ["list_rows: not an object", "list_rows: open", "list_rows: no required list"],
  ],
  [
    "H5",
    auditing({
      tools: [tool("list_rows", { inputSchema: { type: "object", additionalProperties: true, required: [] } })],
    }),
    ["list_rows: open"],
  ],
  [
    "H7",
    auditing({
      tools: [
        tool("list_rows", {
          outputSchema: {
            type: "object",
            properties: Object.fromEntries(
              Array.from({ length: 80 }, (_, index) => [`record_field_${index}`, { type: "string" }]),
            ),
          },
        }),
      ],
    }),
    [expect.stringMatching(/^list_rows output: \d+ bytes$/)],
  ],
  ["H8", auditing({ tools: [{ name: "list_rows", inputSchema: tool("x").inputSchema! }] }), ["list_rows"]],
  [
    "H10",
    auditing({
      connector: { usageGuide: { content: `# Acme\n\n${GUIDE_PAGING_SECTION} pass the cursor.`, summary: "Acme." } },
    }),
    [`guide states continuation in ${GUIDE_PAGING_SECTION}`],
  ],
  [
    "H10",
    auditing({
      tools: [tool("list_rows", { outputSchema: { type: "object", properties: { page: { type: "object" } } } })],
    }),
    ["list_rows: page declares no properties"],
  ],
  [
    "H10",
    auditing({
      tools: [
        tool("list_rows", {
          inputSchema: { type: "object", properties: { cursor: { type: "string", description: "Next page." } } },
          outputSchema: paged({ type: "boolean" }),
        }),
      ],
    }),
    ["list_rows: cursor does not mention nextCursor"],
  ],
  [
    "H10",
    auditing({
      tools: [
        tool("acme_api_read", {
          outputSchema: paged(
            { type: "boolean" },
            { param: { type: "string", description: "Next page." }, in: { type: "string", enum: ["query"] } },
          ),
        }),
      ],
    }),
    [
      "acme_api_read: page.param does not say how to continue",
      "acme_api_read: page.in is not query or body",
      "acme_api_read: hatch hasMore does not say data is incomplete",
    ],
  ],
  [
    "H10",
    auditing({
      tools: [
        tool("list_rows", {
          inputSchema: CURSOR,
          outputSchema: paged({ type: "boolean", description: INCOMPLETE_WITHOUT_CURSOR }),
        }),
      ],
    }),
    ["list_rows: a named tool reports data it cannot continue"],
  ],
  [
    "H12",
    auditing({
      connector: {
        usageGuide: "# Acme",
        credential: { fields: [] } as never,
        startAuth: async () => ({}) as never,
        testCredential: async () => ({}) as never,
      },
    }),
    [
      "delegated, yet declares an operator credential",
      "delegated, yet starts an authorization",
      "delegated, yet tests a credential",
    ],
  ],
  [
    "H12",
    auditing({ connector: { credential: { fields: [] } as never }, conventions: { verbs: [], auth: "oauth" } }),
    ["oauth, yet declares an operator credential", "oauth without startAuth"],
  ],
  [
    "H12",
    auditing({ connector: {}, conventions: { verbs: [], auth: "credential" } }),
    ["no operator credential", "no testCredential or testCredentials"],
  ],
  [
    "H12",
    auditing({
      connector: { credential: { fields: [] } as never, testCredential: {} as never },
      conventions: { verbs: [], auth: "credential" },
    }),
    ["no testCredential or testCredentials"],
  ],
  ["H13", auditing({ connector: { usageGuide: "# Acme" } }), ["usageGuide is not structured"]],
  ["H13", auditing({ connector: {} }), ["usageGuide is not structured"]],
  ["H13", auditing({ connector: { usageGuide: { content: "# Acme", summary: "" } } }), ["guide declares no summary"]],
  [
    "H13",
    auditing({ connector: { usageGuide: { content: "# Acme\n\nundefined" } } }),
    ["guide declares no summary", "guide content renders undefined"],
  ],
  [
    "H13",
    auditing({ connector: { usageGuide: { content: "# Acme", summary: "é".repeat(61) } } }),
    ["guide summary is 122 bytes"],
  ],
];

describe("each convention check rejects a provider that breaks it", () => {
  it("accepts a provider that keeps every convention", () => {
    const keeps = auditing({
      tools: [
        tool("list_records", { inputSchema: CURSOR, outputSchema: paged({ type: "boolean" }) }),
        tool("acme_api_read", {
          outputSchema: paged({ type: "boolean", description: INCOMPLETE_WITHOUT_CURSOR }, HATCH_PAGE),
        }),
        tool("list_all", { outputSchema: paged({ const: false }) }),
        tool("list_last", { outputSchema: paged({ enum: [false] }) }),
      ],
    });
    expect(Object.fromEntries(CHECKED.map((id) => [id, CHECKS[id](keeps)]))).toEqual(
      Object.fromEntries(CHECKED.map((id) => [id, []])),
    );
  });

  it("breaks every check in at least one case", () => {
    expect([...new Set(VIOLATIONS.map(([id]) => id))].sort()).toEqual([...CHECKED].sort());
  });

  it.each(VIOLATIONS)("%s", (id, provider, findings) => {
    expect(CHECKS[id](provider)).toEqual(findings);
  });

  it("holds the summary to 120 bytes, not 121", () => {
    const at = (summary: string) => CHECKS.H13(auditing({ connector: { usageGuide: { content: "# Acme", summary } } }));
    expect(at("x".repeat(120))).toEqual([]);
    expect(at("x".repeat(121))).toEqual(["guide summary is 121 bytes"]);
  });
});

describe("the convention table", () => {
  it("decides in this suite exactly the conventions it says this suite decides", () => {
    const claimed = Object.entries(HAND_WRITTEN)
      .filter(([, convention]) => convention.decided.in === "this suite")
      .map(([id]) => id);
    expect([...decidedHere].sort()).toEqual(claimed.sort());
  });

  it("names, for each convention decided elsewhere, the suites the Node provider standard checks", () => {
    const elsewhere = Object.entries(CONVENTIONS).flatMap(([id, { decided }]) =>
      decided.in === "other suites" ? [[id, decided.evidence] as const] : [],
    );
    expect(Object.fromEntries(elsewhere)).toEqual(CONVENTION_EVIDENCE);
  });

  it("audits hand-written api() providers only, so P1–P13 wait for a hosted-MCP proxy to ship", () => {
    expect(proxiesAmong({ crm: "api", tickets: "hosted", relay: "mcp" })).toEqual(["tickets", "relay"]);
    expect(proxiesAmong(providerKinds), (Object.keys(PROXY) as ProxyId[]).map(breaks).join("\n")).toEqual([]);
  });

  it("audits every provider except the recorded exemptions, each still needed", async () => {
    expect(providers.map(({ name }) => name)).toEqual(
      providerFixtures.map(({ name }) => name).filter((name) => !(name in UNAUDITED)),
    );
    expect(providerFixtures.filter((fixture) => fixture.conventions === undefined).map(({ name }) => name)).toEqual(
      Object.keys(UNAUDITED),
    );
    for (const [name, { auditedAs, exemptFrom }] of Object.entries(UNAUDITED)) {
      const connector = providerFixtures.find((fixture) => fixture.name === name)!.create();
      const audited: Audited = { connector, tools: await connector.listTools(CONTEXT), conventions: auditedAs };
      for (const id of CHECKED) {
        const found = CHECKS[id](audited);
        const exemption = exemptFrom[id];
        if (exemption === undefined) expect(found, `${name} ${breaks(id)}`).toEqual([]);
        else {
          expect(found, `${name} no longer needs its ${id} exemption: ${exemption.because}`).not.toEqual([]);
          expect(
            found.filter((finding) => !exemption.excuses.test(finding)),
            `${name} ${breaks(id)} Exempt only because: ${exemption.because}`,
          ).toEqual([]);
        }
      }
    }
  });
});

describe("hand-written providers refuse schemas they cannot enforce (H5)", () => {
  it(`ships no schema the validator cannot evaluate (${decides("H5")})`, () => {
    expect(unevaluable("fixture.unevaluable", { $ref: "#/$defs/absent" })).toBe(true);
    expect(unevaluable("fixture.required", { type: "object", required: ["id"] })).toBe(false);
    const found = providers.flatMap(({ name, tools }) =>
      tools
        .filter((tool) => tool.inputSchema !== undefined && unevaluable(`${name}.${tool.name}`, tool.inputSchema))
        .map((tool) => `${name}.${tool.name}`),
    );
    expect(found, breaks("H5")).toEqual([]);
  });

  it(`refuses an argument the schema does not declare, before any request (${decides("H5")})`, async () => {
    const { connector } = providers.find((provider) => provider.name === "stripe")!;
    const requests = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", requests);
    try {
      await expect(
        connector.callTool("stripe_api_read", { path: "/v1/account", workspace: "nope" }, CONTEXT),
        breaks("H5"),
      ).rejects.toMatchObject({ code: "invalid_args" });
      expect(requests, breaks("H5")).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Cloudflare states its two pagination conventions in the schema (H10)", () => {
  it(`names the page parameter beside every next value (${decides("H10")})`, async () => {
    const { tools } = providers.find((provider) => provider.name === "cloudflare")!;
    for (const name of ["cloudflare_api_read", "list_zones", "list_accounts"]) {
      const page = (tools.find((tool) => tool.name === name)!.outputSchema as any).properties.page;
      expect(page.properties.hasMore, `${name} ${breaks("H10")}`).toBeDefined();
      if (name === "cloudflare_api_read") expect(page.properties.param, `${name} ${breaks("H10")}`).toBeDefined();
      else expect(page.properties.nextCursor, `${name} ${breaks("H10")}`).toBeDefined();
    }
  });
});

describe("Stripe splits its guarded raw access by safety class (H14)", () => {
  it(`reads through GET and reviewed queries, and writes through one destructive tool (${decides("H14")})`, () => {
    const { connector, tools } = providers.find((provider) => provider.name === "stripe")!;
    const hatch = Object.fromEntries(
      tools.filter((tool) => tool.name.startsWith("stripe_api_")).map((tool) => [tool.name, tool.annotations]),
    );
    expect(hatch, breaks("H14")).toEqual({
      stripe_api_search: { readOnlyHint: true },
      stripe_api_details: { readOnlyHint: true },
      stripe_api_read: { readOnlyHint: true },
      stripe_api_write: { readOnlyHint: false, destructiveHint: true },
    });
    const guide = connector.usageGuide;
    if (typeof guide !== "object" || guide === undefined) {
      throw new Error("expected a structured usage guide");
    }
    expect(guide.content, breaks("H14")).toContain("refused by design");
  });
});

const authoredProviders = await Promise.all(
  providerFixtures.map(async (fixture) => ({
    name: fixture.name,
    tools: await authoredTools(
      providerKinds[fixture.name]!,
      {
        name: fixture.name,
        ...(authoredFixtures[fixture.name] ? { createAuthored: authoredFixtures[fixture.name]! } : {}),
      },
      CONTEXT,
    ),
  })),
);

describe("a read-only connection is not served its write rules", () => {
  const content = (name: string, options: object) => {
    const guide = providerFixtures.find((fixture) => fixture.name === name)!.create("fixture", options).usageGuide;
    if (typeof guide !== "object") throw new Error("expected a structured usage guide");
    return guide.content;
  };
  it.each([
    ["slides", "## Edit at the version you read"],
    ["sheets", "## Edit and reconcile"],
    ["forms", "## Editing without losing structure"],
    ["meet", "## Creating and changing spaces"],
    ["people", "## Editing contacts"],
    ["gmail", "## Draft recovery"],
    ["tithely", "## Writes"],
    ["planning-center", "deleting a\nprofile is permanent"],
    ["planning-center", "may break another integration"],
    ["planning-center", "changes financial"],
  ])("%s: %s", (name, rule) => {
    expect(content(name, {})).toContain(rule);
    expect(content(name, { readOnly: true })).not.toContain(rule);
  });
  it("github keeps its merge rules for a writable connection", () => {
    const options = { readOnly: true };
    expect(content("github", {})).toContain("## Release and merge semantics");
    expect(content("github", options)).not.toContain("## Release and merge semantics");
  });
  it("quickbooks, read-only by default, serves write rules only when writes are enabled", () => {
    for (const options of [{}, { readOnly: true }]) {
      const guide = content("quickbooks", options);
      expect(guide).not.toContain("## Writes");
      expect(guide).not.toContain("requestId");
      expect(guide).toContain("Amounts are decimal currency units, not cents.");
    }
    const writable = content("quickbooks", { readOnly: false });
    expect(writable).toContain("reconcile, never resend");
    expect(writable).toContain("`NotSet` cannot prove no earlier delivery occurred.");
  });
  it("serves no operator instruction", () => {
    for (const fixture of providerFixtures) {
      const guide = fixture.create().usageGuide;
      if (typeof guide === "object")
        expect(guide.content, fixture.name).not.toMatch(/deployment code must|set readOnly/i);
    }
  });
});

describe("standard api() surfaces share one agent-facing shape (S1–S6)", () => {
  it("holds every provider to the S rules, on this runtime", () => {
    expect(authoredProviders.map(({ name }) => name)).toEqual(providerFixtures.map(({ name }) => name));
    const found = authoredProviders.flatMap(({ name, tools }) =>
      surfaceViolations(tools!).map((finding) => `${name} ${finding}`),
    );
    expect(found).toEqual([]);
  });
});

describe("hatch details list selectable response fields, hint withheld ones, and promise nothing (S5)", () => {
  const GITHUB_SCOPED_REPOSITORY: Readonly<Record<string, string>> = { owner: "acme", repo: "one" };
  const GRANOLA_NOTE_ID = "not_abcdefghij1234";
  const filled = (name: string, path: string, param: string, schema: any): string => {
    if (name === "github" && GITHUB_SCOPED_REPOSITORY[param]) return GITHUB_SCOPED_REPOSITORY[param];
    if (name === "granola") return GRANOLA_NOTE_ID;
    if (name === "breeze") return "1";
    if (name === "quickbooks") return path.startsWith("/companyinfo/") ? QUICKBOOKS_REALM : "42";
    return sample(schema, "fixture1");
  };
  const sample = (schema: any, text: string): any => {
    const type = Array.isArray(schema?.type) ? schema.type[0] : schema?.type;
    if (schema?.enum?.length) return schema.enum[0];
    if (schema?.anyOf?.length) return sample(schema.anyOf[0], text);
    if (type === "integer" || type === "number") return schema.minimum ?? 1;
    if (type === "boolean") return true;
    if (type === "array") return [sample(schema.items, text)];
    if (type === "object")
      return Object.fromEntries(
        (schema.required ?? []).map((key: string) => [key, sample(schema.properties?.[key], text)]),
      );
    if (schema?.format === "date-time") return "2026-01-01T00:00:00Z";
    if (schema?.format === "date") return "2026-01-01";
    return text;
  };
  const IN_BAND_ENVELOPES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    breeze: { success: true, errors: null },
    cloudflare: { success: true },
    granola: { hasMore: false, cursor: null, id: GRANOLA_NOTE_ID },
    overflow: { totalCount: 1 },
    stripe: { has_more: false },
    tithely: { status: "success" },
  };
  const secret = (index: number) => `sk_live_51Hq${index}Zx9eR4tY7uI0pA3sD6fGhJ`;
  const SENT_SECRET_WINDOW = 8;
  const SAMPLED_READS = 8;
  const PASS_THROUGH_SHAPES = ["https://hooks.example", 7, true] as const;
  it("fills values with secrets that share no redaction window with the harness credentials", () => {
    const windows = HARNESS_CREDENTIALS.flatMap((credential) =>
      Array.from({ length: Math.max(0, credential.length - SENT_SECRET_WINDOW + 1) }, (_, at) =>
        credential.slice(at, at + SENT_SECRET_WINDOW),
      ),
    );
    expect(windows.length).toBeGreaterThan(HARNESS_CREDENTIALS.length);
    for (const index of [0, 1, 10, 99]) expect(windows.filter((window) => secret(index).includes(window))).toEqual([]);
  });
  it.each(providerFixtures.map((fixture) => fixture.name))("%s", { timeout: 120_000 }, async (name) => {
    const world = await readWorld(name);
    const tools = await world.connector.listTools(world.context());
    const details = tools.find((tool) => tool.name.endsWith("_api_details"));
    if (!details) return;
    const schema = (details.outputSchema as any).properties.response.properties;
    expect(schema.fields.description).toMatch(/Not a readability promise: value safety may still withhold or redact/);
    expect(schema.withheld.description).toMatch(/Best-effort hint.*An unlisted path may still be withheld or redacted/);
    const prefix = details.name.replace(/_details$/, "");
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = (await world.connector.callTool(`${prefix}_${tool}`, args, world.context())) as any;
      return result?.structuredContent ?? result;
    };
    const operations = new Map<string, { method: string; path: string }>();
    for (const query of ["list", "get", "retrieve", "read"]) {
      const found = await call("search", { query, limit: 8 }).catch(() => ({ operations: [] }));
      for (const op of found.operations)
        if (op.tool === `${prefix}_read`) operations.set(`${op.method} ${op.path}`, op);
    }
    let tested = 0;
    let hinted = 0;
    let shapeReads = 0;
    const problems: string[] = [];
    for (const { method, path } of [...operations.values()].slice(0, SAMPLED_READS)) {
      const contract = await call("details", { method, path });
      const response = contract.response;
      if (!response) continue;
      tested += 1;
      const label = `${method} ${path}`;
      expect(await call("details", { method, path }), label).toEqual(contract);
      const withheld: string[] = response.withheld ?? [];
      expect(new Set(response.fields).size, label).toBe(response.fields.length);
      expect(
        withheld.filter((field) => !response.fields.includes(field)),
        label,
      ).toEqual([]);
      expect(response.fields.length).toBeLessThanOrEqual(RESPONSE_BUDGET.paths);
      expect(response.fields.every((field: string) => field.length <= RESPONSE_BUDGET.pathChars)).toBe(true);
      const args: Record<string, unknown> = {
        ...(method === "GET" ? {} : { method }),
        path: path.replace(/\{([^}]+)\}/g, (_: string, param: string) =>
          filled(name, path, param, contract.parameters.find((entry: any) => entry.name === param)?.schema),
        ),
      };
      const query = Object.fromEntries(
        contract.parameters
          .filter((entry: any) => entry.in === "query" && entry.required)
          .map((entry: any) => [entry.name, sample(entry.schema, "fixture1")]),
      );
      if (Object.keys(query).length) args["query"] = query;
      if (contract.body?.required) {
        const body = contract.body.schema;
        args["body"] = Object.fromEntries(
          (body.required ?? []).map((key: string) => [key, sample(body.properties?.[key], "fixture1")]),
        );
      }
      const body = populated(response, secret, IN_BAND_ENVELOPES[name]);
      world.serve(body);
      const outcome = (extra: Record<string, unknown>): Promise<{ result?: any; error?: string }> =>
        call("read", { ...args, ...extra }).then(
          (result) => ({ result }),
          (error: any) => ({ error: `${error?.code}: ${error?.message}` }),
        );
      const control = await outcome({ fields: ["connecta_undeclared"] });
      expect(control.error, label).toMatch(
        /^invalid_args: .*\/fields\/0: expected a path beginning with a property of/,
      );
      expect(control.error, label).not.toContain("connecta_undeclared");
      const whole = await outcome({});
      if (!whole.result) problems.push(`${label}: ${whole.error}`);
      for (let at = 0; at < response.fields.length; at += 50) {
        const chunk: string[] = response.fields.slice(at, at + 50);
        const read = await outcome({ fields: chunk });
        if (!read.result) {
          problems.push(`${label}: ${read.error}`);
          continue;
        }
        for (const field of chunk) {
          const sent = valuesAt(body, field);
          const got = valuesAt(read.result.data, field);
          if (canonicalJson(got) !== canonicalJson(valuesAt(whole.result?.data, field)))
            problems.push(`${label} ${field}: selects a different value`);
          if (withheld.includes(field) && canonicalJson(got) === canonicalJson(sent))
            problems.push(`${label} ${field}: hinted withheld, read whole`);
        }
      }
      for (const shape of PASS_THROUGH_SHAPES) {
        if (!withheld.length) break;
        const shaped = populated(response, () => shape, IN_BAND_ENVELOPES[name]);
        world.serve(shaped);
        for (let at = 0; at < withheld.length; at += 50) {
          const chunk = withheld.slice(at, at + 50);
          const read = await outcome({ fields: chunk });
          if (!read.result) continue;
          shapeReads += 1;
          for (const field of chunk)
            if (canonicalJson(valuesAt(read.result.data, field)) === canonicalJson(valuesAt(shaped, field)))
              problems.push(`${label} ${field}: hinted withheld, read ${JSON.stringify(shape)} whole`);
        }
      }
      if (withheld.length) hinted += 1;
    }
    expect(tested).toBeGreaterThan(0);
    expect(tested).toBeLessThanOrEqual(SAMPLED_READS);
    expect(problems).toEqual([]);
    if (hinted) expect(shapeReads, name).toBeGreaterThan(0);
  });

  const ACCOUNT = "0123456789abcdef0123456789abcdef";
  const unwrap = async (result: Promise<unknown>) => {
    const value = (await result) as any;
    return value?.structuredContent ?? value;
  };
  const intent = { id: "pi_1", object: "payment_intent", amount: 500, client_secret: "pi_1_secret_stored" };
  it("stripe /v1/webhook_endpoints/{webhook_endpoint}: an origin-reduced URL is no hint, and a bare origin reads unchanged", async () => {
    const world = await readWorld("stripe");
    const body = {
      id: "we_1",
      object: "webhook_endpoint",
      url: "https://hooks.example",
      secret: "whsec_stored_signing_secret",
      status: "enabled",
    };
    world.serve(body);
    const details = await unwrap(
      world.connector.callTool(
        "stripe_api_details",
        { method: "GET", path: "/v1/webhook_endpoints/{webhook_endpoint}" },
        world.context(),
      ),
    );
    expect(details.response.fields).toEqual(expect.arrayContaining(["url", "secret"]));
    expect(details.response.withheld).toContain("secret");
    expect(details.response.withheld).not.toContain("url");
    const read = await unwrap(
      world.connector.callTool(
        "stripe_api_read",
        { path: "/v1/webhook_endpoints/we_1", fields: ["url", "secret"] },
        world.context(),
      ),
    );
    expect(read.data.url).toBe("https://hooks.example");
    expect(JSON.stringify(read)).not.toContain("whsec_stored_signing_secret");
    world.serve({ ...body, url: "https://hooks.example/stripe/private-route" });
    const reduced = await unwrap(
      world.connector.callTool(
        "stripe_api_read",
        { path: "/v1/webhook_endpoints/we_1", fields: ["url"] },
        world.context(),
      ),
    );
    expect(reduced.data.url).not.toContain("private-route");
    expect(reduced.data.url).toBe("https://hooks.example/[redacted]");
  });

  it.each([
    {
      name: "cloudflare",
      template: "/accounts/{account_id}/builds/workers/{script_name}/deploy_hooks",
      path: `/accounts/${ACCOUNT}/builds/workers/edge-worker/deploy_hooks`,
      body: {
        success: true,
        errors: [],
        messages: [],
        result: [
          {
            deploy_hook_uuid: "8c3e1b0a-1d2f-4a5b-9c6d-7e8f9a0b1c2d",
            deploy_hook_name: "main deploys",
            branch: "main",
            created_on: "2026-01-01T00:00:00Z",
          },
        ],
        result_info: { page: 1, per_page: 20, count: 1, total_count: 1 },
      },
      paths: ["result[].deploy_hook_uuid"],
      hinted: ["result[].deploy_hook_uuid"],
      secrets: ["8c3e1b0a-1d2f-4a5b-9c6d-7e8f9a0b1c2d"],
    },
    {
      name: "cloudflare",
      template: "/accounts/{account_id}/logpush/jobs",
      path: `/accounts/${ACCOUNT}/logpush/jobs`,
      body: {
        success: true,
        errors: [],
        messages: [],
        result: [
          {
            id: 7,
            name: "worker traces",
            dataset: "workers_trace_events",
            enabled: true,
            destination_conf:
              "s3://logs-bucket/workers?region=us-east-1&access-key-id=AKIAFIXTURE&secret-access-key=logpush-stored-secret",
          },
        ],
      },
      paths: ["result[].destination_conf"],
      unhinted: { "result[].destination_conf": "Reduced to its origin, so a bare origin reads unchanged." },
      secrets: ["logpush-stored-secret", "AKIAFIXTURE"],
    },
    {
      name: "vercel",
      template: "/v2/integrations/log-drains",
      path: "/v2/integrations/log-drains",
      body: [
        {
          id: "ld_1",
          name: "drain",
          url: "https://drain.example/ingest",
          headers: { "X-Custom": "stored-drain-secret" },
        },
      ],
      paths: ["headers"],
      secrets: ["stored-drain-secret"],
    },
    {
      name: "vercel",
      template: "/v13/deployments/{idOrUrl}",
      path: "/v13/deployments/dpl_1",
      body: { id: "dpl_1", name: "web", readyState: "READY", env: ["API_TOKEN=stored-env-secret"] },
      paths: ["env"],
      secrets: ["stored-env-secret"],
    },
    {
      name: "vercel",
      template: "/v9/projects/{idOrName}",
      path: "/v9/projects/web",
      body: {
        id: "prj_1",
        name: "web",
        protectionBypass: { "bypass-secret-abc123": { createdAt: 1767225600000, scope: "automation-bypass" } },
      },
      paths: ["protectionBypass"],
      unhinted: { protectionBypass: "Metadata whose keys are secrets: redacting a key depends on its value." },
      secrets: ["bypass-secret-abc123"],
    },
    {
      name: "stripe",
      template: "/v1/events/{id}",
      path: "/v1/events/evt_1",
      body: { id: "evt_1", object: "event", type: "payment_intent.succeeded", data: { object: intent } },
      paths: ["data"],
      secrets: ["pi_1_secret_stored"],
    },
    {
      name: "stripe",
      template: "/v1/checkout/sessions/{session}",
      path: "/v1/checkout/sessions/cs_1",
      body: { id: "cs_1", object: "checkout.session", mode: "payment", payment_intent: intent },
      paths: ["payment_intent"],
      secrets: ["pi_1_secret_stored"],
    },
    {
      name: "docs",
      template: "/documents/{documentId}",
      path: "/documents/doc_1",
      body: {
        documentId: "doc_1",
        title: "Launch plan",
        inlineObjects: {
          "kix.1": {
            objectId: "kix.1",
            inlineObjectProperties: {
              embeddedObject: {
                imageProperties: {
                  contentUri: "https://lh3.googleusercontent.com/stored-content-capability",
                  sourceUri: "https://images.example/a.png",
                },
              },
            },
          },
        },
      },
      paths: ["inlineObjects"],
      secrets: ["stored-content-capability"],
    },
  ])(
    "$name $template: listed and selectable, yet redacted on read",
    async ({ name, template, path, body, paths, hinted, unhinted, secrets }) => {
      const world = await readWorld(name);
      world.serve(body);
      const details = await unwrap(
        world.connector.callTool(`${name}_api_details`, { method: "GET", path: template }, world.context()),
      );
      for (const [field, reason] of Object.entries(unhinted ?? {}))
        expect(details.response.withheld ?? [], `${field}: ${reason}`).not.toContain(field);
      await expectRedactedOnRead({
        details: () =>
          unwrap(world.connector.callTool(`${name}_api_details`, { method: "GET", path: template }, world.context())),
        read: (fields) => unwrap(world.connector.callTool(`${name}_api_read`, { path, fields }, world.context())),
        body,
        paths,
        ...(hinted ? { hinted } : {}),
        secrets,
      });
    },
  );
});

const SAME_ACCESS: Record<string, Record<string, unknown>> = {
  breeze: { subdomain: "otherchurch", defaultPageSize: 30 },
  ccb: { defaultPerPage: 50 },
  intercom: { region: "eu" },
  "planning-center": { defaultPageSize: 30 },
  quickbooks: { realmId: "987654321" },
};
const OTHER_ACCESS: [provider: string, options: Record<string, unknown>, than?: Record<string, unknown>][] = [
  ...GOOGLE_PRODUCTS.map((name): [string, Record<string, unknown>, Record<string, unknown>] => [
    name,
    { subject: "bob@org.example" },
    { subject: () => "bob@org.example" },
  ]),
  ["ccb", { access: "read" }, { access: "read-write" }],
  ["ccb", { access: undefined, scopes: ["read:individuals"] }, { access: "read" }],
  ["ccb", { mode: "identity" }, { mode: "system" }],
  ["ccb", { environment: "sandbox" }, { environment: "production" }],
  ["ccb", { sensitiveFields: "return" }],
  ["cloudflare", { pin: { accountIds: ["a".repeat(32)] } }, { pin: undefined }],
  ["cloudflare", { auth: { type: "globalApiKey" }, unpinned: true, pin: undefined }, { pin: undefined }],
  ["github", { scopes: [{ org: "acme", access: "read-write" }] }, { scopes: [{ org: "acme", access: "read" }] }],
  ["intercom", { admin: () => "12" }, { admin: "12" }],
  ["overflow", { environment: "staging" }, { environment: "production" }],
  ["people", { sensitiveFields: "return" }],
  ["planning-center", { excludeApps: ["giving"] }],
  ["quickbooks", { readOnly: false }, { readOnly: true }],
  ["quickbooks", { environment: "production" }, { environment: "sandbox" }],
  ["stripe", { mode: "production" }, { mode: "sandbox" }],
  ["stripe", { connectedAccount: "acct_fixture" }],
  ["tithely", { environment: "live" }, { environment: "test" }],
  ["tithely", { sensitiveFields: "return" }],
  ["vercel", { pin: { teamId: "team_alice" }, teamId: "team_alice" }, { teamId: "team_alice" }],
];

describe("shared account guides (#1545)", () => {
  const holders = (name: string, first: Record<string, unknown>, second: Record<string, unknown>) => {
    const fixture = providerFixtures.find((candidate) => candidate.name === name)!;
    const create = fixture.create as unknown as (id: string, options: object) => Connector;
    const connectors = ["alice", "bob"].map((id, index) => ({
      ...create(id, { purpose: `${id}'s account.`, ...(index === 0 ? first : second) }),
      account: { product: name, label: id },
    }));
    const shared = sharedGuides(connectors);
    return connectors.map((connector) => guideHolder(connector, shared).id);
  };

  it.each(providerFixtures.map(({ name }) => name))(
    "%s accounts that differ only in identity share one guide",
    (name) => {
      expect(holders(name, {}, SAME_ACCESS[name] ?? {})).toEqual(["alice", "alice"]);
      if ((GOOGLE_PRODUCTS as readonly string[]).includes(name))
        expect(holders(name, { subject: "alice@org.example" }, { subject: "bob@org.example" })).toEqual([
          "alice",
          "alice",
        ]);
      expect(holders(name, {}, { readOnly: name !== "quickbooks" })).toEqual(["alice", "bob"]);
    },
  );

  it.each(OTHER_ACCESS)("%s accounts with different access keep their own guides: %j", (name, options, than = {}) => {
    expect(holders(name, than, options)).toEqual(["alice", "bob"]);
  });
});
