import { tagCallerIdentity } from "./connector-caller.js";
import type { AuthenticatedIdentity } from "./types.js";
import { isWorkspaceAddress } from "./workspace-address.js";

type SubjectMapping = (
  identity: Readonly<AuthenticatedIdentity>,
  options: { signal?: AbortSignal },
) => string | undefined | Promise<string | undefined>;

type WorkspaceSubjectKind = { kind: "mapping"; subject: SubjectMapping } | { kind: "fixed"; subject: string };

const tagged = new WeakMap<object, WorkspaceSubjectKind>();

/** Tag a Workspace connector with its subject kind, returning it unchanged. */
export function tagWorkspaceSubject<C extends object>(connector: C, subject: string | SubjectMapping): C {
  tagged.set(connector, typeof subject === "string" ? { kind: "fixed", subject } : { kind: "mapping", subject });
  if (typeof subject !== "string") tagCallerIdentity(connector);
  return connector;
}

/**
 * The subject kind of a tagged connector, or undefined for any other. Walks
 * the prototype chain, since provider construction may wrap a connector it
 * cannot restamp in an object that inherits from it.
 */
export function workspaceSubjectOf(connector: object): WorkspaceSubjectKind | undefined {
  for (let current: object | null = connector; current; current = Object.getPrototypeOf(current) as object | null) {
    const subject = tagged.get(current);
    if (subject) return subject;
  }
  return undefined;
}

/** The Workspace address a mapped connector acts as for this person; undefined for any other connector or without one. */
export async function mappedWorkspaceAddress(
  connector: object,
  identity: Readonly<AuthenticatedIdentity>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const workspace = workspaceSubjectOf(connector);
  if (workspace?.kind !== "mapping" || identity.agent !== undefined) return undefined;
  const address = (await workspace.subject(identity, { signal }))?.trim();
  return isWorkspaceAddress(address) ? address : undefined;
}
