import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CCB_MEDIA_TYPE, CCB_READ_SCOPES, CCB_WRITE_SCOPES, ccb, type CcbOptions } from "./index.js";
import { oauthGrantKeys } from "../../storage/keys.js";
import { classifyCallError } from "../../errors.js";
import { identityStorageKey } from "../../identity.js";
import { createMetaTools } from "../../meta-tools.js";
import { requestSentSecrets } from "../../sent-secrets.js";
import type { Connector, ConnectorContext } from "../../types.js";
import { makeRegistry } from "../../../test/helpers.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";

const BASE = "https://connecta.test";
const PROD_API = "https://api.ccbchurch.com";
const SANDBOX_API = "https://api-beta.ccbchurch.com";
const BASIC = `Basic ${btoa("church-client:church-secret")}`;

const OPTIONS: CcbOptions = {
  purpose: "Pastoral care and group shepherding",
  environment: "production",
  mode: "system",
  clientId: "church-client",
  clientSecret: "church-secret",
};

function connection(overrides: Partial<CcbOptions> = {}, id = "church"): Connector {
  return ccb(id, { ...OPTIONS, ...overrides } as CcbOptions);
}

interface ApiRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

type Route = (request: ApiRequest) => Response | undefined;

function fakeCcb(apiOrigin = PROD_API) {
  let minted = 0;
  const codes = new Set<string>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const tokenRequests: Array<{ params: URLSearchParams; headers: Headers }> = [];
  const requests: ApiRequest[] = [];
  let routes: Route[] = [];
  const issue = () => {
    minted += 1;
    const pair = { access_token: `access-${minted}`, refresh_token: `refresh-${minted}` };
    access.add(pair.access_token);
    refresh.add(pair.refresh_token);
    return Response.json({ ...pair, token_type: "bearer", expires_in: 7200, scope: "read:individuals" });
  };
  const stub = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init.headers);
    if (url.href === `${apiOrigin}/oauth/token`) {
      const params = new URLSearchParams(String(init.body));
      tokenRequests.push({ params, headers });
      if (headers.get("accept") !== CCB_MEDIA_TYPE) {
        return Response.json({ error: "invalid_request" }, { status: 406 });
      }
      if (headers.get("authorization") !== BASIC) {
        return Response.json({ error: "invalid_client" }, { status: 401 });
      }
      if (params.get("grant_type") === "authorization_code") {
        const code = params.get("code") ?? "";
        if (!codes.delete(code)) return Response.json({ error: "invalid_request" }, { status: 401 });
        return issue();
      }
      if (params.get("grant_type") === "refresh_token") {
        const token = params.get("refresh_token") ?? "";
        if (!refresh.delete(token)) {
          return Response.json({ error: "invalid_grant" }, { status: 401 });
        }
        access.delete(`access-${token.split("-")[1]}`);
        return issue();
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 401 });
    }
    if (url.origin === apiOrigin) {
      const request: ApiRequest = {
        url,
        method: init.method ?? "GET",
        headers,
        body: typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined,
      };
      requests.push(request);
      if (!access.has((headers.get("authorization") ?? "").replace(/^Bearer /, ""))) {
        return new Response(null, { status: 401 });
      }
      for (const route of routes) {
        const response = route(request);
        if (response) return response;
      }
      return Response.json({ error: `no route for ${request.method} ${url.pathname}` }, { status: 599 });
    }
    throw new Error(`unexpected request to ${url.href}`);
  };
  return {
    stub,
    tokenRequests,
    requests,
    refresh,
    consent(authorizationUrl: string) {
      const code = `code-${codes.size + minted + 1}`;
      codes.add(code);
      return { code, state: new URL(authorizationUrl).searchParams.get("state")! };
    },
    route(...next: Route[]) {
      routes = next;
    },
    expireAccess() {
      access.clear();
    },
  };
}

type Fake = ReturnType<typeof fakeCcb>;

function install(fake: Fake): void {
  vi.stubGlobal("fetch", vi.fn(fake.stub));
}

beforeEach(() => {
  installOwnedTransport();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function on(method: string, path: string, respond: (request: ApiRequest) => Response): Route {
  return (request) => (request.method === method && request.url.pathname === path ? respond(request) : undefined);
}

async function authorize(connector: Connector, ctx: () => ConnectorContext, fake: Fake): Promise<URL> {
  const started = await connector.startAuth!(ctx());
  expect(started.state).toBe("auth_required");
  const authorizationUrl = new URL(started.authorizationUrl!);
  const { code, state } = fake.consent(authorizationUrl.href);
  const callback = ctx();
  expect(await connector.verifyState!(state, callback)).toBe(true);
  await connector.finishAuth!(code, callback, new URLSearchParams({ code, state }));
  return authorizationUrl;
}

async function connected(overrides: Partial<CcbOptions> = {}) {
  const fake = fakeCcb(overrides.environment === "sandbox" ? SANDBOX_API : PROD_API);
  install(fake);
  const connector = connection(overrides);
  const registry = makeRegistry([connector]);
  const ctx = () => registry.contextFor("church", BASE);
  await authorize(connector, ctx, fake);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    connector.callTool(name, args, ctx()) as Promise<any>;
  return { fake, connector, registry, ctx, call };
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return classifyCallError(error);
  }
  throw new Error("expected the call to fail");
}

describe("ccb() construction", () => {
  it("INV-2 INV-11: refuses invalid deployment options and prevents writes with read scopes", async () => {
    for (const [_label, overrides, message] of [
      ["no environment", { environment: undefined }, /requires environment/],
      ["a malformed scope", { scopes: ["individuals"] }, /not a CCB scope/],
      ["an empty client secret from an unset variable", { clientSecret: "" }, /clientSecret to be a non-empty string/],
      ["an empty title", { title: "" }, /title.*non-empty string/],
      ["a blank title", { title: " " }, /title.*non-empty string/],
    ] as const) {
      expect(() => connection(overrides as Partial<CcbOptions>)).toThrow(message);
    }
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const connector = connection({ scopes: ["read:individuals"] });
    const ctx = makeRegistry([connector]).contextFor("church", BASE);
    expect(connector.staticTools!.some((tool) => tool.name === "ccb_api_write")).toBe(false);
    await expect(
      connector.callTool("ccb_api_write", { method: "PUT", path: "/individuals/42", body: {} }, ctx),
    ).rejects.toThrow(/Unknown tool/);
    await expect(
      connector.callTool("ccb_api_read", { method: "PUT", path: "/individuals/42", body: {} }, ctx),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(
      connector.callTool("get_individual", { individualId: 42, fields: ["unknown"] }, ctx),
    ).rejects.toMatchObject({ code: "invalid_args" });
  });
});

describe("ccb() consent URL", () => {
  it("asks System Auth for the read scopes at production, with no network request", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 599 }));
    vi.stubGlobal("fetch", fetchSpy);
    const connector = connection({ subdomain: "gracechurch" });
    const started = await connector.startAuth!(makeRegistry([connector]).contextFor("church", BASE));
    const url = new URL(started.authorizationUrl!);
    expect(`${url.origin}${url.pathname}`).toBe("https://oauth.ccbchurch.com/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "church-client",
      redirect_uri: `${BASE}/oauth/callback/church`,
      scope: CCB_READ_SCOPES.join(" "),
      subdomain: "gracechurch",
    });
    expect(url.searchParams.has("resource_owner_auth")).toBe(false);
    expect(url.href).not.toContain("church-secret");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("asks Identity Auth with resource_owner_auth at the sandbox host, per person", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 599 })),
    );
    const connector = connection({ mode: "identity", environment: "sandbox", access: "read-write" });
    const registry = makeRegistry([connector]);
    const key = await identityStorageKey({ namespace: "synthetic", id: "pastor" });
    const started = await connector.startAuth!(
      registry.scoped({ connectorIds: "all", principalKey: key }).contextFor("church", BASE),
    );
    const url = new URL(started.authorizationUrl!);
    expect(`${url.origin}${url.pathname}`).toBe("https://beta-oauth.ccbchurch.com/oauth/authorize");
    expect(url.searchParams.get("resource_owner_auth")).toBe("true");
    expect(url.searchParams.get("scope")).toBe([...CCB_READ_SCOPES, ...CCB_WRITE_SCOPES].join(" "));
  });
});

describe("ccb() OAuth end to end", () => {
  it("exchanges the code with CCB's Accept header and calls the sandbox API as a bearer", async () => {
    const { fake, call } = await connected({ environment: "sandbox" });
    const exchange = fake.tokenRequests.at(-1)!;
    expect(exchange.params.get("grant_type")).toBe("authorization_code");
    expect(exchange.params.get("redirect_uri")).toBe(`${BASE}/oauth/callback/church`);
    expect(exchange.headers.get("accept")).toBe(CCB_MEDIA_TYPE);
    expect(exchange.headers.get("authorization")).toBe(BASIC);

    fake.route(on("GET", "/me", () => json({ id: 7, name: "Ada Pastor" })));
    await call("get_me");
    const request = fake.requests.at(-1)!;
    expect(request.url.origin).toBe(SANDBOX_API);
    expect(request.headers.get("authorization")).toBe("Bearer access-1");
    expect(request.headers.get("accept")).toBe(CCB_MEDIA_TYPE);
  });
});

describe("ccb() reads", () => {
  const PERSON = {
    id: 42,
    family_id: 9,
    campus_id: 1,
    name: "Grace Hopper",
    first_name: "Grace",
    last_name: "Hopper",
    email: "grace@example.org",
    phone: { mobile: "555-0100", home: "", work: "" },
    active: true,
    images: { thumbnail: "https://cdn.example/t.png" },
    actions: { can_view_profile: { allowed: true } },
  };

  it("reads the last page from an empty x-next-page, then from x-total-pages, then from a short page", async () => {
    const { fake, call } = await connected();
    fake.route(on("GET", "/groups", () => json([{ id: 1, name: "Alpha" }], { "x-next-page": "", "x-total": "1" })));
    expect((await call("list_groups")).page).toEqual({ hasMore: false, total: 1 });
    fake.route(on("GET", "/groups", () => json([{ id: 1 }], { "x-page": "1", "x-total-pages": "2" })));
    const continued = (await call("list_groups")).page;
    expect(continued).toEqual({ hasMore: true, nextCursor: expect.any(String) });
    fake.route(on("GET", "/groups", () => json([{ id: 2 }], { "x-page": "2", "x-total-pages": "2" })));
    expect((await call("list_groups", { cursor: continued.nextCursor })).page).toEqual({ hasMore: false });
    expect(fake.requests.at(-1)!.url.searchParams.get("page")).toBe("2");
    await expect(call("list_groups", { limit: 50, cursor: continued.nextCursor })).rejects.toMatchObject({
      code: "invalid_args",
    });
    for (const args of [{ cursor: `${continued.nextCursor}x` }, { cursor: continued.nextCursor, name: "different" }]) {
      const before = fake.requests.length;
      await expect(call("list_groups", args)).rejects.toMatchObject({ code: "invalid_args" });
      expect(fake.requests).toHaveLength(before);
    }
    for (const limit of [0, 1, 24, 26, 101, 1.5, "25"]) {
      const n = fake.requests.length;
      await expect(call("list_groups", { limit })).rejects.toMatchObject({
        code: "invalid_args",
        message: "The limit must be one of 25, 50, 75, 100.",
      });
      expect(fake.requests).toHaveLength(n);
    }
    fake.route(on("GET", "/groups", () => json([{ id: 1 }])));
    expect((await call("list_groups")).page).toEqual({ hasMore: false });
    expect(fake.requests.at(-1)!.url.searchParams.get("per_page")).toBe("25");
  });

  it("INV-4 INV-5: fields, hatches and POST search preserve deployment privacy and permanent secret withholding", async () => {
    const individual = {
      ...PERSON,
      school_grade: "5",
      baptized_date: "2001-01-01",
      limited_access_user: false,
      created: "2020-01-01",
      modified: "2021-01-01",
      allergies: "peanuts",
      confirmed_no_allergies: false,
      giving_number: "G-17",
      envelope_user_id: 3,
      last_giving_date: "2026-09-01",
      date_anyone_run_giving_statement: "2026-01-02",
      family: { members: [{ id: 43, allergies: "shellfish" }] },
      custom_fields: [{ id: 1, value: { notes: "private nested value" } }],
    };
    const filterBody = { configuration: {}, filters: { name: { operator: "contains", value: "Rowan" } } };
    const attendance = { event_id: 12, occurrence: "20260927", prayer_requests: "private", notes: "leader notes" };
    const response = { id: 5, form_id: 2, payment: { method: "CREDIT_CARD", total: 2500 }, payment_status: "PAID" };
    const routes = [
      on("GET", "/individuals/42", () => json(individual)),
      on("GET", "/groups", () => json([{ id: 5, member_count: 12 }], { "x-next-page": "" })),
      on("GET", "/events/12/attendance/20260927", () => json(attendance)),
      on("GET", "/forms/2/responses", () => json([response], { "x-next-page": "" })),
      on("POST", "/search/individuals/results", () => json([individual], { "x-next-page": "" })),
      on("PUT", "/individuals/42", () => json(individual)),
      on("GET", "/events/12", () => json({ id: 12, guest_counts: { notes: "private nested value", children: 3 } })),
      on("GET", "/scheduling/categories/2/schedules", () =>
        json([{ id: 1, metrics: { notes: "private nested value", needed: 2 } }], { "x-next-page": "" }),
      ),
      on("GET", "/files/1", () =>
        json({ id: 1, file_name: "Public label", url: "https://cdn.example/private-download" }),
      ),
      on("GET", "/campuses", () =>
        json([
          {
            id: 1,
            name: "North",
            calendar_ical: "private-feed",
            payment_url: "private-payment",
            access_token: "unsent-token",
            refresh_token: "unsent-refresh",
          },
        ]),
      ),
    ];
    const reads: Array<[string, Record<string, unknown>]> = [
      ["get_individual", { individualId: 42 }],
      ["get_event", { eventId: 12 }],
      ["ccb_api_read", { path: "/scheduling/categories/2/schedules" }],
      ["get_individual", { individualId: 42, fields: ["id", "name"] }],
      ["get_event_attendance", { eventId: 12, occurrence: "2026-09-27" }],
      ["ccb_api_read", { path: "/forms/2/responses" }],
      ["ccb_api_read", { path: "/individuals/42" }],
      ["ccb_api_read", { path: "/events/12/attendance/20260927" }],
      ["search_records", { domain: "individuals", body: filterBody }],
      ["ccb_api_read", { method: "POST", path: "/search/individuals/results", body: filterBody }],
      ["ccb_api_write", { method: "PUT", path: "/individuals/42", body: { first_name: "Ada" } }],
    ];
    const secrets = ["peanuts", "shellfish", "G-17", "envelope", "giving", "statement", "private", "leader notes"];
    const dropped = await connected({ access: "read-write" });
    dropped.fake.route(...routes);
    for (const [tool, args] of reads) {
      const before = dropped.fake.requests.length;
      const text = JSON.stringify(await dropped.call(tool, args));
      if (args.body === filterBody) {
        expect(dropped.fake.requests).toHaveLength(before + 1);
        expect(dropped.fake.requests.at(-1)!.body).toEqual(filterBody);
      }
      for (const secret of [...secrets, "allerg", "CREDIT_CARD"])
        expect(text, `${tool} ${secret}`).not.toContain(secret);
    }
    expect(JSON.stringify(await dropped.call("ccb_api_read", { path: "/individuals/42" }))).toContain(
      '"name":"Grace Hopper"',
    );

    expect(await dropped.call("get_individual", { individualId: 42, fields: ["created"] })).toEqual({
      created: "2020-01-01",
    });
    expect((await dropped.call("list_groups", { fields: ["memberCount"] })).items).toEqual([{ memberCount: 12 }]);
    const emitted = await dropped.call("get_individual", { individualId: 42 });
    const individualSchema = dropped.connector.staticTools!.find((tool) => tool.name === "get_individual")!
      .outputSchema as any;
    expect(Object.keys(emitted).filter((key) => !Object.hasOwn(individualSchema.properties, key))).toEqual([]);
    for (const [method, path, body] of [
      ["POST", "/forms/2/responses", { individual_id: 42, answers: [{ question_id: 1, answer: "Yes" }] }],
      ["PUT", "/individuals/42/groups/5", { receive_sms: false }],
      ["PUT", "/individuals/42/privacy_settings", { listed: false }],
      ["POST", "/church/privacy_defaults", { default_listed: false }],
      ["PUT", "/messages/2", { body: "Updated message" }],
      ["POST", "/messages/2/comments", { body: "New comment" }],
      ["PUT", "/messages/2/comments/3", { body: "Updated comment" }],
      ["POST", "/scheduling/categories/2/notifications", { schedule_ids: [3], message: "Reminder", dry_run: true }],
      ["PUT", "/individuals/42/assignments", { status: "ACCEPTED" }],
      ["PUT", "/scheduling/families/9/assignments", { status: "DECLINED" }],
      ["PUT", "/individuals/42/groups/bulk", [{ groupId: 5, action: "REMOVE" }]],
      ["POST", "/search/save", { name: "Active adults", domain: "individuals" }],
      ["PUT", "/search/save/2", { name: "Renamed search" }],
    ] as const) {
      dropped.fake.route(on(method, path, () => json(response)));
      const before = dropped.fake.requests.length;
      const result = await dropped.call("ccb_api_write", { method, path, body });
      expect(result.status, path).toBe(200);
      expect(dropped.fake.requests, path).toHaveLength(before + 1);
      expect(dropped.fake.requests.at(-1)!.body, path).toEqual(body);
      expect(dropped.fake.requests.at(-1)!.headers.get("content-type"), path).toContain("application/json");
      expect(JSON.stringify(result), path).not.toContain("CREDIT_CARD");
      const unknownBody = Array.isArray(body)
        ? body.map((row) => ({ ...row, unknown_key: true }))
        : { ...body, unknown_key: true };
      const after = dropped.fake.requests.length;
      await expect(dropped.call("ccb_api_write", { method, path, body: unknownBody })).rejects.toMatchObject({
        code: "invalid_args",
      });
      expect(dropped.fake.requests, path).toHaveLength(after);
    }
    const beforeRefusal = dropped.fake.requests.length;
    await expect(
      dropped.call("ccb_api_write", {
        method: "PUT",
        path: "/individuals/42/groups/bulk",
        body: [{ groupId: 5, action: "ADD" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    for (const body of [
      { filters: { name: "[redacted]" } },
      { configuration: { columns: { name: "https://example.org/a?[redacted]" } } },
    ])
      await expect(dropped.call("search_records", { domain: "individuals", body })).rejects.toMatchObject({
        code: "invalid_args",
        message: expect.stringContaining("withheld"),
      });
    expect(dropped.fake.requests).toHaveLength(beforeRefusal);
    const beforeUpload = dropped.fake.requests.length;
    await expect(dropped.call("ccb_api_write", { method: "POST", path: "/files", body: {} })).rejects.toMatchObject({
      code: "invalid_args",
      message: expect.stringContaining("multipart/form-data"),
    });
    expect(dropped.fake.requests).toHaveLength(beforeUpload);

    const returned = await connected({ access: "read-write", sensitiveFields: "return" });
    returned.fake.route(...routes);
    expect((await returned.call("ccb_api_read", { path: "/individuals/42" })).data).toMatchObject({
      allergies: "peanuts",
      giving_number: "G-17",
    });
    expect(await returned.call("get_individual", { individualId: 42 })).toMatchObject({
      customFields: { "1": { notes: "private nested value" } },
    });
    expect(await returned.call("get_event", { eventId: 12 })).toMatchObject({
      guestCounts: { notes: "private nested value" },
    });
    expect((await returned.call("ccb_api_read", { path: "/scheduling/categories/2/schedules" })).data).toMatchObject({
      0: { metrics: { notes: "private nested value" } },
    });
    expect(JSON.stringify(await returned.call("ccb_api_read", { path: "/events/12/attendance/20260927" }))).toContain(
      "leader notes",
    );
    expect(() => connection({ sensitiveFields: "raw" as never })).toThrow(/sensitiveFields/);
    for (const target of [dropped, returned]) {
      expect(
        (await target.call("ccb_api_read", { path: "/files/1", fields: ["id", "file_name", "url"] })).data,
      ).toEqual({
        id: 1,
        file_name: "Public label",
        url: "[redacted]",
      });
      const safe = JSON.stringify(await target.call("ccb_api_read", { path: "/campuses" }));
      expect(safe).toContain("North");
      expect(safe).not.toMatch(/private-feed|private-payment|unsent-token|unsent-refresh/);
    }
  });
});

describe("ccb() event attendance totals", () => {
  const event = { id: 12, name: "Sunday service", attendance: { occurrence_has: true } };
  const summary = {
    event_id: 12,
    occurrence: "20260927",
    status: "MET",
    total_attendance: 140,
    visitors: 6,
    topic: "Hope",
    notes: "leader notes",
    prayer_requests: "private",
  };

  it("adds the occurrence's totals to get_event only when asked, and nothing else from the summary", async () => {
    const { fake, call } = await connected();
    fake.route(
      on("GET", "/events/12", () => json(event)),
      on("GET", "/events/12/attendance/20260927", () => json(summary)),
    );
    const args = { eventId: 12, occurrence: "2026-09-27" };
    expect(await call("get_event", { ...args, withAttendance: true })).toEqual({
      id: 12,
      name: "Sunday service",
      attendance: { status: "MET", totalAttendance: 140, visitors: 6 },
    });
    expect(fake.requests.map(({ url }) => `${url.pathname}${url.search}`)).toEqual([
      "/events/12?occurrence=20260927",
      "/events/12/attendance/20260927",
    ]);
    for (const withAttendance of [undefined, false])
      expect(await call("get_event", { ...args, withAttendance })).toEqual({ id: 12, name: "Sunday service" });
    expect(fake.requests).toHaveLength(4);
  });

  it("refuses totals without an occurrence before any request", async () => {
    const { fake, call } = await connected();
    expect(await failure(call("get_event", { eventId: 12, withAttendance: true }))).toMatchObject({
      code: "invalid_args",
      message: expect.stringContaining("occurrence"),
    });
    expect(fake.requests).toEqual([]);
  });

  it("charges the summary request to the call budget before sending it", async () => {
    for (const maxCalls of [1, 2]) {
      const { fake, registry } = await connected({
        callAdmission: { rules: [{ budget: { kind: "rolling-window", maxCalls, windowMs: 60_000 } }] },
      });
      fake.route(
        on("GET", "/events/12", () => json(event)),
        on("GET", "/events/12/attendance/20260927", () => json(summary)),
      );
      const result = await createMetaTools(registry, BASE).callTool({
        address: "church.get_event",
        args: { eventId: 12, occurrence: "20260927", withAttendance: true },
        resultMode: "value",
      });
      expect(registry.callAdmissionSnapshot()["church"]!.totals.admitted).toBe(maxCalls);
      expect(fake.requests.map(({ url }) => url.pathname)).toEqual(
        ["/events/12", "/events/12/attendance/20260927"].slice(0, maxCalls),
      );
      expect(result.isError === true).toBe(maxCalls === 1);
      expect(JSON.stringify(result)).toContain(maxCalls === 1 ? "rate_limited" : '"totalAttendance":140');
    }
  });

  it("fails rather than omitting totals the vendor refuses", async () => {
    const { fake, call } = await connected();
    fake.route(
      on("GET", "/events/12", () => json(event)),
      on("GET", "/events/12/attendance/20260927", () => json({}, {}, 403)),
    );
    expect(
      await failure(call("get_event", { eventId: 12, occurrence: "20260927", withAttendance: true })),
    ).toMatchObject({ code: "provider_permission_denied" });
  });
});

describe("ccb() typed failures (H11)", () => {
  async function failing(response: Response) {
    const { fake, call } = await connected();
    fake.route(on("GET", "/groups/5", () => response));
    return failure(call("get_group", { groupId: 5 }));
  }

  it("INV-5: error normalization cannot trim a private value before redaction", async () => {
    const value = `   ${"private-error-with-whitespace/".repeat(30)}`;
    const { fake, connector, ctx } = await connected();
    const context = ctx();
    context.requestScope = {};
    requestSentSecrets(context).arguments(
      { private: value },
      {
        type: "object",
        properties: { private: { type: "string", writeOnly: true } },
      },
    );
    fake.route(on("GET", "/groups/5", () => json({ message: value }, {}, 400)));
    const failed = await failure(Promise.resolve(connector.callTool("get_group", { groupId: 5 }, context)));
    expect(failed.message).toBe("CCB returned HTTP 400.");
  });

  it("reads CCB's stated wait from a 429 body without a Retry-After header", async () => {
    expect(await failing(json({ error: "Rate limit exceeded", retry_after: 3 }, {}, 429))).toMatchObject({
      code: "rate_limited",
      retryAfterMs: 3000,
    });
  });
});

describe("ccb() escape hatches (H14)", () => {
  it("sends ccb_api_read only beneath the API origin, never to /oauth", async () => {
    const { fake, call } = await connected();
    const before = fake.requests.length;
    for (const path of [
      "https://evil.example/steal",
      "/../../oauth/token",
      "/groups/../oauth/token",
      "/groups/..;/oauth/token",
      "/groups/%252e%252e/oauth/token",
      "/%252e%252e/oauth/token",
      "/%6Fauth/token",
      "/oauth/token",
      "/individuals?x=1",
    ]) {
      expect(await failure(call("ccb_api_read", { path })), path).toMatchObject({ code: "invalid_args" });
    }
    expect(await failure(call("search_records", { domain: "permission_individuals", body: {} }))).toMatchObject({
      code: "invalid_args",
    });
    expect(fake.requests.length).toBe(before);
    expect(fake.tokenRequests.filter((r) => r.params.get("grant_type") === "refresh_token")).toHaveLength(0);
  });

  it("INV-9: a 401 renews POST search and mutation grants for the next call without replay", async () => {
    const { fake, call } = await connected({ access: "read-write" });
    fake.route(
      on("POST", "/search/individuals/results", () => json([{ id: 1 }], { "x-next-page": "" })),
      on("POST", "/individuals/42/notes", () => json({ id: 3 })),
    );
    for (const [tool, args, path, result] of [
      ["search_records", { domain: "individuals", body: {} }, "/search/individuals/results", [{ id: 1 }]],
      [
        "ccb_api_write",
        { method: "POST", path: "/individuals/42/notes", body: { note: "Visited" } },
        "/individuals/42/notes",
        { id: 3 },
      ],
    ] as const) {
      fake.expireAccess();
      expect(await failure(call(tool, args))).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(fake.requests.filter((request) => request.url.pathname === path)).toHaveLength(1);
      expect((await call(tool, args))[tool === "search_records" ? "items" : "data"]).toEqual(result);
      expect(fake.requests.filter((request) => request.url.pathname === path)).toHaveLength(2);
    }
    for (const [tool, args, method, path, code] of [
      ["get_group", { groupId: 5 }, "GET", "/groups/5", "connector_call_failed"],
      [
        "search_records",
        { domain: "individuals", body: {} },
        "POST",
        "/search/individuals/results",
        "downstream_oauth_required",
      ],
      [
        "ccb_api_write",
        { method: "POST", path: "/individuals/42/notes", body: {} },
        "POST",
        "/individuals/42/notes",
        "downstream_oauth_required",
      ],
    ] as const)
      for (const bytes of [2 * 1024 * 1024, 9 * 1024 * 1024])
        for (const declared of [true, false]) {
          fake.route(
            on(method, path, () =>
              declared
                ? new Response(null, { status: 401, headers: { "content-length": String(bytes) } })
                : new Response(new Uint8Array(bytes), { status: 401 }),
            ),
          );
          const before = fake.tokenRequests.length;
          expect(await failure(call(tool, args))).toMatchObject({
            code,
            message:
              method === "GET"
                ? "The OAuth challenge exceeded its response ceiling."
                : 'Connector "church"\'s API answered this write with HTTP 401. Renewing the credential failed (connector_call_failed), and the write was not sent again, so whether it took effect is unknown: check the target before repeating it.',
            retryable: false,
          });
          expect(fake.tokenRequests).toHaveLength(before);
        }
  });
});

describe("ccb() instance isolation", () => {
  it("keeps two connections' grants and hosts apart", async () => {
    const fake = fakeCcb(PROD_API);
    install(fake);
    const church = ccb("ccb_church", OPTIONS);
    const sandbox = ccb("ccb_sandbox", { ...OPTIONS, environment: "sandbox" });
    const registry = makeRegistry([church, sandbox]);
    await authorize(church, () => registry.contextFor("ccb_church", BASE), fake);
    expect((await church.status!(registry.contextFor("ccb_church", BASE))).state).toBe("ok");
    expect((await sandbox.status!(registry.contextFor("ccb_sandbox", BASE))).state).toBe("auth_required");
    const started = await sandbox.startAuth!(registry.contextFor("ccb_sandbox", BASE));
    expect(new URL(started.authorizationUrl!).origin).toBe("https://beta-oauth.ccbchurch.com");
  });

  it("keeps Identity Auth grants personal to each signed-in person", async () => {
    const fake = fakeCcb(PROD_API);
    install(fake);
    const connector = connection({ mode: "identity" });
    const registry = makeRegistry([connector]);
    const [pastor, deacon] = await Promise.all(
      ["pastor", "deacon"].map((id) => identityStorageKey({ namespace: "synthetic", id })),
    );
    const as = (principalKey: string) => () =>
      registry.scoped({ connectorIds: "all", principalKey }).contextFor("church", BASE);
    await authorize(connector, as(pastor!), fake);
    expect((await connector.status!(as(pastor!)())).state).toBe("ok");
    expect((await connector.status!(as(deacon!)())).state).toBe("auth_required");
  });
});

describe("ccb() OAuth outcome observations", () => {
  it.each([true, false])("records initial and replay outcomes (refresh available: %s)", async (canRefresh) => {
    const { fake, connector, ctx, call } = await connected();
    const stored = async () => JSON.parse((await ctx().storage.get(oauthGrantKeys.grant))!);
    fake.route(on("GET", "/groups/5", () => json({ id: 5, name: "Group" })));
    await call("get_group", { groupId: 5 });
    let grant = await stored();
    expect(grant.observation).toEqual({ revision: grant.tokenRevision, outcome: "accepted" });
    fake.expireAccess();
    await call("get_group", { groupId: 5 });
    const renewed = await stored();
    expect(renewed.tokenRevision).toBe(grant.tokenRevision + 1);
    expect(renewed.observation).toEqual({ revision: renewed.tokenRevision, outcome: "accepted" });
    if (!canRefresh) fake.refresh.clear();
    fake.route(on("GET", "/groups/5", () => new Response(null, { status: 401 })));
    await expect(call("get_group", { groupId: 5 })).rejects.toBeDefined();
    grant = await stored();
    expect(grant.tokenRevision).toBe(renewed.tokenRevision + (canRefresh ? 1 : 0));
    expect(grant.observation).toEqual({ revision: grant.tokenRevision, outcome: "refused" });
    expect((await connector.status!(ctx())).state).toBe("auth_required");
  });
});

it.each(["initial", "replay"])(
  "INV-6: records an oversized declared 401 on the %s attempt without reading its body",
  async (attempt) => {
    const { fake, connector, ctx, call } = await connected();
    const read = vi.fn();
    const cancel = vi.fn();
    const before = JSON.parse((await ctx().storage.get(oauthGrantKeys.grant))!);
    let requests = 0;
    fake.route(
      on("GET", "/groups/5", () => {
        requests++;
        if (attempt === "replay" && requests === 1) return new Response(null, { status: 401 });
        return new Response(new ReadableStream({ pull: read, cancel }, { highWaterMark: 0 }), {
          status: 401,
          headers: { "content-length": String(2 * 1024 * 1024), "x-provider-detail": "private-oversized-error" },
        });
      }),
    );
    await expect(call("get_group", { groupId: 5 })).rejects.toBeDefined();
    expect(requests).toBe(attempt === "initial" ? 1 : 2);
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    const raw = (await ctx().storage.get(oauthGrantKeys.grant))!;
    const grant = JSON.parse(raw);
    expect(grant.tokenRevision).toBe(before.tokenRevision + (attempt === "replay" ? 1 : 0));
    expect(grant.observation).toEqual({ revision: grant.tokenRevision, outcome: "refused" });
    expect(raw).not.toContain("private-oversized-error");
    expect((await connector.status!(ctx())).state).toBe("auth_required");
  },
);
