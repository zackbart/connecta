import { isImmutable } from "./immutable-data.js";
import type { ToolDef } from "./types.js";

/** What deployment code may say about one tool. */
export type ClassificationOverride = "read" | "read-repeatable" | "write" | "hidden";

type SourceFacts = "read" | "silent" | "declared_write";

function sourceFactsOf(annotations: ToolDef["annotations"]): SourceFacts {
  const readOnly = annotations?.readOnlyHint;
  const destructive = annotations?.destructiveHint;
  if (readOnly === true && destructive !== true) return "read";
  return readOnly === undefined && destructive !== true ? "silent" : "declared_write";
}

const sourceFacts = new WeakMap<ToolDef, SourceFacts>();

const factsFor = (tool: ToolDef): SourceFacts => sourceFacts.get(tool) ?? sourceFactsOf(tool.annotations);

export function sourceClassification(tool: ToolDef): "read" | "write" {
  return factsFor(tool) === "read" ? "read" : "write";
}

/** The source said this tool writes, as opposed to saying nothing. */
export function sourceDeclaresWrite(tool: ToolDef): boolean {
  return factsFor(tool) === "declared_write";
}

/**
 * Deployment override, then fail-closed annotations. `"read"` speaks only where
 * the source is silent: a declared write stays a write, because a read annotation
 * lets a host resend the call. `"read-repeatable"` is the deployment accepting
 * that resend for a tool it has checked, so it serves as a read regardless. Either
 * way a source write stays write-like, so Connecta itself never replays it.
 */
export function classifyTool(
  definition: ToolDef,
  override?: Exclude<ClassificationOverride, "hidden">,
): "read" | "write" {
  if (override === "read-repeatable") return "read";
  if (override === "write" || (override === "read" && !sourceDeclaresWrite(definition))) return override;
  return sourceClassification(definition);
}

const repeatAccepted = new WeakSet<ToolDef>();

export type ToolSchemas = Pick<ToolDef, "inputSchema" | "outputSchema">;

/** What ranking reads of a tool whose schemas were left in storage. */
export interface SearchToolFacts {
  input: readonly string[];
  /** A digest of the schemas, and the schemas while storage still holds the ones it names. */
  schemas: string;
  readSchemas: () => Promise<ToolSchemas | undefined>;
}
const searchTools = new WeakMap<ToolDef, SearchToolFacts>();
export const searchToolFacts = (tool: ToolDef): SearchToolFacts | undefined => searchTools.get(tool);
export function markSearchTool(tool: ToolDef, facts: SearchToolFacts): ToolDef {
  searchTools.set(tool, facts);
  return tool;
}

export function carryToolClassification(
  source: ToolDef,
  served: ToolDef,
  acceptRepeat = repeatAccepted.has(source),
): ToolDef {
  sourceFacts.set(served, factsFor(source));
  if (acceptRepeat) repeatAccepted.add(served);
  const search = searchTools.get(source);
  if (search) searchTools.set(served, search);
  return served;
}

export function acceptsRepeat(tool: ToolDef): boolean {
  return repeatAccepted.has(tool);
}

/** Replay and outcome policy only; admission and presentation use the served class. */
export function isWriteLike(tool: ToolDef): boolean {
  return tool.classification !== "read" || sourceClassification(tool) === "write";
}

/** The surface that runs a read-only program: it never dispatches a write-like call. */
export const READ_PROGRAM_SOURCE = "execute_read_code" as const;

/**
 * What a read program refuses: anything write-like, unless the deployment accepted
 * repeats. A plain `"read"` over a source write stays out, because only
 * `"read-repeatable"` says a host's resend of the program is acceptable.
 */
export function readProgramRefuses(tool: ToolDef): boolean {
  return isWriteLike(tool) && !acceptsRepeat(tool);
}

export function cloneTool(tool: ToolDef): ToolDef {
  return carryToolClassification(tool, structuredClone(tool));
}

export function snapshotTool(tool: ToolDef): ToolDef {
  return Object.values(tool).every(isImmutable) ? carryToolClassification(tool, { ...tool }) : cloneTool(tool);
}

/**
 * The only permission decision for a connector call. Approval is client-owned.
 * A read-only endpoint refuses every write on every surface; a writable one
 * sends writes through call_destructive_tool and writing programs, never call_tool
 * or a read program.
 */
export function writeRefusal(
  classification: ToolDef["classification"],
  surface: string,
  readOnly = false,
): "read_only_endpoint" | "destructive_tool_requires_approval" | undefined {
  if (classification === "read") return undefined;
  if (readOnly) return "read_only_endpoint";
  return surface === "call_destructive_tool" || surface === "execute_code"
    ? undefined
    : "destructive_tool_requires_approval";
}
