import { asRecord } from "../_shared/json.js";
import { Effect, Option, Schema } from "effect";
import { api } from "../../connectors/api.js";
import { deriveContext } from "../../derived-context.js";
import { ConnectorCallError } from "../../errors.js";
import { Refusal } from "../../http/errors.js";
import type { ArgumentProblems } from "../../http/argument-problems.js";
import { fieldsContract, selectFields } from "../../http/fields.js";
import { hatch, type HatchBinding } from "../../http/hatch.js";
import { githubPage } from "../../http/hatch-paging.js";
import { Integer, isMinChars } from "../../http/json-schema.js";
import { boundCursor, StandardPage } from "../../http/paging.js";
import { Dispatches } from "../../http/services.js";
import { read, write } from "../../http/tools.js";
import type { SendOptions } from "../../http/vendor.js";
import { Operation } from "../../runtime/call.js";
import { encodeForAgent, redactSentSecrets } from "../../sent-secrets.js";
import { tracksEveryRequest } from "../../provider-call.js";
import type { ConnectorContext } from "../../types.js";
import { checked } from "../_shared/rest/kit.js";
import { withholdEmbeddedUrlsIn } from "../_shared/rest/value-safety.js";
import { githubConnection, rejectedToken } from "./api.js";
import { AppAuth, permissionWords, type Permissions } from "./lib/auth.js";
import { contentsPath, githubIndex, GITHUB_HATCH } from "./lib/discovery.js";
import { READ_PERMISSIONS, RELEASE_PERMISSIONS, hatchRefusal } from "./lib/operations.js";
import { ScopePolicy, target, workflowPath, isPullHead, type GitHubScope, type Target } from "./lib/scope.js";

const text = (description: string) => Schema.String.check(isMinChars(1)).annotate({ description });
const repoPath = (t: Target) => `/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}`;
const ownerRepo = { owner: text("Configured repository owner."), repo: text("Repository name under that owner.") };
const optional = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Schema.optionalKey(v)])));
const ScopeRow = optional({
  org: Schema.String,
  repo: Schema.String,
  owner: Schema.String,
  id: Integer,
  full_name: Schema.String,
  access: Schema.Literals(["read", "read-write"]),
  workflows: Schema.Literal("write"),
});
const SearchRow = optional({
  scope: Schema.String,
  repository: Schema.String,
  item: Schema.Record(Schema.String, Schema.Unknown),
});
const common = {
  limit: Schema.optionalKey(
    Integer.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description:
        "Maximum returned items, default 30; at most 100. Keep the same limit with cursor; omission uses 30.",
      default: 30,
    }),
  ),
  cursor: Schema.optionalKey(text("Opaque page.nextCursor from this same search or scope listing.")),
};
const PullRow = optional({
  number: Integer,
  id: Integer,
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  draft: Schema.Boolean,
  author: Schema.String,
  head: Schema.String,
  base: Schema.String,
  labels: Schema.Array(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  merged_at: Schema.NullOr(Schema.String),
  html_url: Schema.String,
});
const SCOPE_FIELDS = fieldsContract("item", ScopeRow, "It only narrows already-safe data.");
const PULL_FIELDS = fieldsContract("item", PullRow, "It only narrows already-safe data.");
const SEARCH_FIELDS = fieldsContract(
  "item",
  SearchRow,
  "Vendor fields are under item, e.g. item.title; it only narrows already-safe data.",
  "an item (vendor fields are under item)",
);
const contextOf = Effect.gen(function* () {
  const op = yield* Effect.serviceOption(Operation);
  if (Option.isNone(op) || !op.value) return yield* Effect.die(new Error("Missing GitHub call context."));
  return op.value;
});
function selectors(input: unknown, policy: ScopePolicy): GitHubScope[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 100)
    throw new ConnectorCallError("invalid_args", "Select between 1 and 100 configured scopes.");
  return input.map((item) => {
    const value = asRecord(item);
    if ((value.org === undefined) === (value.repo === undefined))
      throw new ConnectorCallError("invalid_args", "Each selector names either org or repo.");
    if (value.org !== undefined) {
      const owner = policy.owner(value.org);
      const grant = policy.scopes.find((scope) => scope.org === owner);
      if (!grant) throw new ConnectorCallError("invalid_args", "This org is not configured for org-wide access.");
      return grant;
    }
    const parts = typeof value.repo === "string" ? value.repo.split("/") : [];
    const t = target(parts[0], parts.length === 2 ? parts[1] : undefined);
    const grant = policy.scope(t);
    return { repo: `${t.owner}/${t.repo}`, access: grant.access };
  });
}

const SEARCH_TERMS = /^[a-z0-9_. -]{1,128}$/i;
const BOOLEAN_TERMS = /\b(?:OR|NOT|AND)\b/i;

/**
 * Record every selector problem by shape alone: a refusal never repeats a
 * submitted org or repository, and list_scopes names the configured grants.
 */
function selectorIssues(problems: ArgumentProblems, input: readonly unknown[] | undefined, policy: ScopePolicy) {
  input?.forEach((item, index) => {
    const value = asRecord(item),
      at = `/scopes/${index}` as const;
    if ((value.org === undefined) === (value.repo === undefined))
      return problems.add(
        at,
        'exactly one key: {"org": "<org>"} for an org-wide grant or {"repo": "<owner>/<repo>"}',
        value.org === undefined ? "neither org nor repo" : "both org and repo",
      );
    let admitted = false;
    try {
      if (value.org !== undefined) admitted = policy.scopes.some((scope) => scope.org === policy.owner(value.org));
      else {
        const parts = typeof value.repo === "string" ? value.repo.split("/") : [];
        admitted = !!policy.scope(target(parts[0], parts.length === 2 ? parts[1] : undefined));
      }
    } catch (error) {
      if (!(error instanceof ConnectorCallError)) throw error;
    }
    if (!admitted)
      problems.add(
        `${at}/${value.org !== undefined ? "org" : "repo"}`,
        value.org !== undefined
          ? "an organization configured for org-wide access; list_scopes names them"
          : '"<owner>/<repo>" of a configured repository or one in a configured org; list_scopes names them',
      );
  });
}

const isString = (value: unknown): value is string => typeof value === "string";

function pullRow(value: unknown): typeof PullRow.Type {
  const pr = asRecord(value);
  const labels = Array.isArray(pr.labels) ? pr.labels.map((label) => asRecord(label).name).filter(isString) : undefined;
  return Object.fromEntries(
    Object.entries({
      number: pr.number,
      id: pr.id,
      title: pr.title,
      state: pr.state,
      draft: pr.draft,
      author: asRecord(pr.user).login,
      head: asRecord(pr.head).ref,
      base: asRecord(pr.base).ref,
      labels,
      created_at: pr.created_at,
      updated_at: pr.updated_at,
      closed_at: pr.closed_at,
      merged_at: pr.merged_at,
      html_url: pr.html_url,
    }).filter(([, entry]) => entry !== undefined),
  );
}

function searchPartitions(
  scopes: readonly GitHubScope[],
): { id: string; owner: string; repos?: string[]; qualifier: string }[] {
  const orgs = new Set(scopes.flatMap((scope) => (scope.org ? [scope.org] : [])));
  const repos = new Map<string, Set<string>>();
  for (const scope of scopes) {
    if (!scope.repo) continue;
    const [owner, repo] = scope.repo.split("/") as [string, string];
    if (orgs.has(owner)) continue;
    if (!repos.has(owner)) repos.set(owner, new Set());
    repos.get(owner)!.add(repo);
  }
  const partitions = [...orgs].sort().map((owner) => ({ id: `org:${owner}`, owner, qualifier: `org:${owner}` }));
  const result: { id: string; owner: string; repos?: string[]; qualifier: string }[] = [...partitions];
  for (const [owner, names] of [...repos].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...names].sort();
    for (let offset = 0; offset < sorted.length; offset += 5) {
      const chunk = sorted.slice(offset, offset + 5);
      result.push({
        id: chunk.map((repo) => `${owner}/${repo}`).join(","),
        owner,
        repos: chunk,
        qualifier: chunk.map((repo) => `repo:${owner}/${repo}`).join(" "),
      });
    }
  }
  if (result.length > 20)
    throw new ConnectorCallError("invalid_args", "Search fan-out exceeds 20 partitions. Select fewer scopes.");
  return result;
}

function resultTarget(item: Record<string, any>, kind: string): Target {
  if (kind === "repositories" || kind === "code") {
    const name = kind === "code" ? asRecord(item.repository).full_name : item.full_name;
    const parts = typeof name === "string" ? name.split("/") : [];
    return target(parts[0], parts.length === 2 ? parts[1] : undefined);
  }
  let url: URL;
  try {
    url = new URL(item.repository_url);
  } catch {
    throw new ConnectorCallError("connector_call_failed", "GitHub search omitted the repository binding.");
  }
  const match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (url.origin !== "https://api.github.com" || !match || url.search || url.hash)
    throw new ConnectorCallError("connector_call_failed", "GitHub search returned an invalid repository binding.");
  return target(match[1], match[2]);
}

function authCall<A>(ctx: ConnectorContext, run: (view: ConnectorContext) => Promise<A>): Effect.Effect<A, Refusal> {
  return Effect.tryPromise({
    try: (interrupted) =>
      run(deriveContext(ctx, { signal: ctx.signal ? AbortSignal.any([ctx.signal, interrupted]) : interrupted })),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      error instanceof ConnectorCallError ? Effect.fail(new Refusal({ error })) : Effect.die(error),
    ),
  );
}

/** Redact before decoding/cutting; keep only bounded inline UTF-8 content and patches. */
function boundedData(data: unknown, ctx: ConnectorContext): { data: unknown; truncated?: string[] } {
  const cutPaths = new Set<string>();
  const cut = (value: string, path: string) => {
    let end = 32768;
    if (value.length <= end) return value;
    if (/[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
    cutPaths.add(path);
    return value.slice(0, end);
  };
  const visit = (value: unknown, path: string): unknown => {
    if (Array.isArray(value)) return value.map((v) => visit(v, `${path}[]`));
    if (value === null || typeof value !== "object") return value;
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(source)) {
      const at = `${path}.${key}`;
      if (key === "patch" && typeof entry === "string")
        out[key] = cut(withholdEmbeddedUrlsIn(redactSentSecrets(ctx, entry)) as string, at);
      else if (key === "content" && source.encoding === "base64" && typeof entry === "string") {
        if (entry.includes("[redacted]")) {
          out[key] = "[redacted]";
          continue;
        }
        const normalized = entry.replace(/\s/g, "");
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(normalized))
          throw new ConnectorCallError("connector_call_failed", "GitHub returned invalid base64 file content.");
        let decoded: string;
        try {
          decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0)),
          );
        } catch {
          throw new ConnectorCallError(
            "invalid_args",
            "This GitHub connection returns inline UTF-8 file content only; binary and raw downloads are unavailable.",
          );
        }
        const safe = withholdEmbeddedUrlsIn(redactSentSecrets(ctx, decoded)) as string;
        out[key] = encodeForAgent(ctx, cut(safe, at));
      } else out[key] = visit(entry, at);
    }
    return out;
  };
  const safe = visit(data, "data");
  return { data: safe, ...(cutPaths.size ? { truncated: [...cutPaths] } : {}) };
}

export function restConnector(id: string, auth: AppAuth, policy: ScopePolicy) {
  const connection = githubConnection(),
    adapter = githubPage("https://api.github.com");
  const send = (
    request: Omit<Parameters<AppAuth["json"]>[0], "query"> & { query?: Readonly<Record<string, unknown>> },
    bearer: string,
    options: SendOptions = {},
  ) =>
    Effect.gen(function* () {
      const dispatches = yield* Dispatches,
        start = dispatches.length;
      return yield* connection
        .sendPath(
          {
            method: request.method,
            path: request.path,
            template: request.path,
            ...(request.query
              ? {
                  query: Object.entries(request.query).flatMap(([k, v]) =>
                    v === undefined ? [] : (Array.isArray(v) ? v : [v]).map((entry) => [k, String(entry)] as const),
                  ),
                }
              : {}),
            ...(request.body !== undefined ? { json: JSON.stringify(request.body) } : {}),
            headers: { Authorization: `Bearer ${bearer}` },
          },
          options,
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (
                dispatches
                  .slice(start)
                  .some((d) => d.status !== undefined && rejectedToken(d.status, d.headers ?? new Headers()))
              )
                void auth.rejectToken(bearer);
            }),
          ),
        );
    });
  /** What this request's failure wording may state: a bound repository and the reviewed permissions. */
  const refusing = (repository: string, permissions: Permissions) => ({
    context: { repository, permissions: permissionWords(permissions) },
  });
  const cursorArgs = (args: Record<string, unknown>) => {
    const { fields: _fields, cursor: _cursor, ...rest } = args;
    return { ...rest, grants: policy.scopes };
  };
  const decode = (name: string, args: Record<string, unknown>) =>
    args.cursor === undefined
      ? Effect.succeed(undefined)
      : boundCursor.decode(name, cursorArgs(args), String(args.cursor));
  const finish = (
    name: string,
    args: Record<string, unknown>,
    items: unknown[],
    next: Record<string, unknown> | undefined,
    extra: Record<string, unknown> = {},
  ) =>
    Effect.gen(function* () {
      const page =
        next === undefined
          ? { hasMore: false }
          : {
              hasMore: true,
              nextCursor: yield* boundCursor.encode(
                name,
                cursorArgs(args),
                JSON.stringify({ ...next, limit: args.limit }),
              ),
            };
      return {
        items: selectFields(items, args.fields as string[] | undefined) as Record<string, unknown>[],
        page,
        ...extra,
      };
    });
  const parse = (cursor: string | undefined, limit: number) => {
    if (cursor === undefined) return {};
    const position = JSON.parse(cursor) as Record<string, any>;
    if (!Number.isSafeInteger(position.limit) || position.limit < 1 || position.limit > 100)
      throw new ConnectorCallError("invalid_args", "This listing cursor is out of date; start a new listing.");
    if (position.limit !== limit)
      throw new ConnectorCallError(
        "invalid_args",
        `This cursor was issued with limit ${position.limit}; repeat limit ${position.limit} or start a new listing.`,
      );
    return position;
  };
  const scopesTool = read(connection, {
    name: "list_scopes",
    description:
      "List configured GitHub grants locally, or verified reachable repositories for one configured owner. Without owner this reads configuration without network access.",
    input: Schema.Struct({
      owner: Schema.optionalKey(text("Configured owner; omit for local grants.")),
      ...common,
      fields: Schema.optionalKey(SCOPE_FIELDS.input),
    }),
    output: Schema.Struct({ items: Schema.Array(ScopeRow), page: StandardPage }),
    check: (args, problems) => {
      SCOPE_FIELDS.issues(problems, args.fields);
      if (args.owner === undefined) return;
      try {
        policy.owner(args.owner);
      } catch (error) {
        if (!(error instanceof ConnectorCallError)) throw error;
        // Without owner, the listing reads the configured grants locally.
        problems.add("/owner", "a configured owner; omit owner to list the configured grants");
      }
    },
    run: (args) =>
      Effect.gen(function* () {
        const limit = args.limit ?? 30,
          normalized = { ...args, limit };
        const raw = yield* decode("list_scopes", normalized);
        const position = yield* checked(() => parse(raw, limit));
        const page = position.page ?? 1;
        if (!Number.isSafeInteger(page) || page < 1 || page > 1000)
          return yield* checked(() => {
            throw new ConnectorCallError("invalid_args", "This repository cursor is outside its page bound.");
          });
        if (args.owner === undefined) {
          const items = policy.scopes.slice((page - 1) * limit, page * limit);
          return yield* finish(
            "list_scopes",
            normalized,
            items,
            page * limit < policy.scopes.length ? { page: page + 1 } : undefined,
          );
        }
        const owner = yield* checked(() => policy.owner(args.owner)),
          ctx = yield* contextOf;
        const token = yield* authCall(ctx, (view) => auth.token(owner, undefined, { metadata: "read" }, view));
        const answer = yield* send(
          { method: "GET", path: "/installation/repositories", query: { page, per_page: limit } },
          token,
          { responseHeaders: ["link"], ...refusing(owner, { metadata: "read" }) },
        );
        const body = asRecord(answer.data);
        if (!Array.isArray(body.repositories))
          return yield* checked(() => {
            throw new ConnectorCallError("connector_call_failed", "GitHub returned an invalid repository list.");
          });
        const items = [];
        for (const entry of body.repositories) {
          const repository = asRecord(entry),
            t = yield* checked(() => resultTarget(repository, "repositories"));
          if (t.owner !== owner)
            return yield* checked(() => {
              throw new ConnectorCallError(
                "connector_call_failed",
                "GitHub returned a repository from another installation owner.",
              );
            });
          yield* authCall(ctx, (view) => auth.checkResult(t, repository.id, token, view));
          const grant = yield* checked(() => policy.scope(t));
          items.push({
            id: repository.id,
            full_name: `${t.owner}/${t.repo}`,
            owner: t.owner,
            repo: t.repo,
            access: grant.access,
            ...(grant.workflows ? { workflows: grant.workflows } : {}),
          });
        }
        const next = yield* checked(() =>
          adapter.next(answer.data, {
            path: "/installation/repositories",
            query: { page, per_page: limit },
            headers: answer.headers ?? {},
          }),
        );
        if (next !== null && page === 1000)
          return yield* checked(() => {
            throw new ConnectorCallError(
              "connector_call_failed",
              "The GitHub repository list exceeded its page bound; narrow the configured scope.",
            );
          });
        return yield* finish(
          "list_scopes",
          normalized,
          items,
          next === null ? undefined : { page: adapter.decode(next as number | string) },
        );
      }),
  });
  const pullsTool = read(connection, {
    name: "list_pull_requests",
    description:
      "List a configured repository's open, closed or all pull requests, newest first: number, title, author, head and base branches, draft, labels and merge time.",
    input: Schema.Struct({
      ...ownerRepo,
      state: Schema.optionalKey(
        Schema.Literals(["open", "closed", "all"]).annotate({
          description: "Pull request state; default open. closed includes merged pull requests.",
          default: "open",
        }),
      ),
      limit: common.limit,
      cursor: Schema.optionalKey(text("Opaque page.nextCursor from this same pull request listing.")),
      fields: Schema.optionalKey(PULL_FIELDS.input),
    }),
    output: Schema.Struct({ items: Schema.Array(PullRow), page: StandardPage }),
    check: (args, problems) => {
      PULL_FIELDS.issues(problems, args.fields);
      try {
        policy.scope(target(args.owner, args.repo));
      } catch (error) {
        if (!(error instanceof ConnectorCallError)) throw error;
        problems.add("/repo", "a configured repository or one in a configured org; list_scopes names them");
      }
    },
    run: (args) =>
      Effect.gen(function* () {
        const t = yield* checked(() => target(args.owner, args.repo));
        yield* checked(() => policy.scope(t));
        const limit = args.limit ?? 30,
          state = args.state ?? "open",
          normalized = { ...args, owner: t.owner, repo: t.repo, state, limit };
        const raw = yield* decode("list_pull_requests", normalized);
        const position = yield* checked(() => parse(raw, limit));
        const page = position.page ?? 1;
        if (!Number.isSafeInteger(page) || page < 1 || page > 1000)
          return yield* checked(() => {
            throw new ConnectorCallError("invalid_args", "This pull request cursor is outside its page bound.");
          });
        const permissions: Permissions = { pull_requests: "read" },
          ctx = yield* contextOf;
        const token = yield* authCall(ctx, (view) => auth.repo(t, permissions, view));
        const path = `${repoPath(t)}/pulls`,
          query = { state, page, per_page: limit };
        const answer = yield* send({ method: "GET", path, query }, token, {
          responseHeaders: ["link"],
          ...refusing(`${t.owner}/${t.repo}`, permissions),
        });
        if (!Array.isArray(answer.data))
          return yield* checked(() => {
            throw new ConnectorCallError("connector_call_failed", "GitHub returned an invalid pull request list.");
          });
        const repositoryIds = new Set(answer.data.map((entry) => asRecord(asRecord(asRecord(entry).base).repo).id));
        for (const repositoryId of repositoryIds) {
          if (!Number.isSafeInteger(repositoryId))
            return yield* checked(() => {
              throw new ConnectorCallError(
                "connector_call_failed",
                "GitHub omitted a pull request's repository binding; results were withheld.",
              );
            });
          yield* authCall(ctx, (view) => auth.checkResult(t, repositoryId, token, view));
        }
        const next = yield* checked(() => adapter.next(answer.data, { path, query, headers: answer.headers ?? {} }));
        if (next !== null && page === 1000)
          return yield* checked(() => {
            throw new ConnectorCallError(
              "connector_call_failed",
              "The GitHub pull request list exceeded its page bound; narrow the state.",
            );
          });
        return yield* finish(
          "list_pull_requests",
          normalized,
          answer.data.map(pullRow),
          next === null ? undefined : { page: adapter.decode(next as number | string) },
        );
      }),
  });
  const searchTool = read(connection, {
    name: "search_scoped",
    description:
      "Search GitHub repositories, issues, pull requests or code within configured scopes. Results carry verified repository and partition bindings; continuation visits one bounded partition page at a time.",
    input: Schema.Struct({
      terms: text("Literal words only; qualifiers and Boolean operators are refused."),
      kind: Schema.Literals(["repositories", "issues", "pull-requests", "code"]).annotate({
        description: "Resource to search.",
      }),
      scopes: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            org: Schema.optionalKey(text("Configured organization grant.")),
            repo: Schema.optionalKey(
              text("Exact owner/repository covered by a configured repository grant or an organization grant."),
            ),
          }),
        )
          .check(Schema.isMinLength(1), Schema.isMaxLength(100))
          .annotate({
            description:
              "Optional search targets. Each selector takes exactly one of org or repo. Omit to search all configured scopes.",
          }),
      ),
      ...common,
      fields: Schema.optionalKey(SEARCH_FIELDS.input),
    }),
    output: Schema.Struct({ items: Schema.Array(SearchRow), page: StandardPage, incomplete_results: Schema.Boolean }),
    check: (args, problems) => {
      // Rows wrap the vendor's record under item, so a vendor field is item.<field>.
      SEARCH_FIELDS.issues(problems, args.fields);
      if (!SEARCH_TERMS.test(args.terms) || BOOLEAN_TERMS.test(args.terms))
        problems.add(
          "/terms",
          "literal words of letters, digits, spaces, _ . or -, at most 128 characters, without qualifiers such as is:open or label:x and without OR, AND or NOT; kind and scopes select the rest, and list_pull_requests lists a repository's pull requests by state",
        );
      selectorIssues(problems, args.scopes, policy);
    },
    run: (args) =>
      Effect.gen(function* () {
        const selected = yield* checked(() =>
          args.scopes === undefined ? policy.scopes : selectors(args.scopes, policy),
        );
        const partitions = yield* checked(() => searchPartitions(selected)),
          limit = args.limit ?? 30,
          normalized = { ...args, limit };
        const raw = yield* decode("search_scoped", normalized),
          at = yield* checked(() => parse(raw, limit));
        const partitionIndex = at.partition ?? 0,
          page = at.page ?? 1;
        if (
          !Number.isSafeInteger(partitionIndex) ||
          partitionIndex < 0 ||
          partitionIndex >= partitions.length ||
          !Number.isSafeInteger(page) ||
          page < 1 ||
          page > 10
        )
          return yield* checked(() => {
            throw new ConnectorCallError("invalid_args", "This search cursor is outside the selected partitions.");
          });
        const partition = partitions[partitionIndex]!,
          kind = args.kind === "pull-requests" ? "issues" : args.kind;
        const type = args.kind === "issues" ? " is:issue" : args.kind === "pull-requests" ? " is:pr" : "";
        const query = `${partition.qualifier} ${args.terms.trim()}${type}`;
        if (query.length > 256)
          return yield* checked(() => {
            throw new ConnectorCallError(
              "invalid_args",
              "The scoped search query exceeds GitHub's 256-character bound. Select fewer repositories.",
            );
          });
        const permissions: Permissions =
          args.kind === "repositories"
            ? { metadata: "read" }
            : args.kind === "code"
              ? { contents: "read" }
              : args.kind === "issues"
                ? { issues: "read" }
                : { pull_requests: "read" };
        const ctx = yield* contextOf,
          token = yield* authCall(ctx, (view) => auth.token(partition.owner, partition.repos, permissions, view));
        const answer = yield* send(
          { method: "GET", path: `/search/${kind}`, query: { q: query, page, per_page: limit } },
          token,
          { responseHeaders: ["link"], ...refusing(partition.owner, permissions) },
        );
        const body = asRecord(answer.data);
        if (!Array.isArray(body.items))
          return yield* checked(() => {
            throw new ConnectorCallError("connector_call_failed", "GitHub returned an invalid search result.");
          });
        const items = [],
          seen = new Set<string>();
        for (const value of body.items) {
          const item = asRecord(value),
            t = yield* checked(() => resultTarget(item, args.kind));
          yield* checked(() => policy.owner(t.owner));
          if (t.owner !== partition.owner)
            return yield* checked(() => {
              throw new ConnectorCallError(
                "connector_call_failed",
                "GitHub search escaped its selected partition; results were withheld.",
              );
            });
          yield* authCall(ctx, (view) =>
            auth.checkResult(
              t,
              args.kind === "repositories" ? item.id : args.kind === "code" ? asRecord(item.repository).id : undefined,
              token,
              view,
            ),
          );
          const key = `${args.kind}:${t.owner}/${t.repo}:${args.kind === "code" ? item.path : item.id}`;
          if (!seen.has(key)) {
            seen.add(key);
            items.push({ scope: partition.id, repository: `${t.owner}/${t.repo}`, item: value });
          }
        }
        const next = yield* checked(() =>
          adapter.next(body, {
            path: `/search/${kind}`,
            query: { q: query, page, per_page: limit },
            headers: answer.headers ?? {},
          }),
        );
        const capped = next !== null && page === 10;
        const position =
          next !== null && !capped
            ? { partition: partitionIndex, page: adapter.decode(next as number | string) }
            : partitionIndex + 1 < partitions.length
              ? { partition: partitionIndex + 1, page: 1 }
              : undefined;
        const incomplete = at.incomplete === true || body.incomplete_results === true || capped;
        return {
          ...(yield* finish(
            "search_scoped",
            normalized,
            items,
            position === undefined ? undefined : { ...position, incomplete },
          )),
          incomplete_results: incomplete,
        };
      }),
  });
  const mergeTool = write(connection, {
    name: "merge_pull_request",
    description:
      "Attempt to merge a GitHub pull request with the expected head SHA, a same-repository head and base, and explicit workflow-write access. GitHub atomically checks the head SHA only. Confirm merged:true before reporting success. Inspect the current PR before a new attempt.",
    destructive: true,
    writeSteps: { pull: "once", write: "once" },
    input: Schema.Struct({
      ...ownerRepo,
      pull_number: Integer.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Pull request number." }),
      sha: text("Expected head commit SHA; reread after a conflict."),
      merge_method: Schema.optionalKey(
        Schema.Literals(["merge", "squash", "rebase"]).annotate({ description: "Merge strategy, default merge." }),
      ),
    }),
    output: Schema.Record(Schema.String, Schema.Unknown),
    run: (args) =>
      Effect.gen(function* () {
        const t = yield* checked(() => target(args.owner, args.repo));
        yield* checked(() => policy.scope(t, true, true));
        const ctx = yield* contextOf,
          reader = yield* authCall(ctx, (view) => auth.repo(t, { pull_requests: "read" }, view));
        const pr = asRecord(
          (yield* send({ method: "GET", path: `${repoPath(t)}/pulls/${args.pull_number}` }, reader, {
            step: "pull",
            effect: "read",
            ...refusing(`${t.owner}/${t.repo}`, { pull_requests: "read" }),
          })).data,
        );
        const head = asRecord(pr.head),
          base = asRecord(pr.base);
        if (
          head.sha !== args.sha ||
          asRecord(head.repo).full_name?.toLowerCase() !== `${t.owner}/${t.repo}` ||
          asRecord(base.repo).full_name?.toLowerCase() !== `${t.owner}/${t.repo}`
        )
          return yield* checked(() => {
            throw new ConnectorCallError(
              "conflict",
              "Merge requires the expected head SHA and a same-repository head and base. Reread the pull request.",
            );
          });
        const mergeAccess: Permissions = { contents: "write", pull_requests: "write", workflows: "write" };
        const token = yield* authCall(ctx, (view) => auth.repo(t, mergeAccess, view));
        return asRecord(
          (yield* send(
            {
              method: "PUT",
              path: `${repoPath(t)}/pulls/${args.pull_number}/merge`,
              body: { sha: args.sha, merge_method: args.merge_method ?? "merge" },
            },
            token,
            refusing(`${t.owner}/${t.repo}`, mergeAccess),
          )).data,
        );
      }),
  });
  const binding: HatchBinding = {
    review:
      "Repository-ID-bound App tokens and per-operation documented permissions; all unreviewed operations, raw search and merge refuse before authentication.",
    truncated: true,
    path: contentsPath,
    refusal: (op) => hatchRefusal(`${op.method} ${op.path}`),
    refuse: (call) => {
      const key = `${call.method} ${call.op.path}`,
        refusal = hatchRefusal(key);
      if (refusal) return refusal;
      const { params } = githubIndex.resolve(call.method, call.path),
        t = target(params.owner, params.repo);
      policy.scope(t, Boolean(RELEASE_PERMISSIONS[key]));
      if (params.path !== undefined && params.path !== "") workflowPath(decodeURIComponent(params.path));
      const pullList = key === "GET /repos/{owner}/{repo}/pulls";
      if (pullList && call.query.head !== undefined && !isPullHead(call.query.head))
        return "GitHub needs head in owner:branch form; a bare branch is silently ignored. Pass a valid login and branch.";
      // A PR head label only filters this repository's PRs. Owner-prefixed
      // object refs can select fork-network objects and remain unavailable.
      const refs = [
        params.ref,
        params.basehead,
        params.tag,
        ...["ref", "sha", "base", "branch", "head_sha"].map((name) => call.query[name]),
        ...(pullList ? [] : [call.query.head]),
        ...["target_commitish", "tag_name"].map((name) => asRecord(call.body)[name]),
      ];
      for (const ref of refs) {
        if (typeof ref !== "string") continue;
        let decoded: string;
        try {
          decoded = decodeURIComponent(ref);
        } catch {
          return "Use a literal repository-local ref, without malformed percent-encoding.";
        }
        if (/[:%]/.test(decoded))
          return params.basehead !== undefined
            ? "Compare refs within this repository; cross-repository compare is unavailable."
            : "Use refs within this repository; owner-prefixed and encoded repository aliases are unavailable.";
      }
      const perPage = call.query.per_page;
      if (
        perPage !== undefined &&
        (!/^\d+$/.test(String(perPage)) ||
          !Number.isSafeInteger(Number(perPage)) ||
          Number(perPage) < 1 ||
          Number(perPage) > 100)
      )
        return "GitHub per_page must be a whole number from 1 to 100.";
      return undefined;
    },
    send: (call, options) =>
      Effect.gen(function* () {
        const key = `${call.method} ${call.op.path}`,
          { params } = githubIndex.resolve(call.method, call.path),
          t = target(params.owner, params.repo),
          ctx = yield* contextOf;
        const permissions = READ_PERMISSIONS[key] ?? RELEASE_PERMISSIONS[key];
        if (!permissions)
          return yield* checked(() => {
            throw new ConnectorCallError(
              "invalid_args",
              "This GitHub operation has no reviewed permission declaration.",
            );
          });
        const token = yield* authCall(ctx, (view) => auth.repo(t, permissions, view));
        const answer = yield* send(
          {
            method: call.method,
            path: call.path,
            query: call.query,
            ...(call.body === undefined ? {} : { body: call.body }),
          },
          token,
          { ...options, ...refusing(`${t.owner}/${t.repo}`, permissions) },
        );
        const bounded = yield* checked(() => boundedData(answer.data, ctx));
        return { ...answer, ...bounded };
      }),
  };
  return tracksEveryRequest(
    api(id, {
      tools: [
        ...hatch({
          ...GITHUB_HATCH,
          connection,
          binding,
          notes: {
            read: "Only the reviewed repository reads are available. Nested contents paths such as /repos/alice/widget/contents/src/index.ts and the root /repos/alice/widget/contents are accepted. In commits/{ref} and compare/{basehead}, encode branch-name slashes as %2F. Owner-prefixed object refs are refused; PR-list head filters require login:branch. Pass page.nextCursor as cursor; raw page numbers, diffs and log downloads are refused.",
            write: "Only release create/update/delete are available here. Use merge_pull_request for merges.",
          },
        }),
        scopesTool,
        pullsTool,
        searchTool,
        mergeTool,
      ],
    }),
  );
}
