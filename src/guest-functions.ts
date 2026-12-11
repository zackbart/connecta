/**
 * Every `connecta.<name>` function a guest program can reach, in one list.
 *
 * Guest-safe data only: no host implementation, no imports. The guest runtime
 * builds its namespace from it, execute.ts admits each host call by its budget
 * class and binds it by name to an implementation typed against this list, and
 * the execute_code description's compact declaration is joined from it.
 * `GuestApi` in guest-types.ts stays the published type; the package-surface
 * test compiles the joined declaration against it.
 */
export const GUEST_FUNCTIONS = [
  {
    name: "search",
    budget: "hostCall",
    declaration:
      'search(args?: { query?: string; connector?: string; limit?: number; offset?: number; includeSchemas?: Schemas; fullDescriptions?: boolean; safety?: "readOnly" | "approvalRequired" | "all"; includeSchemaKeys?: boolean }): Promise<{ tools: (Tool & { classification?: "read" | "write" | undefined })[]; catalogErrors: { connector: string; code: string; message: string; stale?: true }[]; absence?: { message: string }; readyCalls?: { address: string; args: { path: string } }[]; hasMore: boolean; nextOffset?: number }>;',
  },
  {
    name: "describe",
    budget: "hostCall",
    declaration:
      "describe(args?: { address?: string; addresses?: string[]; format?: Schemas; fullDescriptions?: boolean }): Promise<{ tools: (Tool & { error?: string })[] }>;",
  },
  {
    name: "call",
    budget: "hostCall",
    wrapped: true,
    declaration: "call(address: string, args?: unknown, options?: { timeoutMs?: number }): Promise<Result>;",
  },
  {
    name: "read",
    budget: "hostCall",
    declaration: "read(uri: string): Promise<{ contents: { uri: string; text?: string; blob?: string }[] }>;",
  },
  {
    name: "result",
    budget: "hostCall",
    wrapped: true,
    deadline: "result storage",
    declaration:
      "result(id: string | Paged, options: { all: true }): Promise<Data>;\nresult(id: string | Paged, options?: { page?: number; offset?: number; maxBytes?: number }): Promise<{ text: string; hasMore: boolean; nextOffset?: number }>;",
  },
  {
    name: "skill",
    budget: "hostCall",
    deadline: "skill lookup",
    alias: { name: "skills", note: "models write connecta.skills, the top-level tool's name." },
    declaration: "skill(name: string, options?: { file?: string }): Promise<{ text: string }>;",
  },
  {
    name: "budget",
    budget: "none",
    declaration: "budget(): Promise<{ hostCallsLeft: number; writesLeft: number; msLeft?: number }>;",
  },
  {
    name: "emit",
    budget: "emission",
    declaration: "emit(block: Block | Native | (Data & { content: Native[] })): PromiseLike<void>;",
  },
  {
    name: "unawaited",
    budget: "once",
    label: "missing-await notice",
  },
] as const satisfies readonly GuestFunction[];

type GuestFunction =
  | (GuestFunctionBase & {
      budget: "hostCall";
      wrapped?: true;
      deadline?: string;
      alias?: { name: string; note: string };
      declaration: string;
    })
  | (GuestFunctionBase & {
      budget: "none";
      declaration: string;
    })
  | (GuestFunctionBase & {
      budget: "emission";
      declaration: string;
    })
  | (GuestFunctionBase & {
      budget: "once";
      label: string;
    });

interface GuestFunctionBase {
  name: string;
}

export type GuestFunctionSpec = (typeof GUEST_FUNCTIONS)[number];

/** Public guest functions that spend no host call, for the agent-facing text. */
export const UNCOUNTED_GUEST_FUNCTIONS = GUEST_FUNCTIONS.filter(
  (fn) => fn.budget === "none" || fn.budget === "emission",
)
  .map((fn) => fn.name)
  .join(" and ");

/**
 * The guest API as the execute_code description shows it: compact shapes of
 * GuestApi in src/guest-types.ts, checked against it by the package-surface
 * declaration test. Arguments match what GuestApi accepts in both directions,
 * results are supertypes of its results, and no field is invented. Type notation, not runnable JS.
 */
export const GUEST_API_DECLARATION = `declare const connecta: {
${GUEST_FUNCTIONS.flatMap((fn) => ("declaration" in fn ? [fn.declaration] : [])).join("\n")}
};
type Schemas = "json" | "compact" | "typescript";
type Tool = { address: string; name?: string; description?: string; inputSchema?: unknown; outputSchema?: unknown; signature?: string; guideRequired?: true; callable?: false };
type Paged = { format: "paged"; valueFormat: "json" | "text"; resultId?: string; totalBytes: number; truncated: true; hint: string };
type Data = { format: "json"; data: unknown } | { format: "text"; data: string };
type Result = (Data & { content?: Native[]; contentResult?: Paged }) | Paged;
type Block = { type: "text"; text: string } | { type: "image" | "audio"; data: string; mimeType: string };
type Native = Block | { type: "resource"; resource: { uri: string } & ({ text: string } | { blob: string }) } | { type: "resource_link"; uri: string; name: string };`;
