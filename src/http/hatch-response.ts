import type { Operation, OperationIndex } from "../providers/_shared/rest/operation-index.js";
import type { ResultSafety } from "./safety.js";

/**
 * At most 100 paths and 4 KiB of path JSON, `withheld` included, an eighth of
 * the 32 KiB details budget. That holds every path of nine in ten operations
 * in each maintained index; larger responses keep their shallowest paths,
 * roots first. A path over 200 characters, longer than one `fields` entry may
 * be, is never listed.
 */
export const RESPONSE_BUDGET = { paths: 100, chars: 4096, pathChars: 200 } as const;

export interface ResponseContract {
  readonly anchor: "data" | "data[]";
  readonly fields: readonly string[];
  readonly withheld?: readonly string[];
  readonly omitted?: number;
}

function names(path: string): string[] {
  return path.split(".").map((part) => part.replace(/\[\]$/, ""));
}

/**
 * The capped response contract for one operation, or undefined when it
 * declares no response properties (`fields` is then refused). Deterministic:
 * paths keep the index's order within each depth.
 */
export function responseContract(
  index: OperationIndex,
  op: Operation,
  safety: ResultSafety,
): ResponseContract | undefined {
  const declared = index.fields(op).filter((field) => field.in === "response");
  if (declared.length === 0) return undefined;
  const anchor = declared.some((field) => field.path.startsWith("[]")) ? "data[]" : "data";
  const paths = [
    ...new Set(declared.map((field) => field.path.replace(/^\[\]\.?/, "")).filter((path) => /^[^.[]/.test(path))),
  ];
  const spelled = new Map<string, string>();
  for (const path of [...paths.map((path) => names(path)[0]!), ...paths]) {
    const key = names(path).join(".");
    if (!spelled.has(key)) spelled.set(key, path);
  }
  let withholds: (path: readonly string[]) => boolean;
  try {
    withholds = safety.withholds({ method: op.method, template: op.path });
  } catch {
    withholds = () => false;
  }
  const known = new Set(
    [...spelled]
      .filter(([, path]) => withholds([...(anchor === "data[]" ? ["[]"] : []), ...path.split(".")]))
      .map(([key]) => key),
  );
  const depth = (path: string) => path.split(".").length;
  const ordered = [...spelled.values()]
    .map((path, at) => ({ path, at }))
    .sort((a, b) => depth(a.path) - depth(b.path) || a.at - b.at);
  const fields: string[] = [];
  const withheld: string[] = [];
  let chars = 0;
  let kept = 0;
  for (const { path } of ordered) {
    if (path.length > RESPONSE_BUDGET.pathChars) continue;
    const hinted = known.has(names(path).join("."));
    const cost = (JSON.stringify(path).length + 1) * (hinted ? 2 : 1);
    if (kept >= RESPONSE_BUDGET.paths || chars + cost > RESPONSE_BUDGET.chars) break;
    fields.push(path);
    if (hinted) withheld.push(path);
    chars += cost;
    kept += 1;
  }
  return {
    anchor,
    fields,
    ...(withheld.length ? { withheld } : {}),
    ...(kept < ordered.length ? { omitted: ordered.length - kept } : {}),
  };
}
