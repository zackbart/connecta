import { compact, isRecord, nonBlankText, record } from "../_shared/json.js";
// Curated Vercel metadata and bounded logs through kit-owned call services.
import { Effect, Schema } from "effect";
import type { ApiTool } from "../../connectors/api-connector.js";
import { ConnectorCallError } from "../../errors.js";
import { Refusal } from "../../http/errors.js";
import { read, write, list } from "../../http/tools.js";
import { fieldsContract, selectFields } from "../../http/fields.js";
import { vercelPage } from "../../http/hatch-paging.js";
import { isMinChars } from "../../http/json-schema.js";
import type { Connection } from "../../http/vendor.js";
import type { JsonSchema } from "../../types.js";
import { schema, typedParams } from "../_shared/rest/kit.js";
import type { RestCall } from "../_shared/rest/kit.js";
import type { RestMethod } from "../_shared/rest/operation-index.js";
import { refuseWithheldUpload } from "../_shared/rest/value-safety.js";
import { rowStop, type LogLimits } from "./lib/logs.js";
import { checked } from "../_shared/rest/kit.js";
import {
  admit,
  defaultTeam,
  invalid,
  named,
  queryOf,
  queryPairs,
  reviewedCode,
  restCall,
  vercelIndex,
  refuse,
  checkServer,
  type JsonRecord,
} from "./api.js";
import type { VercelTokenOptions } from "./index.js";
import { pinOptions, readPinnedTeam, PIN_WRITE_STEPS } from "./lib/pin.js";
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_LOG_TEXT = 4_000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
function promise<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) =>
      error instanceof ConnectorCallError ? Effect.fail(new Refusal({ error })) : Effect.die(error),
    ),
  );
}
function clamp(value: unknown): { text?: string } {
  if (typeof value !== "string") return {};
  return value.length > MAX_LOG_TEXT ? { text: value.slice(0, MAX_LOG_TEXT) } : { text: value };
}

const TEAM_ID: JsonSchema = {
  type: ["string", "null"],
  minLength: 1,
  description:
    "Omit for the connection's configured scope. On unpinned connections, pass a team id or use null for personal scope instead of a team selector. On pinned connections, only the pinned team id is accepted.",
};

const PROJECT_ID: JsonSchema = { type: "string", minLength: 1, description: "Project id or name." };

const ENV_VAR_ID: JsonSchema = {
  type: "string",
  minLength: 1,
  description: "Environment-variable id from list_project_env_vars.",
};

const TARGETS: JsonSchema = {
  type: "array",
  minItems: 1,
  uniqueItems: true,
  items: {
    type: "string",
    enum: ["production", "preview", "development"],
    description: "A default Vercel environment.",
  },
  description: "Default Vercel environments that receive this value.",
};

const CUSTOM_ENVIRONMENT_IDS: JsonSchema = {
  type: "array",
  uniqueItems: true,
  items: { type: "string", minLength: 1, description: "A custom environment id." },
  description: "Custom environment ids that receive this value.",
};

const ENV_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    key: { type: "string" },
    type: { type: "string" },
    target: { type: ["array", "string"], items: { type: "string" } },
    gitBranch: { type: ["string", "null"] },
    customEnvironmentIds: { type: "array", items: { type: "string" } },
    comment: { type: "string" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
  },
  required: ["id", "key", "type"],
};
const ENV_FIELDS = fieldsContract("item", ENV_SCHEMA, "Values cannot be restored.");

/** Deliberately omits `value`, even though redaction already removed it. */
function envMetadata(value: unknown): JsonRecord {
  const variable = record(value);
  return compact({
    id: variable["id"],
    key: variable["key"],
    type: variable["type"],
    target: variable["target"],
    gitBranch: variable["gitBranch"],
    customEnvironmentIds: variable["customEnvironmentIds"],
    comment: variable["comment"],
    createdAt: variable["createdAt"],
    updatedAt: variable["updatedAt"],
  });
}

const Text = Schema.String.check(isMinChars(1));
const TeamSlug = Text.annotate({
  description:
    "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
});

const Repository = Schema.Struct({
  type: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  productionBranch: Schema.optionalKey(Schema.String),
}).annotate({ description: "The linked Git repository, as its host names the owner and repository." });

function present<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]: V });
}

function repository(value: unknown): { repository?: typeof Repository.Type } {
  const link = record(value);
  const type = nonBlankText(link["type"]);
  if (!type) return {};
  return {
    repository: {
      type,
      ...present(
        "owner",
        nonBlankText(link["org"]) ?? nonBlankText(link["projectNamespace"]) ?? nonBlankText(link["owner"]),
      ),
      ...present("name", nonBlankText(link["repo"]) ?? nonBlankText(link["projectName"]) ?? nonBlankText(link["slug"])),
      ...present("productionBranch", nonBlankText(link["productionBranch"])),
    },
  };
}

const timestamp = (value: unknown) => (typeof value === "number" ? value : undefined);

function untilPage(body: JsonRecord, path: string) {
  const next = vercelPage.next(body, { path, query: {}, headers: {} });
  return {
    hasMore: next !== null && next !== undefined,
    nextCursor: next === null || next === undefined || typeof next === "object" ? null : JSON.stringify(next),
  };
}

function closed(properties: Record<string, JsonSchema>, required: string[]): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

function segment(value: unknown): string {
  return encodeURIComponent(String(value));
}

function decodeUpload(args: JsonRecord): Uint8Array {
  const hasText = typeof args["textBody"] === "string";
  const hasBase64 = typeof args["base64Body"] === "string";
  if (hasText === hasBase64) invalid("Provide exactly one of textBody or base64Body for a Vercel upload.");
  let bytes: Uint8Array;
  if (hasText) bytes = new TextEncoder().encode(args["textBody"] as string);
  else {
    try {
      bytes = Uint8Array.from(atob(args["base64Body"] as string), (character) => character.charCodeAt(0));
    } catch {
      return invalid("base64Body is not valid base64.");
    }
  }
  if (bytes.length > MAX_UPLOAD_BYTES)
    invalid(`A Vercel upload through Connecta is at most ${MAX_UPLOAD_BYTES} bytes.`);
  return bytes;
}

async function sha1(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function vercelTools({
  connection,
  options,
}: {
  connection: Connection;
  options: Readonly<VercelTokenOptions>;
}): ApiTool[] {
  options = pinOptions(options);
  const teamId = defaultTeam(options);
  const makeCall = (method: RestMethod, path: string, input: Parameters<typeof restCall>[2] = {}) =>
    restCall(method, path, input, teamId, options.pin);
  const send = (method: RestMethod, path: string, input: Parameters<typeof restCall>[2] = {}) =>
    checked(() => makeCall(method, path, input)).pipe(
      Effect.flatMap((call) => {
        const operation = named.find(
          (op) => op.method === call.method && op.path.replace(/:([^/]+)/g, "{$1}") === call.op.path,
        );
        if (!operation) throw new Error("A named Vercel call has no declared operation.");
        return admit(call, connection, options).pipe(
          Effect.flatMap(() =>
            connection.send(operation, {
              params: typedParams(call.params),
              query: queryOf(call),
              payload: call.body,
            }),
          ),
          Effect.map((answer) => {
            return { ...answer, data: answer.data ?? null };
          }),
        );
      }),
    );
  const boundedRows = (call: RestCall, limits: LogLimits) => {
    const operation = named.find(
      (op) => op.method === call.method && op.path.replace(/:([^/]+)/g, "{$1}") === call.op.path,
    )!;
    return admit(call, connection, options).pipe(
      Effect.flatMap(() =>
        connection
          .send(
            operation,
            { params: typedParams(call.params), query: queryOf(call), payload: undefined },
            {
              flags: { log: true },
              prefix: { maxBytes: MAX_LOG_BYTES, timeoutMs: limits.waitMs, stop: rowStop(limits) },
            },
          )
          .pipe(
            Effect.map((answer) => ({
              rows: Array.isArray(answer.data) ? answer.data : [],
              stopped:
                answer.prefix?.stopped === "stop" ? ("rows" as const) : (answer.prefix?.stopped ?? ("end" as const)),
            })),
          ),
      ),
    );
  };
  const declarations = [
    {
      name: "list_project_env_vars",
      description:
        "List a project's environment-variable metadata without decrypting or returning values: keys, types, targets, branches, and custom environments.",
      annotations: { readOnlyHint: true },
      inputSchema: closed(
        {
          projectId: PROJECT_ID,
          teamId: TEAM_ID,
          slug: {
            type: "string",
            minLength: 1,
            description:
              "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
          },
          gitBranch: { type: "string", description: "Preview branch filter." },
          customEnvironmentId: { type: "string", description: "Custom environment filter." },
          fields: {
            type: "array",
            maxItems: 50,
            items: { type: "string", minLength: 1, maxLength: 200 },
            description: ENV_FIELDS.description,
          },
        },
        ["projectId"],
      ),
      outputSchema: {
        type: "object",
        properties: {
          items: { type: "array", items: { ...ENV_SCHEMA, required: [] } },
          page: { type: "object", properties: { hasMore: { enum: [false], type: "boolean" } }, required: ["hasMore"] },
        },
        required: ["items", "page"],
      },
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const fields = args["fields"] as string[] | undefined;
          const problem = ENV_FIELDS.problem(fields);
          if (problem) throw problem;
          const { data } = yield* send("GET", `/v10/projects/${segment(args["projectId"])}/env`, {
            query: compact({
              teamId: args["teamId"],
              slug: args["slug"],
              gitBranch: args["gitBranch"],
              customEnvironmentId: args["customEnvironmentId"],
              decrypt: "false",
            }),
          });
          const envs = record(data)["envs"];
          return {
            items: selectFields((Array.isArray(envs) ? envs : []).map(envMetadata), fields),
            page: { hasMore: false },
          };
        }),
    },
    {
      name: "upsert_project_env_var",
      description:
        "Create or replace one Vercel project environment variable. Changes affect only future deployments; returns metadata without the value.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: closed(
        {
          projectId: PROJECT_ID,
          teamId: TEAM_ID,
          slug: {
            type: "string",
            minLength: 1,
            description:
              "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
          },
          key: { type: "string", minLength: 1, maxLength: 256, description: "Environment variable name." },
          value: {
            type: "string",
            writeOnly: true,
            maxLength: 65536,
            description: "New value; write input only. Vercel caps a project's environment at 64 KB.",
          },
          type: {
            type: "string",
            enum: ["plain", "encrypted", "sensitive"],
            description: "Storage type. Sensitive values cannot be read back.",
          },
          targets: TARGETS,
          gitBranch: { type: "string", description: "Optional preview-only Git branch." },
          customEnvironmentIds: CUSTOM_ENVIRONMENT_IDS,
          comment: { type: "string", maxLength: 500, description: "Operator-facing note explaining the variable." },
          upsert: {
            type: "boolean",
            description: "Defaults to true. False refuses to overwrite an existing variable.",
          },
        },
        ["projectId", "key", "value", "type", "targets"],
      ),
      outputSchema: ENV_SCHEMA,
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const { data } = yield* send("POST", `/v10/projects/${segment(args["projectId"])}/env`, {
            query: compact({
              slug: args["slug"],
              teamId: args["teamId"],
              upsert: args["upsert"] === false ? "false" : "true",
            }),
            body: compact({
              key: args["key"],
              value: args["value"],
              type: args["type"],
              target: args["targets"],
              gitBranch: args["gitBranch"],
              customEnvironmentIds: args["customEnvironmentIds"],
              comment: args["comment"],
            }),
          });
          const payload = record(data);
          if (Array.isArray(payload["failed"]) && payload["failed"].length) {
            const created = (Array.isArray(payload["created"]) ? payload["created"] : [payload["created"]]).map(
              (item) => compact({ id: nonBlankText(record(item)["id"]), key: nonBlankText(record(item)["key"]) }),
            );
            const failed = payload["failed"].map((item) =>
              compact({
                key: nonBlankText(record(item)["key"] ?? record(record(item)["error"])["key"]),
                code: reviewedCode(record(record(item)["error"])["code"]) ?? "unclassified",
              }),
            );
            return yield* Effect.fail(
              new Refusal({
                error: new ConnectorCallError(
                  "connector_call_failed",
                  `Vercel partially accepted the environment-variable write for sent key ${JSON.stringify(args["key"])}. Created entries: ${JSON.stringify(created)}. Failed entries: ${JSON.stringify(failed)}. Check the target before repeating it.`,
                  { retryable: false, writeOutcome: "unknown" },
                ),
              }),
            );
          }
          const created = Array.isArray(payload["created"]) ? payload["created"][0] : payload["created"];
          return envMetadata(created ?? payload);
        }),
    },
    {
      name: "update_project_env_var",
      description:
        "Update one Vercel project environment variable by id, sending only the fields that change. Deployments keep their previous values.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: closed(
        {
          projectId: PROJECT_ID,
          teamId: TEAM_ID,
          slug: {
            type: "string",
            minLength: 1,
            description:
              "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
          },
          envVarId: ENV_VAR_ID,
          key: { type: "string", minLength: 1, maxLength: 256, description: "Replacement variable name." },
          value: {
            type: "string",
            writeOnly: true,
            maxLength: 65536,
            description: "Replacement value; write input only.",
          },
          type: { type: "string", enum: ["plain", "encrypted", "sensitive"], description: "Replacement storage type." },
          targets: { ...TARGETS, description: "Replacement default environments." },
          gitBranch: { type: ["string", "null"], description: "Replacement preview branch, or null to clear it." },
          customEnvironmentIds: { ...CUSTOM_ENVIRONMENT_IDS, description: "Replacement custom environment ids." },
          comment: { type: "string", maxLength: 500, description: "Replacement operator-facing note." },
        },
        ["projectId", "envVarId"],
      ),
      outputSchema: ENV_SCHEMA,
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const body = compact({
            key: args["key"],
            value: args["value"],
            type: args["type"],
            target: args["targets"],
            gitBranch: args["gitBranch"],
            customEnvironmentIds: args["customEnvironmentIds"],
            comment: args["comment"],
          });
          if (Object.keys(body).length === 0) {
            invalid(
              "Nothing to update: provide key, value, type, targets, gitBranch, customEnvironmentIds, or comment.",
            );
          }
          const { data } = yield* send(
            "PATCH",
            `/v9/projects/${segment(args["projectId"])}/env/${segment(args["envVarId"])}`,
            { query: compact({ slug: args["slug"], teamId: args["teamId"] }), body },
          );
          return envMetadata(data);
        }),
    },
    {
      name: "get_deployment_build_logs",
      description:
        "Read a deployment's build events and log lines, without following live output. Bounded by limit and 1 MB; filter by build, time, or direction.",
      annotations: { readOnlyHint: true },
      inputSchema: closed(
        {
          deploymentId: { type: "string", minLength: 1, description: "Deployment id (dpl_…) or hostname." },
          teamId: TEAM_ID,
          slug: {
            type: "string",
            minLength: 1,
            description:
              "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
          },
          buildId: { type: "string", minLength: 1, description: "Only this build's events (bld_…)." },
          direction: {
            type: "string",
            enum: ["forward", "backward"],
            description: "forward (default) reads oldest first; backward reads the newest first.",
          },
          limit: { type: "integer", minimum: 1, maximum: 2000, description: "Most events; default 200." },
          since: { type: "number", description: "Only events at or after this millisecond timestamp." },
          until: { type: "number", description: "Only events at or before this millisecond timestamp." },
        },
        ["deploymentId"],
      ),
      outputSchema: {
        type: "object",
        properties: {
          events: {
            type: "array",
            items: {
              type: "object",
              properties: {
                created: { type: "number" },
                type: { type: "string", description: "stdout, stderr, command, exit, deployment-state, and so on." },
                text: { type: "string" },

                info: {
                  type: "object",
                  properties: Object.fromEntries(
                    ["type", "name", "step", "entrypoint", "path", "readyState"].map((name) => [
                      name,
                      { type: "string" },
                    ]),
                  ),
                  description: "Build step, entrypoint, and path when Vercel sends them.",
                },
              },
            },
          },
          truncated: {
            type: "array",
            items: { type: "string" },
            description: "Dot paths cut for size or by the bounded prefix, including events[] and events[].text.",
          },
        },
        required: ["events", "truncated"],
      },
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const call = makeCall("GET", `/v3/deployments/${segment(args["deploymentId"])}/events`, {
            query: compact({
              teamId: args["teamId"],
              slug: args["slug"],
              name: args["buildId"],
              direction: args["direction"],
              limit: args["limit"] ?? 200,
              since: args["since"],
              until: args["until"],
              follow: 0,
            }),
          });
          const { rows, stopped } = yield* boundedRows(call, { waitMs: 20_000 });
          return {
            events: rows.map((row) => {
              const event = record(row);
              const payload = record(event["payload"]);
              const raw = isRecord(payload["info"])
                ? payload["info"]
                : isRecord(event["info"])
                  ? event["info"]
                  : undefined;
              const info = raw
                ? compact({
                    type: nonBlankText(raw["type"]),
                    name: nonBlankText(raw["name"]),
                    step: nonBlankText(raw["step"]),
                    entrypoint: nonBlankText(raw["entrypoint"]),
                    path: nonBlankText(raw["path"]),
                    readyState: nonBlankText(raw["readyState"]),
                  })
                : undefined;
              return compact({
                created: event["created"] ?? payload["created"] ?? payload["date"],
                type: event["type"],
                ...clamp(payload["text"] ?? event["text"]),
                info,
              });
            }),
            truncated: [
              ...(stopped !== "end" ? ["events[]"] : []),
              ...(rows.some((row) => {
                const e = record(row);
                return String(record(e["payload"])["text"] ?? e["text"] ?? "").length > MAX_LOG_TEXT;
              })
                ? ["events[].text"]
                : []),
            ],
          };
        }),
    },
    {
      name: "get_runtime_logs",
      description:
        "Collect deployment runtime logs until waitMs, the matching row limit, the 1 MiB cap or the stream ends. Each row can include level, text, requestPath and responseStatusCode.",
      annotations: { readOnlyHint: true },
      inputSchema: closed(
        {
          projectId: PROJECT_ID,
          deploymentId: { type: "string", minLength: 1, description: "Deployment id (dpl_…)." },
          teamId: TEAM_ID,
          slug: {
            type: "string",
            minLength: 1,
            description:
              "On unpinned connections, select a team by slug instead of teamId. On pinned connections, omit slug or supply the pinned team's slug.",
          },
          waitMs: {
            type: "integer",
            minimum: 1000,
            maximum: 20000,
            description: "How long to collect the stream; default 5000.",
          },
          limit: { type: "integer", minimum: 1, maximum: 1000, description: "Most rows returned; default 200." },
          levels: {
            type: "array",
            uniqueItems: true,
            items: {
              type: "string",
              enum: ["debug", "info", "warning", "error", "fatal", "trace"],
              description: "A log level to keep.",
            },
            description: "Keep only these levels.",
          },
        },
        ["projectId", "deploymentId"],
      ),
      outputSchema: {
        type: "object",
        properties: {
          logs: {
            type: "array",
            items: {
              type: "object",
              properties: {
                timestampInMs: { type: "number" },
                level: { type: "string" },
                source: { type: "string" },
                text: { type: "string" },

                requestMethod: { type: "string" },
                requestPath: { type: "string" },
                responseStatusCode: { type: "number" },
                domain: { type: "string" },
              },
            },
          },
          truncated: {
            type: "array",
            items: { type: "string" },
            description: "Dot paths cut for size, including logs[] and logs[].text.",
          },
          stopped: {
            type: "string",
            enum: ["end", "time", "bytes", "rows"],
            description: "Why collection stopped.",
          },
        },
        required: ["logs", "stopped"],
      },
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const call = makeCall(
            "GET",
            `/v1/projects/${segment(args["projectId"])}/deployments/${segment(args["deploymentId"])}/runtime-logs`,
            { query: compact({ slug: args["slug"], teamId: args["teamId"] }) },
          );
          const waitMs = typeof args["waitMs"] === "number" ? args["waitMs"] : 5_000;
          const maxRows = typeof args["limit"] === "number" ? args["limit"] : 200;
          const levels = Array.isArray(args["levels"]) ? new Set(args["levels"]) : undefined;
          const keep = (row: unknown) => !levels || levels.has(record(row)["level"]);
          const { rows, stopped } = yield* boundedRows(call, { waitMs, maxRows, accept: keep });
          const logs = rows
            .map(record)
            .filter(keep)
            .map((row) =>
              compact({
                timestampInMs: row["timestampInMs"],
                level: row["level"],
                source: row["source"],
                ...clamp(row["message"]),
                requestMethod: row["requestMethod"],
                requestPath: row["requestPath"],
                responseStatusCode: row["responseStatusCode"],
                domain: row["domain"],
              }),
            );
          return {
            logs: logs.slice(0, maxRows),
            stopped: logs.length > maxRows ? "rows" : stopped,
            truncated: [
              ...(logs.length > maxRows || stopped === "rows" || stopped === "bytes" ? ["logs[]"] : []),
              ...(rows.some((row) => String(record(row)["message"] ?? "").length > MAX_LOG_TEXT)
                ? ["logs[].text"]
                : []),
            ],
          };
        }),
    },
    {
      name: "vercel_api_upload",
      description:
        "Upload explicit text or base64 bytes to a Vercel octet-stream operation, such as POST /v2/files for deployment files. Reads no local files.",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: closed(
        {
          method: { type: "string", enum: ["POST", "PUT"], description: "The operation's HTTP method." },
          path: {
            type: "string",
            minLength: 2,
            maxLength: 2048,
            description: "Concrete path of an octet-stream operation from vercel_api_search, e.g. /v2/files.",
          },
          query: { type: "object", description: "Query parameters as JSON, named as vercel_api_details lists them." },
          contentType: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Content-Type of the bytes; default application/octet-stream.",
          },
          textBody: { type: "string", description: "Raw UTF-8 body. Exclusive with base64Body." },
          base64Body: { type: "string", description: "Base64-encoded bytes. Exclusive with textBody." },
        },
        ["method", "path"],
      ),
      outputSchema: {
        type: "object",
        properties: {
          status: { type: "integer", description: "HTTP status." },
          data: { description: "Vercel's response body." },
          digest: { type: "string", description: "SHA-1 of the bytes, sent as x-vercel-digest for /v2/files." },
        },
        required: ["status", "data"],
      },
      run: (args: JsonRecord) =>
        Effect.gen(function* () {
          const call = makeCall(args["method"] as RestMethod, String(args["path"]), {
            query: isRecord(args["query"]) ? args["query"] : {},
          });
          const server = checkServer(call.op.server);
          if (server) invalid(server);
          const framing = vercelIndex.bodyType(call.op) ?? "";
          if (!/octet-stream|^multipart\//.test(framing))
            invalid(`${call.method} ${call.op.path} is not an upload; call it with vercel_api_write.`);
          const refusal = refuse(call);
          if (refusal) invalid(refusal);
          const bytes = decodeUpload(args);
          yield* admit(call, connection, options);
          yield* promise(() => refuseWithheldUpload(bytes, "Vercel"));
          vercelIndex.check(call.op, call.query, String(args["base64Body"] ?? args["textBody"]));
          const digest = call.op.path === "/v2/files" ? yield* promise(() => sha1(bytes)) : undefined;
          const answer = yield* connection.sendPath(
            {
              method: call.method,
              path: call.path,
              template: call.op.path,
              query: queryPairs(call),
              headers: {
                "Content-Type":
                  typeof args["contentType"] === "string" ? args["contentType"] : "application/octet-stream",
                ...(digest ? { "x-vercel-digest": digest } : {}),
              },
              rawBody: new Uint8Array(bytes),
            },
            { flags: { upload: true } },
          );
          return { status: answer.status, data: answer.data ?? null, ...(digest ? { digest } : {}) };
        }),
    },
  ];

  return [
    list(connection, {
      name: "list_teams",
      description: options.pin
        ? "Read the deployment's pinned team with its id and slug; returns one terminal item."
        : "List the teams this token can reach, with ids/slugs for project joins. A configured team is a routing default, not a restriction.",
      filters: {},
      row: Schema.Struct({
        id: Schema.String,
        slug: Schema.String,
        name: Schema.NullOr(Schema.String),
        role: Schema.optionalKey(Schema.String),
      }),
      limit: { default: 20, max: 100, description: "Teams per page, default 20, maximum 100." },
      cursor: "bound",
      ...(options.pin ? { cursorScope: Object.freeze({ vercelTeamPin: options.pin.teamId }) } : {}),
      page: (_args, cursor) =>
        Effect.gen(function* () {
          if (options.pin) {
            if (cursor) invalid("A pinned team list is terminal; omit cursor.");
            const team = yield* readPinnedTeam(connection, options.pin);
            return {
              rows: [
                {
                  id: options.pin.teamId,
                  slug: team["slug"] as string,
                  name: nonBlankText(team["name"]) ?? null,
                  ...(nonBlankText(record(team["membership"])["role"])
                    ? { role: nonBlankText(record(team["membership"])["role"])! }
                    : {}),
                },
              ],
              page: { hasMore: false, nextCursor: null },
            };
          }
          const result = yield* send("GET", "/v2/teams", {
            query: { limit: _args.limit, ...(cursor ? { until: JSON.parse(cursor) as unknown } : {}) },
          });
          const body = record(result.data);
          const rows = Array.isArray(body["teams"]) ? body["teams"] : [];
          return {
            rows: rows.map((team) => {
              const e = record(team);
              return {
                id: String(e["id"]),
                slug: String(e["slug"]),
                name: nonBlankText(e["name"]) ?? null,
                ...(nonBlankText(record(e["membership"])["role"])
                  ? { role: nonBlankText(record(e["membership"])["role"])! }
                  : {}),
              };
            }),
            page: untilPage(body, "/v2/teams"),
          };
        }),
    }),
    list(connection, {
      name: "list_projects",
      description: options.pin
        ? "List the pinned team's Vercel projects with ids, names, frameworks, linked Git repositories and update times; search matches names."
        : "List Vercel projects with ids, names, frameworks, linked Git repositories and update times; search matches names. Defaults to the configured team.",
      filters: {
        teamId: Schema.optionalKey(Schema.NullOr(Text).annotate({ description: String(TEAM_ID.description) })),
        slug: Schema.optionalKey(TeamSlug),
        search: Schema.optionalKey(Text.annotate({ description: "Match projects by name." })),
      },
      row: Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        accountId: Schema.optionalKey(Schema.String),
        framework: Schema.NullOr(Schema.String),
        createdAt: Schema.optionalKey(Schema.Number),
        updatedAt: Schema.optionalKey(Schema.Number),
        repository: Schema.optionalKey(Repository),
      }),
      limit: { default: 20, max: 100, description: "Projects per page, default 20, maximum 100." },
      cursor: "bound",
      cursorScope: Object.freeze(
        options.pin ? { vercelTeamPin: options.pin.teamId } : { vercelDefaultTeam: teamId ?? null },
      ),
      page: (args, cursor) =>
        Effect.gen(function* () {
          const result = yield* send("GET", "/v10/projects", {
            query: compact({
              teamId: args.teamId,
              slug: args.slug,
              search: args.search,
              limit: args.limit,
              until: cursor === undefined ? undefined : (JSON.parse(cursor) as unknown),
            }),
          });
          const body = record(result.data);
          const rows = Array.isArray(body["projects"]) ? body["projects"] : [];
          return {
            rows: rows.map((value) => {
              const project = record(value);
              return {
                id: String(project["id"]),
                name: String(project["name"]),
                ...present("accountId", nonBlankText(project["accountId"])),
                framework: nonBlankText(project["framework"]) ?? null,
                ...present("createdAt", timestamp(project["createdAt"])),
                ...present("updatedAt", timestamp(project["updatedAt"])),
                ...repository(project["link"]),
              };
            }),
            page: untilPage(body, "/v10/projects"),
          };
        }),
    }),
    ...declarations.map((declaration) => {
      const spec = {
        writeSteps: PIN_WRITE_STEPS,
        name: declaration.name,
        description: declaration.description,
        input: schema(declaration.inputSchema),
        output: schema(declaration.outputSchema),
        run: (args: unknown) =>
          declaration
            .run(args as JsonRecord)
            .pipe(
              Effect.catchDefect((error) =>
                error instanceof ConnectorCallError ? Effect.fail(new Refusal({ error })) : Effect.die(error),
              ),
            ),
      };
      const tool = declaration.annotations.readOnlyHint
        ? read(connection, {
            ...spec,
            ...(declaration.name === "list_project_env_vars" ? {} : { fields: true as const }),
          })
        : write(connection, { ...spec, destructive: true });
      return tool;
    }),
  ];
}
