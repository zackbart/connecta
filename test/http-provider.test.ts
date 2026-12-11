import { NODE, WORKERS } from "./fixtures/runtime-tags.js";
import { routeNames } from "../src/agent-routes.js";
import { Context, Effect, Schema } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachCallClassification } from "../src/call-classification.js";
import { attachCaller } from "../src/connector-caller.js";
import { keys, optionsOf } from "../src/config-schema.js";
import { ConnectorCallError } from "../src/errors.js";
import { defineProvider } from "../src/provider.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { Refusal, type VendorErrors } from "../src/http/errors.js";
import { bearer } from "../src/http/oauth.js";
import { constructOnGrant, defineApiProvider } from "../src/http/provider.js";
import { sharedOAuthGrant } from "../src/auth/static-oauth.js";
import { fixture as ccbFixture } from "../src/providers/ccb/fixtures.js";
import { fixture as tithelyFixture } from "../src/providers/tithely/fixtures.js";
import type { ApiOAuthConfig } from "../src/connectors/api-connector.js";
import { Budget, Caller, Classification, Credentials, Signal } from "../src/http/services.js";
import { read, write } from "../src/http/tools.js";
import { get, vendor } from "../src/http/vendor.js";
import { PROVIDER_COMMON, type ProviderOptions } from "../src/provider.js";
import { runEdge } from "../src/runtime/run.js";
import { ContinuationBinding, ContinuationStorage, serviceFor, setViewService } from "../src/runtime/call.js";
import { Registry } from "../src/registry.js";
import { memoryStorage } from "../src/storage/memory.js";
import type { ConnectorContext } from "../src/types.js";
import { connectorContext } from "./fixtures/misc.js";
import { seedGrant } from "./fixtures/oauth.js";
import { makeRegistry } from "./helpers.js";

type Options = ProviderOptions & { baseUrl?: string; defaultPageSize?: number; sensitiveFields?: "drop" | "return" };
const who = get("who", "/who", { success: Schema.Unknown });
const api = vendor("Tickets", who, get("ticket", "/tickets/:id", { params: { id: Schema.String } }));
const errors: VendorErrors = {
  provider: "Tickets",
  facts: () => ({}),
  detail: ({ status }) => `Tickets answered ${status}.`,
  statuses: {
    401: () => ({ code: "auth_required", words: (detail) => `${detail} Replace the candidate.` }),
    403: () => ({ code: "provider_permission_denied", words: (detail) => `${detail} Grant access.` }),
    404: () => ({ code: "not_found" }),
  },
  unreadable: "Tickets returned unreadable JSON.",
  meanings: {
    unknownId: "not_found",
    provesAbsence: true,
    conflicts: ["HTTP 409 when a ticket changed since it was read"],
  },
};
const safety = (options: Readonly<Options>) => ({
  review: "Fixture replies have no stored secrets.",
  sensitiveFields: { names: ["private"], choice: options.sensitiveFields ?? "drop" } as const,
});
const definition = {
  name: "tickets",
  title: "Tickets",
  skill: { content: "Resolve ids before writing.", instructionsHeading: "Workspace instructions" },
  options: optionsOf<Options>()({ ...PROVIDER_COMMON, ...keys("baseUrl", "defaultPageSize", "sensitiveFields") }),
  vendor: api,
  baseUrl: (options: Readonly<Options>) => options.baseUrl ?? "https://tickets.example/v1",
  maxResponseBytes: 1024,
  pageSize: { default: 10, max: 50 },
  idempotencyKey: false,
  credential: { label: "Token" },
  authenticate: Credentials.use((credentials) => credentials.values).pipe(
    Effect.mapError((error) => new Refusal({ error })),
    Effect.map((values) => ({ Authorization: `Bearer ${values?.["value"] ?? values?.["token"]}` })),
  ),
  errors,
  safety,
  probe: { operation: who, request: {}, describe: (reply: unknown) => JSON.stringify(reply) },
  guide: (options: Readonly<Options>) => ({ context: [options.purpose] }),
  tools: ({ connection }: Parameters<Parameters<typeof defineApiProvider<Options>>[0]["tools"]>[0]) => [
    read(connection, {
      name: "who",
      description: "Read the account.",
      input: Schema.Struct({}),
      output: Schema.Unknown,
      run: () => connection.send(who, {}).pipe(Effect.map(({ data }) => data)),
    }),
    write(connection, {
      name: "send",
      description: "Send a ticket.",
      input: Schema.Struct({}),
      output: Schema.Unknown,
      destructive: false,
      run: () =>
        connection
          .sendPath({ method: "POST", path: "/tickets", template: "/tickets" })
          .pipe(Effect.map(({ data }) => data)),
    }),
    write(connection, {
      name: "refuse",
      description: "Refuse before dispatch.",
      input: Schema.Struct({}),
      output: Schema.Unknown,
      destructive: false,
      run: () => Effect.fail(new Refusal({ error: new ConnectorCallError("invalid_args", "Choose a ticket.") })),
    }),
  ],
};

beforeEach(() => {
  installOwnedTransport();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("INV-11: checks provider, confinement, ceiling, page and privacy configuration before dispatch", NODE, () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const definitions = [
    { maxResponseBytes: 0 },
    { maxResponseBytes: 1.5 },
    { maxResponseBytes: Infinity },
    { pageSize: { default: 0, max: 10 } },
    { pageSize: { default: 11, max: 10 } },
    { pageSize: { default: 1, max: 1.5 } },
    { pageSize: null as never },
    {
      errors: {
        ...errors,
        meanings: { unknownId: "connector_call_failed", provesAbsence: true, conflicts: [] } as const,
      },
    },
    {
      errors: {
        ...errors,
        meanings: { unknownId: "not_found", provesAbsence: true, conflicts: ["two\nlines"] } as const,
      },
    },
    {
      oauth: () => ({
        authorizationEndpoint: "https://tickets.example/auth",
        tokenEndpoint: "https://tickets.example/token",
        clientId: "fixture",
        apiOrigins: ["https://tickets.example"],
      }),
    },
  ];
  for (const change of definitions) expect(() => defineApiProvider({ ...definition, ...change })).toThrow();
  for (const unknownId of ["invented", "cancelled", "__proto__", "toString", "", null, 1]) {
    const meanings = { unknownId, provesAbsence: false, conflicts: [] } as never;
    expect(() => defineApiProvider({ ...definition, errors: { ...errors, meanings } })).toThrow(/error meanings/);
    expect(() =>
      defineProvider({ ...defineApiProvider(definition).definition, kit: { operations: [], errors: meanings } }),
    ).toThrow(/ConnectorCallErrorCode/);
  }
  const factory = defineApiProvider(definition);
  const options: unknown[] = [
    { purpose: "" },
    { purpose: "Support", unknown: true },
    { purpose: "Support", readOnly: "yes" },
    ...[
      "relative",
      "http://tickets.example",
      "https://user:pass@tickets.example",
      "https://tickets.example?q=1",
      "https://tickets.example/#hash",
    ].map((baseUrl) => ({ purpose: "Support", baseUrl })),
    ...[0, 51, 1.5, "10", null, Infinity].map((defaultPageSize) => ({ purpose: "Support", defaultPageSize })),
    { purpose: "Support", sensitiveFields: "all" },
  ];
  for (const input of options) expect(() => factory("tickets", input as Options), JSON.stringify(input)).toThrow();
  expect(() =>
    defineApiProvider({ ...definition, safety: () => ({ sensitiveFields: { names: [], choice: "drop" } }) })(
      "tickets",
      { purpose: "Support" },
    ),
  ).toThrow(/review/);
  for (const searchSynonyms of [[], [["deal"]], [["deal", "deal"]], [["Deal", "opportunity"]], [["sales deal", "x"]]])
    expect(() => defineApiProvider({ ...definition, searchSynonyms }), JSON.stringify(searchSynonyms)).toThrow(
      "searchSynonyms must be",
    );
  defineApiProvider({ ...definition, searchSynonyms: [["deal", "opportunity"]] })("tickets", { purpose: "Support" });
  expect(() => defineApiProvider({ ...definition, idempotencyKey: true })("tickets", { purpose: "Support" })).toThrow(
    /idempotencyKey/,
  );
  expect(fetch).not.toHaveBeenCalled();
});

it(
  "INV-5 INV-9: refuses withheld named-write inputs before credentials and partitions continuations by owner",
  NODE,
  async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const run = vi.fn((payload: unknown) => Effect.succeed(payload));
    const named = defineApiProvider({
      ...definition,
      tools: ({ connection }) => [
        write(connection, {
          name: "save_payload",
          description: "Save a payload.",
          destructive: false,
          input: Schema.Struct({ payload: Schema.Unknown }),
          output: Schema.Unknown,
          run: ({ payload }) => run(payload),
        }),
      ],
    })("tickets", { purpose: "Support" });
    const ctx = connectorContext();
    const credentials = vi.fn(async () => ({ value: "stored" }));
    ctx.credential = { get: async () => "stored", getAll: credentials };
    for (const payload of [
      "[redacted]",
      { value: ["%255Bredacted%255D"] },
      { "[redacted]": "value" },
      "%5Bredacted%5D",
    ]) {
      await expect(named.callTool("save_payload", { payload }, ctx)).rejects.toMatchObject({
        code: "invalid_args",
        retryable: false,
        message: expect.stringContaining("withheld"),
      });
    }
    expect(run).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await named.callTool("save_payload", { payload: "unredacted" }, ctx)).toBe("unredacted");
    const root = memoryStorage();
    const prose = "the log says: Authorization: Bearer [redacted]";
    expect(await named.callTool("save_payload", { payload: prose }, ctx)).toBe(prose);
    const registry = new Registry([{ ...named, authScope: "personal" }], {
      storage: root,
      catalogStorage: memoryStorage(),
      logger: ctx.logger,
    });
    for (const request of [{}, {}]) {
      const view = registry.contextFor("tickets", "https://connecta.example", request);
      expect(view.storage).not.toBe(root);
      expect(serviceFor(view, ContinuationStorage)).toBe(root);
      expect(serviceFor(view, ContinuationBinding)).toEqual({ connection: "tickets", principal: null });
      for (const principal of ["alice", "bob"]) {
        const personal = registry.personalRegistry(principal).contextFor("tickets", "https://connecta.example", {});
        expect(serviceFor(personal, ContinuationStorage)).toBe(root);
        expect(serviceFor(personal, ContinuationBinding)).toEqual({ connection: "tickets", principal });
      }
    }
  },
);

it("INV-4 INV-5 INV-7: probes authenticate with candidate services and close retained capabilities", NODE, async () => {
  for (const mode of ["single", "named", "program"] as const) {
    let retained!: Context.Context<Caller | Credentials | Budget | Classification | Signal>;
    const authenticate = Effect.context<Caller | Credentials | Budget | Classification | Signal>().pipe(
      Effect.tap((services) =>
        Effect.sync(() => {
          retained = services;
        }),
      ),
      Effect.andThen(definition.authenticate),
    );
    const connector = defineApiProvider({
      ...definition,
      authenticate,
      probe: {
        ...(mode === "program"
          ? {
              run: (connection: import("../src/http/vendor.js").Connection) =>
                connection.send(who, {}).pipe(Effect.map(({ data }) => data)),
            }
          : { operation: definition.probe.operation, request: definition.probe.request }),
        check: (values, options) => {
          expect(options.purpose).toBe("Support");
          return Object.values(values).includes("invalid") ? "Replace this candidate." : undefined;
        },
        describe: (reply, options) => `${options.purpose}: ${JSON.stringify(reply)}`,
      },
      credential:
        mode === "single"
          ? { label: "Token" }
          : {
              label: "Keys",
              fields: [
                { name: "token", label: "Token" },
                { name: "account", label: "Account" },
              ],
            },
    })("tickets", { purpose: "Support" });
    const ctx: ConnectorContext = connectorContext();
    ctx.requestScope = {};
    ctx.credential = { get: vi.fn(async () => "stored"), getAll: vi.fn(async () => ({ value: "stored" })) };
    attachCaller(ctx, { identity: { actor: { kind: "user", id: "alice" }, interactive: true }, authenticated: true });
    attachCallClassification(ctx, "write");
    let charged = 0;
    setViewService(ctx, Budget, {
      charge: Effect.sync(() => {
        charged++;
      }),
    });
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer candidate-token");
      expect(Context.get(retained, Caller)).toBeUndefined();
      expect(Context.get(retained, Classification)).toBe("read");
      await runEdge(Context.get(retained, Budget).charge);
      expect(await runEdge(Context.get(retained, Credentials).values)).toEqual(
        mode === "single" ? { value: "candidate-token" } : { token: "candidate-token", account: "candidate-account" },
      );
      return Response.json({ visible: "candidate-token", private: "hidden" });
    });
    vi.stubGlobal("fetch", fetch);
    const answer =
      mode === "single"
        ? await connector.testCredential!("candidate-token", ctx)
        : await connector.testCredentials!({ token: "candidate-token", account: "candidate-account" }, ctx);
    expect(answer).toEqual({ ok: true, message: 'Support: {"visible":"[redacted]"}' });
    const refused =
      mode === "single"
        ? await connector.testCredential!("invalid", ctx)
        : await connector.testCredentials!({ token: "invalid" }, ctx);
    expect(refused).toEqual({ ok: false, message: "Replace this candidate." });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(ctx.credential.getAll).not.toHaveBeenCalled();
    expect(charged).toBe(0);
    expect(Context.get(retained, Signal)?.aborted).toBe(true);
    await expect(runEdge(Context.get(retained, Credentials).values)).rejects.toBeInstanceOf(ConnectorCallError);
    await expect(runEdge(Context.get(retained, Budget).charge)).rejects.toBeDefined();
  }
});

it("INV-5 INV-7: maps probe refusals through vendor rules and closes failed probes", NODE, async () => {
  let signal: AbortSignal | undefined;
  let hookDefect = false;
  let withheld = false;
  const defect = new ConnectorCallError("invalid_args", "stored-secret-never-sent");
  const authenticate = definition.authenticate.pipe(
    Effect.tap(() =>
      Signal.use((value) =>
        Effect.sync(() => {
          signal = value;
        }),
      ),
    ),
  );
  const connector = defineApiProvider({
    ...definition,
    authenticate,
    safety: (options) => ({
      ...safety(options),
      reviewed: { redact: (data) => data, withholdsErrors: () => withheld },
    }),
    result: (data) => (hookDefect ? Effect.die(defect) : Effect.succeed(data)),
  })("tickets", { purpose: "Support" });
  for (const [status, detail, hook, failure] of [
    [401, "Replace the candidate.", undefined, "rejected"],
    [403, "Grant access.", undefined, "scope"],
    [200, "unreadable JSON", undefined, "failed"],
    [200, "A provider hook withholding vendor text failed.", "withheld", undefined],
    [200, defect.message, "open", undefined],
  ] as const) {
    hookDefect = hook !== undefined;
    withheld = hook === "withheld";
    const fetch = vi.fn(async () => new Response(status === 200 && !hookDefect ? "not JSON" : "{}", { status }));
    vi.stubGlobal("fetch", fetch);
    const result = connector.testCredentials!({ value: "candidate" }, connectorContext());
    if (hookDefect) {
      if (withheld) {
        await expect(result).rejects.toThrow(detail);
        await expect(result).rejects.not.toBeInstanceOf(ConnectorCallError);
      } else await expect(result).rejects.toBe(defect);
    } else {
      expect(await result).toEqual({ ok: false, message: expect.stringContaining(detail), failure });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(signal?.aborted).toBe(true);
  }

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }),
  );
  hookDefect = false;
  expect(await connector.testCredentials!({ value: "candidate" }, connectorContext())).toEqual({
    ok: false,
    message: expect.any(String),
    failure: "unreachable",
  });

  for (const hook of ["run", "describe", "failure"] as const) {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const connector = defineApiProvider({
      ...definition,
      probe: {
        run: () =>
          Signal.use((value) => {
            signal = value;
            return hook === "run"
              ? Effect.die(defect)
              : hook === "failure"
                ? Effect.fail(new Refusal({ error: defect }))
                : Effect.succeed({});
          }),
        describe: () => {
          throw defect;
        },
        failure: () => {
          throw defect;
        },
      },
    })("tickets", { purpose: "Support" });
    const result = connector.testCredentials!({ value: "candidate" }, connectorContext());
    await expect(result).rejects.toThrow("A provider hook withholding vendor text failed.");
    await expect(result).rejects.not.toBeInstanceOf(ConnectorCallError);
    expect(fetch).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(true);
  }
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const writeProbe = defineApiProvider({
    ...definition,
    probe: {
      describe: definition.probe.describe,
      run: (connection) =>
        connection
          .sendPath({ method: "POST", path: "/tickets", template: "/tickets" })
          .pipe(Effect.map(({ data }) => data)),
    },
  })("tickets", { purpose: "Support" });
  expect(await writeProbe.testCredential!("candidate", connectorContext())).toMatchObject({ ok: false });
  expect(fetch).not.toHaveBeenCalled();
  const withheldProbe = defineApiProvider({
    ...definition,
    safety: () => ({
      reviewed: { redact: (value) => value, withholdsErrors: () => true },
      sensitiveFields: { names: [], choice: "drop" },
    }),
    probe: {
      describe: definition.probe.describe,
      run: (connection) =>
        connection
          .send(who, {})
          .pipe(Effect.andThen(Effect.die(new ConnectorCallError("auth_required", "stored-secret-fixture")))),
    },
  })("tickets", { purpose: "Support" });
  await expect(withheldProbe.testCredential!("candidate", connectorContext())).rejects.toThrow(
    "A provider hook withholding vendor text failed.",
  );
});

it(
  "INV-9: words a write's unrenewed 401 for the route the call serves, though configured at construction",
  NODE,
  async () => {
    const { credential: _credential, ...withoutCredential } = definition;
    const oauth = {
      authorizationEndpoint: "https://tickets.example/auth",
      tokenEndpoint: "https://tickets.example/token",
      clientId: "fixture",
      apiOrigins: ["https://tickets.example"],
    };
    const connector = defineApiProvider({
      ...withoutCredential,
      oauthWrite401: "grant",
      authenticate: bearer,
      oauth: () => oauth,
    })("tickets", { purpose: "Support" });
    const messages: Record<string, string> = {};
    for (const surface of ["meta", "native", "native-code"] as const) {
      const ctx = makeRegistry([connector]).contextFor(
        "tickets",
        "https://connecta.example",
        {},
        {
          routes: routeNames(surface),
        },
      );
      await seedGrant(ctx.storage, {
        issuer: oauth.tokenEndpoint,
        tokens: { access_token: "old", refresh_token: "refresh", token_type: "Bearer" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: unknown) =>
          String(url) === oauth.tokenEndpoint
            ? Response.json({ access_token: "old", token_type: "Bearer" })
            : Response.json({}, { status: 401 }),
        ),
      );
      messages[surface] = ((await connector.callTool("send", {}, ctx).catch((error) => error)) as Error).message;
    }
    expect(messages["meta"]).toContain(
      'Connector "tickets" requires authorization — call authorize_connector({ connector: "tickets" }) and open the returned URL.',
    );
    for (const surface of ["native", "native-code"]) {
      expect(messages[surface], surface).toContain(
        'Connector "tickets" requires authorization — give this error\'s nextAction to the user or operator.',
      );
      expect(messages[surface], surface).not.toContain("authorize_connector");
    }
  },
);

it(
  "INV-5: a probe failure hook's own class wins; one it leaves unclassified takes the typed error's",
  NODE,
  async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 401 })),
    );
    for (const [described, expected] of [
      [{ ok: false, message: "Ask the admin.", failure: "scope" }, "scope"],
      [{ ok: false, message: "Ask the admin." }, "rejected"],
    ] as const) {
      const connector = defineApiProvider({ ...definition, probe: { ...definition.probe, failure: () => described } })(
        "tickets",
        { purpose: "Support" },
      );
      expect(await connector.testCredential!("candidate", connectorContext())).toEqual({
        ok: false,
        message: "Ask the admin.",
        failure: expected,
      });
    }
  },
);

it("INV-11: refuses a connection whose options select both a machine grant and static OAuth", NODE, () => {
  const { credential: _credential, ...withoutCredential } = definition;
  const both = defineApiProvider({
    ...withoutCredential,
    authenticate: bearer,
    oauth: () => ({
      authorizationEndpoint: "https://tickets.example/auth",
      tokenEndpoint: "https://tickets.example/token",
      clientId: "fixture",
      apiOrigins: ["https://tickets.example"],
    }),
    grant: () =>
      Effect.succeed({
        token: Effect.succeed("machine"),
        refresh: () => Effect.succeed("machine"),
        rejected: Effect.fail(new Refusal({ error: new ConnectorCallError("auth_required", "Rejected.") })),
      }),
  });
  expect(() => both("tickets", { purpose: "Support" })).toThrow(/selects both a machine grant and static OAuth/);
});

it(
  "INV-11: a connection joins a shared OAuth grant only with its client, endpoints and a subset of its scopes",
  NODE,
  () => {
    const { credential: _credential, ...withoutCredential } = definition;
    const granted: ApiOAuthConfig = {
      authorizationEndpoint: "https://tickets.example/auth",
      tokenEndpoint: "https://tickets.example/token",
      issuer: "https://tickets.example",
      clientId: "fixture",
      clientSecret: "fixture-secret",
      tokenEndpointAuthMethod: "client_secret_post",
      scope: "tickets.read tickets.write",
      apiOrigins: ["https://tickets.example"],
    };
    const onGrant = (own: ApiOAuthConfig) => () =>
      constructOnGrant(sharedOAuthGrant("account"), granted, () =>
        defineApiProvider({ ...withoutCredential, authenticate: bearer, oauth: () => own })("tickets", {
          purpose: "Support",
          authScope: "shared",
        }),
      );
    const refused = /cannot use a shared OAuth grant whose client, endpoints or scopes differ/;
    expect(onGrant({ ...granted, scope: "tickets.read" })).not.toThrow();
    expect(onGrant({ ...granted, scope: "tickets.read tickets.admin" })).toThrow(refused);
    for (const [key, value] of [
      ["authorizationEndpoint", "https://other.example/auth"],
      ["tokenEndpoint", "https://other.example/token"],
      ["issuer", "https://other.example"],
      ["clientId", "other"],
      ["clientSecret", "other-secret"],
      ["tokenEndpointAuthMethod", "client_secret_basic"],
    ] as const)
      expect(onGrant({ ...granted, [key]: value }), key).toThrow(refused);
  },
);

it("INV-11: a provider hatch takes its notes and write availability from each connection's own options", NODE, () => {
  const toolsOf = (connector: { staticTools?: readonly { name: string; description?: string }[] }) =>
    Object.fromEntries((connector.staticTools ?? []).map((tool) => [tool.name, tool.description ?? ""]));
  const dropped = toolsOf(tithelyFixture.create("tithely"));
  const returned = toolsOf(tithelyFixture.create("tithely", { sensitiveFields: "return" }));
  expect(dropped["tithely_api_read"]).toContain("Organization bank and legal details are dropped.");
  expect(dropped["tithely_api_read"]).not.toContain("are returned.");
  expect(returned["tithely_api_read"]).toContain("Organization bank and legal details are returned.");
  expect(returned["tithely_api_read"]).not.toContain("are dropped.");
  expect(Object.keys(toolsOf(ccbFixture.create("ccb")))).toContain("ccb_api_write");
  const readOnly = toolsOf(ccbFixture.create("ccb", { mode: "identity", access: "read" }));
  expect(Object.keys(readOnly)).toContain("ccb_api_read");
  expect(Object.keys(readOnly)).not.toContain("ccb_api_write");
});

it("INV-7 INV-9: binds OAuth to each call and refreshes reads while sending writes once", WORKERS, async () => {
  const { credential: _credential, ...withoutCredential } = definition;
  const oauth = {
    authorizationEndpoint: "https://tickets.example/auth",
    tokenEndpoint: "https://tickets.example/token",
    clientId: "fixture",
    apiOrigins: ["https://tickets.example"],
  };
  const connector = defineApiProvider({ ...withoutCredential, authenticate: bearer, oauth: () => oauth })("tickets", {
    purpose: "Support",
  });
  for (const [tool, attempts] of [
    ["who", 2],
    ["send", 1],
  ] as const) {
    const registry = makeRegistry([connector]);
    const ctx = registry.contextFor("tickets", "https://connecta.example", {});
    await seedGrant(ctx.storage, {
      issuer: oauth.tokenEndpoint,
      tokens: { access_token: "old", refresh_token: "refresh", token_type: "Bearer" },
    });
    let requests = 0;
    const tokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        if (String(url) === oauth.tokenEndpoint) return Response.json({ access_token: "fresh", token_type: "Bearer" });
        tokens.push(new Headers(init?.headers).get("authorization")!);
        return ++requests === 1 ? Response.json({}, { status: 401 }) : Response.json({ ok: true });
      }),
    );
    if (tool === "who") expect(await connector.callTool(tool, {}, ctx)).toEqual({ ok: true });
    else
      await expect(connector.callTool(tool, {}, ctx)).rejects.toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        writeOutcome: "unknown",
      });
    expect(requests).toBe(attempts);
    expect(tokens).toEqual(tool === "who" ? ["Bearer old", "Bearer fresh"] : ["Bearer old"]);
  }
  const compatibility = defineApiProvider({
    ...withoutCredential,
    maxResponseBytes: 8 * 1024 * 1024,
    oauthWrite401: "grant",
    authenticate: bearer,
    oauth: () => oauth,
  })("tickets", { purpose: "Support" });
  for (const tool of ["who", "send"] as const)
    for (const [bytes, declared] of [
      [2 * 1024 * 1024, false],
      [2 * 1024 * 1024, true],
      [9 * 1024 * 1024, false],
      [9 * 1024 * 1024, true],
    ] as const) {
      const ctx = makeRegistry([compatibility]).contextFor("tickets", "https://connecta.example", {});
      await seedGrant(ctx.storage, {
        issuer: oauth.tokenEndpoint,
        tokens: { access_token: "old", refresh_token: "refresh", token_type: "Bearer" },
      });
      let requests = 0;
      let renewals = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: unknown) => {
          if (String(url) === oauth.tokenEndpoint) {
            renewals++;
            return Response.json({ access_token: "fresh", token_type: "Bearer" });
          }
          requests++;
          return declared
            ? new Response(null, { status: 401, headers: { "content-length": String(bytes) } })
            : new Response(new Uint8Array(bytes), { status: 401 });
        }),
      );
      await expect(compatibility.callTool(tool, {}, ctx)).rejects.toMatchObject({
        code: tool === "who" ? "connector_call_failed" : "downstream_oauth_required",
        message:
          tool === "who"
            ? "The OAuth challenge exceeded its response ceiling."
            : 'Connector "tickets"\'s API answered this write with HTTP 401. Renewing the credential failed (connector_call_failed), and the write was not sent again, so whether it took effect is unknown: check the target before repeating it.',
        retryable: false,
        writeOutcome: tool === "who" ? undefined : "unknown",
      });
      expect(requests).toBe(1);
      expect(renewals).toBe(0);
    }
});
