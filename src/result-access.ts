import { authFlow, authMethod } from "./auth/native.js";
import type { ProgramResultDependency, RegistryView, ResultIdentity } from "./registry.js";
import { isValidMaxResultBytes } from "./registry.js";
import { registryProgram } from "./runtime/registry.js";
import type { ToolDef } from "./types.js";
import { upwardStep } from "./upward.js";

const ENVELOPE_HEADER = /^connecta-result-v4:([A-Za-z0-9+/=]+):(\d+):(\d+):(\d+):/;
const REFUSED_HEADER = /^connecta-result-refused-v4:([A-Za-z0-9+/=]+):$/;
const BASE64_GROUP_BYTES = 3;

export type ResultReadStage = "result storage" | "access validation";

export interface ResultBinding {
  identity: ResultIdentity;
  baseUrl: string;
  connector?: string;
  tool?: string;
  classification: "read" | "write";
  program?: ProgramResultDependency[];
  expiresAtMs?: number;
}

export type StoredResultHeader =
  | { readonly refused: true; readonly binding: ResultBinding }
  | {
      readonly refused: false;
      readonly binding: ResultBinding;
      readonly total: number;
      readonly chunkBytes: number;
      readonly cap: number;
      readonly bodyAt: number;
    };

function validDependency(dependency: ProgramResultDependency | undefined): boolean {
  return (
    !!dependency &&
    typeof dependency.connector === "string" &&
    (dependency.tool === undefined || typeof dependency.tool === "string") &&
    (dependency.access === undefined ||
      ((dependency.access === "catalog" || dependency.access === "skill-source") &&
        dependency.classification === "read" &&
        (dependency.access !== "skill-source" || dependency.tool === undefined))) &&
    ["read", "write"].includes(dependency.classification)
  );
}

function belongsTo(binding: ResultBinding, identity: ResultIdentity, baseUrl: string): boolean {
  return (
    !!binding &&
    binding.baseUrl === baseUrl &&
    !!binding.identity &&
    binding.identity.subject === identity.subject &&
    binding.identity.principal === identity.principal &&
    binding.identity.endpoint === identity.endpoint &&
    binding.identity.pool === identity.pool &&
    binding.identity.origin === identity.origin &&
    (binding.program === undefined
      ? typeof binding.connector === "string" && typeof binding.tool === "string"
      : Array.isArray(binding.program) && binding.program.every(validDependency)) &&
    ["read", "write"].includes(binding.classification)
  );
}

export function readResultHeader(
  stored: string,
  identity: ResultIdentity,
  baseUrl: string,
): StoredResultHeader | undefined {
  const refused = REFUSED_HEADER.exec(stored);
  const header = refused ?? ENVELOPE_HEADER.exec(stored);
  if (!header) return undefined;
  let binding: ResultBinding;
  try {
    binding = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(header[1]!), (char) => char.charCodeAt(0))),
    ) as ResultBinding;
  } catch {
    return undefined;
  }
  if (!belongsTo(binding, identity, baseUrl)) return undefined;
  if (refused) return { refused: true, binding };
  const [total, chunkBytes, cap] = [Number(header[2]), Number(header[3]), Number(header[4])];
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < BASE64_GROUP_BYTES ||
    chunkBytes % BASE64_GROUP_BYTES !== 0 ||
    !isValidMaxResultBytes(cap)
  )
    return undefined;
  return { refused: false, binding, total, chunkBytes, cap, bodyAt: header[0].length };
}

export function resultDependencies(binding: ResultBinding): readonly ProgramResultDependency[] {
  return binding.program ?? [binding as ProgramResultDependency];
}

export interface ResultAccessCheck {
  readonly registry: RegistryView;
  readonly binding: ResultBinding;
  readonly baseUrl: string;
  readonly requestScope: object;
  readonly readOnly: boolean;
  readonly signal?: AbortSignal | undefined;
}

export const resultAccessAllowed = authMethod(
  ({ registry, binding, baseUrl, requestScope, readOnly, signal }: ResultAccessCheck) =>
    authFlow<boolean>(function* () {
      signal?.throwIfAborted();
      try {
        const dependencies = resultDependencies(binding);
        if (
          !(yield* upwardStep(
            registryProgram(registry, "recheckResultAccess", dependencies, binding.classification, signal),
          ))
        )
          return false;
        signal?.throwIfAborted();
        if (binding.classification === "write" && readOnly) return false;
        const catalogs = new Map<string, ToolDef[]>();
        for (const dependency of dependencies) {
          signal?.throwIfAborted();
          if (dependency.tool === undefined) {
            if (
              dependency.access === "skill-source"
                ? !registry.listSkillSources().some((source) => source.id === dependency.connector)
                : dependency.access === "catalog"
                  ? !registry.getConnector(dependency.connector)
                  : !registry.getResourceConnector(dependency.connector)
            )
              return false;
            continue;
          }
          const connector = registry.getConnector(dependency.connector);
          if (!connector) return false;
          let tools = catalogs.get(dependency.connector);
          if (!tools) {
            tools = yield* upwardStep(
              registryProgram(
                registry,
                "getTools",
                dependency.connector,
                baseUrl,
                requestScope,
                signal ? { signal } : {},
              ),
            );
            catalogs.set(dependency.connector, tools);
          }
          signal?.throwIfAborted();
          const tool = tools.find((tool) => tool.name === dependency.tool);
          if (
            !tool ||
            !(
              dependency.access === "catalog" ||
              (dependency.classification === "read" && tool.classification === "read") ||
              (!readOnly && !registry.refusesWrite(connector, tool.name))
            )
          )
            return false;
        }
        return true;
      } catch {
        signal?.throwIfAborted();
        return false;
      }
    }),
);
