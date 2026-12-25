import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectorContext } from "../../../test/fixtures/misc.js";
import { makeRegistry, TEST_VAULT_KEY } from "../../../test/helpers.js";
import { attachCallClassification } from "../../call-classification.js";
import { CredentialVault } from "../../credentials.js";
import { ConnectorCallError } from "../../errors.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";
import { createMetaTools } from "../../meta-tools.js";
import { memoryStorage } from "../../storage/memory.js";
import { requestSentSecrets } from "../../sent-secrets.js";
import type { ConnectorContext } from "../../types.js";

import { manifest } from "../../http/vendor.js";
import { CloudflareApi, cloudflareIndex } from "./api.js";
import { CLOUDFLARE_API_BASE, cloudflare } from "./index.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OTHER_ACCOUNT = "ffffffffffffffffffffffffffffffff";
const ZONE = "023e105f4ecef8ad9ca31a8372d0c353";
const OTHER_ZONE = "aaaaaaaabbbbbbbbccccccccdddddddd";
const TOKEN = {
  purpose: "Production DNS and Workers",
  auth: { type: "apiToken" },
} as const;
const GLOBAL = {
  purpose: "Legacy estate",
  auth: { type: "globalApiKey" },
  pin: { accountIds: [ACCOUNT] },
} as const;

interface Sent {
  url: URL;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
}

describe("cloudflare() over a key", () => {
  let sent: Sent[];
  let respond: (request: Sent) => Response;
  const realFetch = globalThis.fetch;

  const envelope = (result: unknown, extra: Record<string, unknown> = {}) =>
    Response.json({
      success: true,
      errors: [],
      messages: [],
      result,
      ...extra,
    });

  beforeEach(() => {
    sent = [];
    installOwnedTransport();
    respond = () => envelope([]);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request: Sent = {
        url: new URL(String(input)),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: init?.body,
      };
      sent.push(request);
      return respond(request);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const token = (value = "cf-token-123"): ConnectorContext => ({
    ...connectorContext(),
    credential: { get: async () => value, getAll: async () => ({ value }) },
  });
  const globalKey = (): ConnectorContext => ({
    ...connectorContext(),
    credential: {
      get: async (field?: string) => (field === "email" ? "ops@example.com" : field === "apiKey" ? "gk-1" : null),
      getAll: async () => ({ email: "ops@example.com", apiKey: "gk-1" }),
    },
  });

  async function refusal(promise: Promise<unknown>): Promise<ConnectorCallError> {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConnectorCallError);
    return error as ConnectorCallError;
  }

  it("INV-4 INV-9: a zone ownership preflight cannot perform the resource write or widen the pin", async () => {
    for (const status of [503, 429]) {
      sent = [];
      const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } });
      respond = (request) =>
        request.url.pathname === `/client/v4/zones/${ZONE}` && status !== 503
          ? envelope({ id: ZONE, account: { id: ACCOUNT } })
          : Response.json({ success: false, errors: [] }, { status });
      const ctx = token();
      attachCallClassification(ctx, "write");
      const error = await refusal(
        connector.callTool(
          "cloudflare_api_write",
          {
            method: "PATCH",
            path: `/zones/${ZONE}/dns_records/r1`,
            body: { ttl: 300 },
          },
          ctx,
        ),
      );
      expect(sent).toHaveLength(status === 503 ? 1 : 2);
      expect(error).toMatchObject({
        code: status === 503 ? "unavailable" : "rate_limited",
        retryable: true,
        writeOutcome: undefined,
      });
    }

    const calls: Array<[string, Record<string, unknown>, string, string]> = [
      [
        "cloudflare_api_write",
        { method: "PATCH", path: `/zones/${ZONE}/dns_records/r1`, body: { ttl: 300 } },
        "PATCH",
        `/zones/${ZONE}/dns_records/r1`,
      ],
      [
        "cloudflare_api_upload",
        {
          method: "POST",
          path: `/zones/${ZONE}/dns_records/import`,
          textBody: "a. 1 IN A 192.0.2.1",
          contentType: "text/plain",
        },
        "POST",
        `/zones/${ZONE}/dns_records/import`,
      ],
      ["cloudflare_api_read", { path: `/zones/${ZONE}/dns_records` }, "GET", `/zones/${ZONE}/dns_records`],
      ["graphql_query", { query: `{ viewer { zones(filter: {zoneTag: "${ZONE}"}) { id } } }` }, "POST", "/graphql"],
    ];
    const cases: Array<[string, () => Response, boolean]> = [
      ["bare account is not ownership proof", () => Response.json({ id: ZONE, account: { id: ACCOUNT } }), false],
      [
        "in-band failure without an owner",
        () => envelope(null, { success: false, errors: [{ code: 10000, message: "Refused." }] }),
        false,
      ],
      [
        "in-band auth failure without an owner",
        () => envelope(null, { success: false, errors: [{ code: 6003, message: "Refused." }] }),
        false,
      ],
      [
        "in-band failure with a pinned result owner",
        () => envelope({ id: ZONE, account: { id: ACCOUNT } }, { success: false }),
        true,
      ],
      [
        "chunked oversized ownership body",
        () => {
          const chunk = new Uint8Array(1024 * 1024).fill(0x20);
          let chunks = 0;
          return new Response(
            new ReadableStream({
              pull(controller) {
                if (chunks++ === 9) controller.close();
                else controller.enqueue(chunk);
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
        false,
      ],
    ];
    for (const [tool, args, method, path] of calls) {
      for (const [name, ownership, admitted] of cases) {
        sent = [];
        const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } });
        respond = (request) => (request.url.pathname === `/client/v4/zones/${ZONE}` ? ownership() : envelope([]));
        const ctx = token();
        if (tool === "cloudflare_api_write" || tool === "cloudflare_api_upload") attachCallClassification(ctx, "write");
        const call = connector.callTool(tool, args, ctx);
        if (admitted) await call;
        else
          expect(await refusal(call), `${tool}: ${name}`).toMatchObject({
            code: "provider_permission_denied",
            retryable: false,
            writeOutcome: undefined,
          });
        expect(
          sent.map((request) => [request.method, request.url.pathname]),
          `${tool}: ${name}`,
        ).toEqual([["GET", `/client/v4/zones/${ZONE}`], ...(admitted ? [[method, `/client/v4${path}`]] : [])]);
      }
    }
  });

  it("INV-11: requires a pin or unpinned: true for a Global API Key and refuses malformed pins", () => {
    const document = manifest(CloudflareApi);
    const operations = Object.entries(document.paths)
      .flatMap(([path, item]) =>
        Object.entries(item)
          .filter(([method]) => ["get", "head", "post", "put", "patch", "delete"].includes(method))
          .map(([method, endpoint]) => {
            const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]).sort();
            expect(
              (endpoint as { parameters?: Array<{ in: string; name: string }> }).parameters
                ?.filter((p) => p.in === "path")
                .map((p) => p.name)
                .sort() ?? [],
            ).toEqual(names);
            return `${method.toUpperCase()} ${path}`;
          }),
      )
      .sort();
    expect(operations).toEqual([...cloudflareIndex.ops.map((op) => `${op.method} ${op.path}`), "POST /graphql"].sort());

    expect(() => cloudflare("cf", { purpose: "Ops", auth: { type: "globalApiKey" } })).toThrow(
      'cloudflare("cf") requires pin: { accountIds, zoneIds } with globalApiKey auth, or unpinned: true',
    );
    expect(() => cloudflare("cf", { ...GLOBAL, unpinned: true })).toThrow("takes pin or unpinned: true, not both");
    expect(() =>
      cloudflare("cf", {
        purpose: "Ops",
        auth: { type: "globalApiKey" },
        unpinned: false,
      } as never),
    ).toThrow("unpinned to be true");
    expect(() =>
      cloudflare("cf", {
        purpose: "Ops",
        auth: { type: "globalApiKey" },
        unpinned: true,
      }),
    ).not.toThrow();
    expect(() => cloudflare("cf", { ...TOKEN, pin: {} })).toThrow("pin names accountIds, zoneIds, or both");
    expect(() => cloudflare("cf", { ...TOKEN, pin: { zoneIds: [] } })).toThrow("pin.zoneIds to be a non-empty list");
    expect(() =>
      cloudflare("cf", {
        ...TOKEN,
        pin: { accountIds: [ACCOUNT] },
        accountId: OTHER_ACCOUNT,
      }),
    ).toThrow("outside its pin");
    expect(() => cloudflare("cf", { ...TOKEN, zoneId: "a/b" })).toThrow("zoneId to be a Cloudflare id");
    expect(() => cloudflare("cf", { ...TOKEN, maxConcurrency: 0 })).toThrow(
      /maxConcurrency (must|to) be a positive integer/,
    );
    expect(() => cloudflare("cf", { ...TOKEN, purpose: " " })).toThrow("a non-empty purpose");
  });

  it("INV-1: keeps SQL, AI runs, and ordinary POSTs out of the read tool and sends SQL as text", async () => {
    const connector = cloudflare("cf", TOKEN);
    for (const path of [
      `/zones/${ZONE}/purge_cache`,
      `/accounts/${ACCOUNT}/d1/database/db1/query`,
      `/accounts/${ACCOUNT}/ai/run/@cf/meta/llama`.replace("@cf/meta/llama", "%40cf"),
    ]) {
      const error = await refusal(
        connector.callTool("cloudflare_api_read", { method: "POST", path, body: {} }, token()),
      );
      expect(error.message, path).toContain("cloudflare_api_write");
    }
    expect(sent).toEqual([]);
    respond = () => Response.json({ meta: [], data: [{ count: 3 }] });
    await connector.callTool(
      "cloudflare_api_read",
      {
        method: "POST",
        path: `/accounts/${ACCOUNT}/analytics_engine/sql`,
        body: "SELECT count() FROM events",
      },
      token(),
    );
    expect(sent[0]).toMatchObject({
      method: "POST",
      body: "SELECT count() FROM events",
    });
    expect(sent[0]!.headers.get("content-type")).toBe("text/plain");
  });

  it("offers no continuation for a cursor that value safety had to change", async () => {
    const connector = cloudflare("cf", TOKEN);
    const path = `/accounts/${ACCOUNT}/storage/kv/namespaces/n1/keys`;
    const page = async (cursor: string) => {
      respond = () => envelope([{ name: "k" }], { result_info: { count: 1, cursor } });
      return ((await connector.callTool("cloudflare_api_read", { path }, token())) as any).page;
    };
    expect(await page("next-1")).toHaveProperty("nextCursor");
    expect(await page("https://f.example/a?token=PRIVATE")).not.toHaveProperty("nextCursor");
  });

  it("refuses a zero id where the pin declares an exclusive minimum of 0 before sending", async () => {
    const connector = cloudflare("cf", TOKEN);
    const path = (queryId: number) =>
      `/accounts/${ACCOUNT}/cloudforce-one/v2/brand-protection/queries/${queryId}/matches/7/dismiss`;
    const zero = await refusal(connector.callTool("cloudflare_api_write", { method: "POST", path: path(0) }, token()));
    expect(zero.message).toContain("query_id must be at least 1");
    expect(sent).toHaveLength(0);
  });

  it("maps Cloudflare's own error codes and chains, not only the HTTP status, and reads 10000 on a 400 as an argument problem", async () => {
    const connector = cloudflare("cf", TOKEN);
    const deep = Array.from({ length: 20 }).reduce<Record<string, unknown>>(
      (entry) => ({ code: 1004, message: "DNS Validation Error", error_chain: [entry] }),
      { code: 9005, message: "Content bad" },
    );
    const cases: Array<[number, unknown, Record<string, string>, string, string]> = [
      [
        400,
        {
          success: false,
          errors: [{ code: 9106, message: "Missing X-Auth-Key" }],
        },
        {},
        "auth_required",
        "verify_credential",
      ],
      [
        400,
        { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
        {},
        "invalid_args",
        "10000: Authentication error",
      ],
      [
        400,
        {
          success: false,
          errors: [
            {
              code: 1004,
              message: "DNS Validation Error",
              error_chain: [{ code: 9005, message: "Content bad" }],
            },
          ],
        },
        {},
        "invalid_args",
        "9005: Content bad",
      ],
      [
        200,
        {
          success: false,
          errors: [{ code: 1000, message: "Odd" }],
          result: null,
        },
        {},
        "invalid_args",
        "1000: Odd",
      ],
      [400, { success: false, errors: [deep] }, {}, "invalid_args", "1004: DNS Validation Error"],
      [
        400,
        {
          success: false,
          errors: [
            {
              code: 1004,
              message: "DNS Validation Error",
              error_chain: [null, 1, { code: 9005, message: "Content bad" }],
            },
          ],
        },
        {},
        "invalid_args",
        "9005: Content bad",
      ],
    ];
    for (const [status, body, headers, code, message] of cases) {
      respond = () => Response.json(body, { status, headers });
      const failure = await refusal(connector.callTool("cloudflare_api_read", { path: `/zones/${ZONE}` }, token()));
      expect(failure.code, `${status}`).toBe(code);
      expect(failure.message).toContain(message);
    }
    for (const status of [200, 400]) {
      const ctx = { ...token(), requestScope: {} };
      requestSentSecrets(ctx).arguments(
        { private: "6003" },
        { type: "object", properties: { private: { type: "string", writeOnly: true } } },
      );
      respond = () =>
        Response.json({ success: false, errors: [{ code: 6003, message: "Private echo: 6003" }] }, { status });
      const failure = await refusal(connector.callTool("cloudflare_api_read", { path: `/zones/${ZONE}` }, ctx));
      expect(failure.code, `${status}`).toBe("auth_required");
      expect(failure.message).not.toContain("6003");
    }
    respond = () =>
      Response.json(
        { success: false, errors: [{ code: 9106, message: "Invalid key", error_chain: [deep] }] },
        { status: 400 },
      );
    await expect(
      cloudflare("cf", GLOBAL).testCredentials!({ email: "ops@example.com", apiKey: "gk-1" }, globalKey()),
    ).resolves.toMatchObject({ ok: false });
  });

  it("tests a user token, then an account token under its account", async () => {
    const connector = cloudflare("cf", { ...TOKEN, accountId: ACCOUNT });
    respond = () => envelope({ id: "t1", status: "active" });
    expect(await connector.testCredential!(" cf-token ", connectorContext())).toEqual({
      ok: true,
      message: "Token verified: active.",
    });
    expect(sent[0]!.url.pathname).toBe("/client/v4/user/tokens/verify");
    expect(sent[0]!.headers.get("authorization")).toBe("Bearer cf-token");
    respond = (request) =>
      request.url.pathname.startsWith("/client/v4/user/")
        ? Response.json(
            {
              success: false,
              errors: [{ code: 1000, message: "Invalid API Token" }],
            },
            { status: 401 },
          )
        : envelope({ id: "t2", status: "active" });
    expect(await connector.testCredential!("cf-token", connectorContext())).toEqual({
      ok: true,
      message: `Token verified: active (account token for ${ACCOUNT}).`,
    });
    expect(sent[2]!.url.pathname).toBe(`/client/v4/accounts/${ACCOUNT}/tokens/verify`);
    respond = () =>
      Response.json(
        {
          success: false,
          errors: [{ code: 1000, message: "Invalid API Token" }],
        },
        { status: 401 },
      );
    const rejected = await cloudflare("cf", TOKEN).testCredential!("bad", connectorContext());
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toContain("Cloudflare error code 1000.");
  });

  it("refuses Global API Key writes to the user and memberships", async () => {
    const connector = cloudflare("legacy", {
      purpose: "Legacy",
      auth: { type: "globalApiKey" },
      unpinned: true,
    });
    for (const [method, path] of [
      ["PATCH", "/user"],
      ["DELETE", "/memberships/m1"],
      ["PUT", "/memberships/m1"],
    ] as const) {
      const error = await refusal(connector.callTool("cloudflare_api_write", { method, path, body: {} }, globalKey()));
      expect(error.message, `${method} ${path}`).toContain("never writes user-level settings or memberships");
    }
    expect(sent).toEqual([]);
  });

  describe("INV-4: a pin no argument can widen", () => {
    const pinned = () =>
      cloudflare("cf", {
        ...TOKEN,
        pin: { accountIds: [ACCOUNT], zoneIds: [ZONE] },
      });

    it("refuses paths, query, and body ids outside the pin, in every spelling, before sending", async () => {
      const connector = pinned();
      const attempts: Array<[string, Record<string, unknown>]> = [
        ["cloudflare_api_read", { path: `/accounts/${OTHER_ACCOUNT}/workers/scripts` }],
        ["cloudflare_api_read", { path: `/accounts/${OTHER_ACCOUNT.toUpperCase()}/workers/scripts` }],
        ["cloudflare_api_read", { path: `/accounts/%66${OTHER_ACCOUNT.slice(1)}/workers/scripts` }],
        ["cloudflare_api_read", { path: "/zones", query: { "account.id": OTHER_ACCOUNT } }],
        [
          "cloudflare_api_write",
          {
            method: "POST",
            path: "/zones",
            body: { name: "evil.example", account: { id: OTHER_ACCOUNT } },
          },
        ],
        ["cloudflare_api_read", { path: "/organizations/o1/accounts" }],
        [
          "cloudflare_api_read",
          {
            method: "POST",
            path: "/analytics/sql",
            body: { query: "SELECT 1" },
          },
        ],
        ["list_zones", { accountId: OTHER_ACCOUNT }],
      ];
      for (const [tool, args] of attempts) {
        const error = await refusal(connector.callTool(tool, args, token()));
        expect(["provider_permission_denied", "invalid_args"], JSON.stringify(args)).toContain(error.code);
      }
      expect(sent).toEqual([]);
    });

    it("admits a zone of a pinned account after one ownership read, and refuses another account's zone", async () => {
      const connector = cloudflare("cf", {
        ...TOKEN,
        pin: { accountIds: [ACCOUNT] },
      });
      respond = (request) => {
        if (request.url.pathname === `/client/v4/zones/${OTHER_ZONE}`) {
          return envelope({ id: OTHER_ZONE, account: { id: ACCOUNT } });
        }
        if (request.url.pathname === `/client/v4/zones/${ZONE}`)
          return envelope({ id: ZONE, account: { id: OTHER_ACCOUNT } });
        return envelope([]);
      };
      await connector.callTool("cloudflare_api_read", { path: `/zones/${OTHER_ZONE}/dns_records` }, token());
      await connector.callTool("cloudflare_api_read", { path: `/zones/${OTHER_ZONE}/dns_records` }, token());
      expect(sent.map((request) => request.url.pathname)).toEqual([
        `/client/v4/zones/${OTHER_ZONE}`,
        `/client/v4/zones/${OTHER_ZONE}/dns_records`,
        `/client/v4/zones/${OTHER_ZONE}/dns_records`,
      ]);
      const error = await refusal(
        connector.callTool(
          "cloudflare_api_write",
          { method: "DELETE", path: `/zones/${ZONE}/dns_records/r1` },
          token(),
        ),
      );
      expect(error.code).toBe("provider_permission_denied");
      expect(sent.filter((request) => request.method === "DELETE")).toEqual([]);
    });

    async function admittedConnector(maxCalls: number) {
      const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] }, maxConcurrency: 1 });
      connector.callAdmission = {
        rules: [
          { maxConcurrency: 1, maxQueueSize: 0, budget: { kind: "rolling-window", maxCalls, windowMs: 300_000 } },
        ],
      };
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.setAll("cf", { value: "cf-token-123" }, "operator");
      const registry = makeRegistry([connector], { storage, credentialVault: vault });
      respond = (request) =>
        request.url.pathname.endsWith("/dns_records")
          ? envelope([])
          : envelope({ id: request.url.pathname.split("/").pop(), account: { id: ACCOUNT } });
      const tools = createMetaTools(registry, "https://connecta.test");
      const read = (zone: string) =>
        tools.callTool({
          address: "cf.cloudflare_api_read",
          args: { path: `/zones/${zone}/dns_records` },
          resultMode: "value",
        });
      return { connector, registry, read, tools };
    }

    it("INV-4: charges ownership reads to registry admission with one concurrency permit and reuses cached ownership", async () => {
      const { registry, read } = await admittedConnector(3);
      expect((await read(ZONE)).isError).not.toBe(true);
      expect((await read(ZONE)).isError).not.toBe(true);
      expect(sent.map((request) => request.url.pathname)).toEqual([
        `/client/v4/zones/${ZONE}`,
        `/client/v4/zones/${ZONE}/dns_records`,
        `/client/v4/zones/${ZONE}/dns_records`,
      ]);
      expect(registry.callAdmissionSnapshot()["cf"]).toMatchObject({
        active: 0,
        queued: 0,
        totals: { admitted: 3, queued: 0, rejected: 0 },
      });
      expect((await read(OTHER_ZONE)).isError).toBe(true);
      expect(sent).toHaveLength(3);
    });

    it("filters account and zone lists to the pin, in the generic and named tools", async () => {
      const connector = pinned();
      respond = () =>
        envelope(
          [
            { id: ZONE, name: "mine.example", account: { id: ACCOUNT } },
            {
              id: OTHER_ZONE,
              name: "theirs.example",
              account: { id: OTHER_ACCOUNT },
            },
          ],
          { result_info: { page: 1, per_page: 20, count: 2, total_pages: 1 } },
        );
      expect(((await connector.callTool("list_zones", {}, token())) as any).items.map((zone: any) => zone.id)).toEqual([
        ZONE,
      ]);
      expect(
        ((await connector.callTool("cloudflare_api_read", { path: "/zones" }, token())) as any).data.result,
      ).toHaveLength(1);
      const listContext = token();
      for (const path of ["/zones", "/accounts", "/memberships"]) {
        const rows =
          path === "/zones"
            ? [
                { id: ZONE, account: { id: ACCOUNT } },
                { id: OTHER_ZONE, account: { id: OTHER_ACCOUNT } },
              ]
            : path === "/accounts"
              ? [{ id: ACCOUNT }, { id: OTHER_ACCOUNT }]
              : [
                  { id: "m1", account: { id: ACCOUNT } },
                  { id: "m2", account: { id: OTHER_ACCOUNT } },
                ];
        for (const totalPages of [undefined, 29]) {
          respond = () =>
            envelope(rows, {
              result_info: {
                page: 1,
                per_page: 2,
                count: 2,
                total_count: 57,
                ...(totalPages === undefined ? {} : { total_pages: totalPages }),
                estate_total: 99,
              },
            });
          const filtered = (await connector.callTool("cloudflare_api_read", { path }, listContext)) as any;
          expect(filtered.data.result).toHaveLength(1);
          expect(filtered.data.result_info).toEqual({ page: 1, per_page: 2, count: 1, total_pages: 29 });
          expect(filtered.data.result_info).not.toHaveProperty("total_count");
          if (path !== "/memberships")
            expect(filtered.page).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });
          if (path === "/zones" && totalPages === undefined) {
            respond = () => envelope(rows, { result_info: { page: 2, per_page: 2, count: 2, total_count: 57 } });
            const continued = (await connector.callTool(
              "cloudflare_api_read",
              { path, query: { page: filtered.page.nextCursor } },
              listContext,
            )) as any;
            expect(continued.data.result_info).toEqual({ page: 2, per_page: 2, count: 1, total_pages: 29 });
            expect(continued.page.hasMore).toBe(true);
          }
        }
        respond = () => envelope(rows, { result_info: { page: 1, per_page: 2, count: 2, total_count: "57" } });
        await expect(connector.callTool("cloudflare_api_read", { path }, listContext)).rejects.toMatchObject({
          code: "connector_call_failed",
          retryable: false,
        });
      }
      respond = () =>
        envelope([
          { id: ACCOUNT, name: "Mine" },
          { id: OTHER_ACCOUNT, name: "Theirs" },
        ]);
      expect(await connector.callTool("list_accounts", {}, token())).toEqual({
        items: [{ id: ACCOUNT, name: "Mine", type: null }],
        page: { hasMore: false },
      });
      for (const [query, method, path] of [
        ["DNS records", "GET", "/zones/{zone_id}/dns_records"],
        ["list DNS records", "GET", "/zones/{zone_id}/dns_records"],
        ["set DNS TTL", "PATCH", "/zones/{zone_id}/dns_records/{dns_record_id}"],
        ["update DNS record", "PATCH", "/zones/{zone_id}/dns_records/{dns_record_id}"],
        ["purge cache URL", "POST", "/zones/{zone_id}/purge_cache"],
        ["purge URL", "POST", "/zones/{zone_id}/purge_cache"],
        ["clear cache for a file", "POST", "/zones/{zone_id}/purge_cache"],
        ["Workers scripts", "GET", "/accounts/{account_id}/workers/scripts"],
        ["deploy Worker script", "PUT", "/accounts/{account_id}/workers/scripts/{script_name}"],
        ["deploy a Worker", "PUT", "/accounts/{account_id}/workers/scripts/{script_name}"],
        ["R2 buckets", "GET", "/accounts/{account_id}/r2/buckets"],
        ["R2 objects", "GET", "/accounts/{account_id}/r2/buckets/{bucket_name}/objects"],
        ["KV keys", "GET", "/accounts/{account_id}/storage/kv/namespaces/{namespace_id}/keys"],
        ["zones", "GET", "/zones"],
        ["zone details", "GET", "/zones/{zone_id}"],
      ] as const) {
        for (const filter of [undefined, method]) {
          const result = (await connector.callTool(
            "cloudflare_api_search",
            { query, ...(filter ? { method: filter } : {}) },
            token(),
          )) as any;
          expect(JSON.stringify(result).length).toBeLessThanOrEqual(16384);
          expect(
            result.operations.slice(0, 2).some((op: any) => op.method === method && op.path === path),
            query,
          ).toBe(true);
        }
      }

      respond = () => envelope(null);
      await expect(connector.callTool("list_zones", {}, token())).rejects.toMatchObject({
        code: "connector_call_failed",
        retryable: false,
      });
      const raw = cloudflare("raw", TOKEN);
      respond = () => Response.json({ items: [], pagination: { cursor: "vendor-next" } });
      const mixed = (await raw.callTool(
        "cloudflare_api_read",
        { path: `/accounts/${ACCOUNT}/cloudforce-one/events/indicators`, query: { cursor: "vendor-previous" } },
        token(),
      )) as any;
      expect(mixed).not.toHaveProperty("page");
      expect(mixed.data.pagination.cursor).toBe("vendor-next");
      expect(sent.at(-1)!.url.searchParams.get("cursor")).toBe("vendor-previous");
      const scoped = cloudflare("bounded", { ...TOKEN, zoneId: ZONE, pin: { zoneIds: [ZONE] } });
      const ctx = token();
      for (const [tool, extra] of [
        ["cloudflare_api_read", {}],
        ["cloudflare_api_write", { method: "PATCH", body: { ttl: 300 } }],
      ] as const) {
        sent = [];
        const path = `/zones/{zone_id}/dns_records${tool.endsWith("write") ? "/r1" : ""}`;
        const error = await refusal(scoped.callTool(tool, { path, ...extra, fields: ["id"] }, ctx));
        expect(error).toMatchObject({ code: "invalid_args" });
        expect(error.message).toContain("result[].id");
        expect(sent).toHaveLength(0);
      }
      for (const query of [
        { per_page: 0 },
        { per_page: 5000001 },
        { per_page: 1.5 },
        { per_page: "abc" },
        { page: 1 },
        { page: "1" },
        { page: 2 },
      ]) {
        sent = [];
        const error = await refusal(
          scoped.callTool("cloudflare_api_read", { path: `/zones/${ZONE}/dns_records`, query }, ctx),
        );
        expect(error.code).toBe("invalid_args");
        if ("page" in query) {
          expect(error.message).toContain("Omit page on the first call");
          expect(error.message).toContain("cursor in query.page");
        }
        expect(sent).toHaveLength(0);
      }
      sent = [];
      const rawCursor = await refusal(
        connector.callTool(
          "cloudflare_api_read",
          {
            path: `/accounts/${ACCOUNT}/storage/kv/namespaces/n1/keys`,
            query: { cursor: "vendor-raw-next" },
          },
          ctx,
        ),
      );
      expect(rawCursor.message).toContain("Pass page.nextCursor as cursor");
      expect(sent).toHaveLength(0);
      for (const limit of [4, 51]) {
        sent = [];
        await expect(connector.callTool("list_zones", { limit }, token())).rejects.toMatchObject({
          code: "invalid_args",
        });
        expect(sent).toHaveLength(0);
      }
      respond = (request) =>
        envelope([{ id: request.url.searchParams.get("page") === "2" ? "r2" : "r1", ttl: 300 }], {
          result_info: {
            page: request.url.searchParams.get("page") === "2" ? 2 : 1,
            total_pages: 2,
            per_page: 1,
            count: 1,
          },
        });
      const first = (await scoped.callTool(
        "cloudflare_api_read",
        { path: "/zones/{zone_id}/dns_records", query: { per_page: 1 }, fields: ["result[].id"] },
        ctx,
      )) as any;
      expect(first.data).toEqual({ result: [{ id: "r1" }] });
      expect(first.page).toMatchObject({ hasMore: true, param: "page", in: "query" });
      const last = (await scoped.callTool(
        "cloudflare_api_read",
        {
          path: `/zones/${ZONE}/dns_records`,
          query: { per_page: 1, page: first.page.nextCursor },
          fields: ["result[].id"],
        },
        ctx,
      )) as any;
      expect(last).toMatchObject({ data: { result: [{ id: "r2" }] }, page: { hasMore: false } });
      expect(last.page).not.toHaveProperty("nextCursor");
      const sends = sent.length;
      for (const query of [
        { per_page: 2, page: first.page.nextCursor },
        { per_page: 1, page: first.page.nextCursor.slice(0, -1) + "x" },
      ])
        await expect(
          scoped.callTool(
            "cloudflare_api_read",
            { path: `/zones/${ZONE}/dns_records`, query, fields: ["result[].id"] },
            ctx,
          ),
        ).rejects.toMatchObject({ code: "invalid_args" });
      expect(sent).toHaveLength(sends);
      for (const [tool, extra] of [
        ["cloudflare_api_read", {}],
        ["cloudflare_api_write", { method: "PATCH", body: { ttl: 300 } }],
      ] as const) {
        sent = [];
        respond = () =>
          Response.json({ success: false, result: null, errors: [{ code: 1234, message: "Refused in band" }] });
        const error = await refusal(
          scoped.callTool(
            tool,
            { path: `/zones/${ZONE}/dns_records${tool.endsWith("write") ? "/r1" : ""}`, ...extra },
            ctx,
          ),
        );
        expect(error.code).toBe("invalid_args");
        expect(sent).toHaveLength(1);
        if (tool.endsWith("write")) expect(error.retryable).toBe(false);
      }
    }, 30_000);

    it("holds GraphQL to pinned tags and refuses unscoped or negated filters", async () => {
      const connector = pinned();
      const attempts = [
        `{ viewer { zones(filter: { zoneTag: "${OTHER_ZONE}" }) { httpRequests1dGroups(limit: 1) { sum { requests } } } } }`,
        `{ viewer { zones { httpRequests1dGroups(limit: 1) { sum { requests } } } } }`,
        `{ viewer { zones(filter: { zoneTag_neq: "${ZONE}" }) { x } } }`,
        `query Q($z: String!) { viewer { zones(filter: { zoneTag: $z }) { x } } }`,
      ];
      for (const query of attempts) {
        await refusal(connector.callTool("graphql_query", { query, variables: { z: OTHER_ZONE } }, token()));
      }
      expect(sent.filter((request) => request.url.pathname.endsWith("/graphql"))).toEqual([]);
      sent = [];
      respond = () => Response.json({ data: { viewer: { zones: [] } }, errors: null });
      await connector.callTool(
        "graphql_query",
        {
          query: `query Q($z: String!) { viewer { zones(filter: { zoneTag: $z }) { x } } }`,
          variables: { z: ZONE },
        },
        token(),
      );
      expect(sent).toHaveLength(1);
    });
  });

  it("preserves reviewed multipart, binary and SCIM request bytes, with R2 headers and slash-bearing keys", async () => {
    const connector = cloudflare("cf", TOKEN);
    respond = () => envelope({ id: "s1" });
    await connector.callTool(
      "cloudflare_api_upload",
      {
        method: "PUT",
        path: `/accounts/${ACCOUNT}/workers/scripts/s1`,
        parts: [
          {
            name: "metadata",
            text: JSON.stringify({ main_module: "index.js" }),
            contentType: "application/json",
          },
          {
            name: "index.js",
            text: "export default {}",
            fileName: "index.js",
            contentType: "application/javascript+module",
          },
        ],
      },
      token(),
    );
    expect(sent[0]!.body).toBeInstanceOf(FormData);
    expect(((sent[0]!.body as FormData).get("index.js") as File).name).toBe("index.js");
    await connector.callTool(
      "cloudflare_api_upload",
      {
        method: "PUT",
        path: `/accounts/${ACCOUNT}/r2/buckets/b1/objects/logs%2F2026%2Fa.txt`,
        base64Body: btoa("hello"),
        contentType: "text/plain",
        headers: { "cf-r2-jurisdiction": "eu" },
      },
      token(),
    );
    expect(sent[1]!.url.pathname).toBe(`/client/v4/accounts/${ACCOUNT}/r2/buckets/b1/objects/logs%2F2026%2Fa.txt`);
    expect(sent[1]!.headers.get("cf-r2-jurisdiction")).toBe("eu");
    expect(sent[1]!.headers.get("content-type")).toBe("text/plain");
    expect(new TextDecoder().decode(sent[1]!.body as Uint8Array)).toBe("hello");
    const scim = { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [] };
    await connector.callTool(
      "cloudflare_api_write",
      { method: "PATCH", path: `/accounts/${ACCOUNT}/scim/v2/Groups/g1`, body: scim },
      token(),
    );
    expect(sent[2]).toMatchObject({ method: "PATCH", body: JSON.stringify(scim) });
    expect(sent[2]!.url.pathname).toBe(`/client/v4/accounts/${ACCOUNT}/scim/v2/Groups/g1`);
    expect(sent[2]!.headers.get("content-type")).toBe("application/scim+json");
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ method: "POST", path: `/zones/${ZONE}/dns_records`, textBody: "x" }, "not a reviewed upload operation"],
      [
        {
          method: "PUT",
          path: `/accounts/${ACCOUNT}/r2/buckets/b1/objects/a%2F..%2Fb`,
          textBody: "x",
        },
        "encoded separator",
      ],
      [
        {
          method: "PUT",
          path: `/accounts/${ACCOUNT}/r2/buckets/b1/objects/a`,
          textBody: "x",
          base64Body: "eA==",
        },
        "exactly one body",
      ],
      [
        {
          method: "PUT",
          path: `/accounts/${ACCOUNT}/r2/buckets/b1/objects/a`,
          textBody: "x",
          headers: { "cf-r2-jurisdiction": "mars" },
        },
        "must be one of",
      ],
    ];
    for (const [args, message] of refusals) {
      expect((await refusal(connector.callTool("cloudflare_api_upload", args, token()))).message).toContain(message);
    }
    const write = await refusal(
      connector.callTool(
        "cloudflare_api_write",
        { method: "POST", path: `/zones/${ZONE}/dns_records/import`, body: {} },
        token(),
      ),
    );
    expect(write.message).toContain("cloudflare_api_upload");
    const header = await refusal(
      connector.callTool(
        "cloudflare_api_read",
        {
          path: `/zones/${ZONE}`,
          headers: { "cf-r2-storage-class": "Standard" },
        },
        token(),
      ),
    );
    expect(header.message).toContain("applies only to R2 operations");
    expect(sent).toHaveLength(3);
  });

  describe("a pinned connector denies operations it cannot verify", () => {
    const legacy = () => cloudflare("legacy", GLOBAL);

    it("INV-4: refuses unscoped operations a pin cannot verify, and admits only the reviewed few", async () => {
      const connector = legacy();
      const refused: Array<[string, Record<string, unknown>]> = [
        ["cloudflare_api_write", { method: "DELETE", path: "/certificates/c1" }],
        ["cloudflare_api_read", { path: "/certificates", query: { zone_id: ZONE } }],
        ["cloudflare_api_read", { path: "/memberships/m1" }],
        ["cloudflare_api_read", { path: "/user/tokens" }],
        ["cloudflare_api_read", { path: "/user/load_balancers/monitors" }],
        ["cloudflare_api_read", { path: "/tenants/t1/accounts" }],
      ];
      for (const [tool, args] of refused) {
        const error = await refusal(connector.callTool(tool, args, globalKey()));
        expect(error.code, JSON.stringify(args)).toBe("provider_permission_denied");
        expect(error.message).toContain("so a pinned connector refuses it");
      }
      const zone = await refusal(
        connector.callTool(
          "cloudflare_api_write",
          { method: "POST", path: "/zones", body: { name: "x.example" } },
          globalKey(),
        ),
      );
      expect(zone.code).toBe("invalid_args");
      expect(sent).toEqual([]);
      respond = () => envelope([]);
      await connector.callTool("cloudflare_api_read", { path: "/ips" }, globalKey());
      await connector.callTool("cloudflare_api_read", { path: "/radar/ct/authorities" }, globalKey());
      await connector.callTool("cloudflare_api_read", { path: "/user" }, globalKey());
      expect(sent.map((request) => request.url.pathname)).toEqual([
        "/client/v4/ips",
        "/client/v4/radar/ct/authorities",
        "/client/v4/user",
      ]);
    });
  });

  describe("value safety: header values and credential producers", () => {
    it("INV-5: withholds every AI Search crawler header value in object/list and echoed configuration before fields (#890)", async () => {
      const connector = cloudflare("cf", TOKEN);
      const path = `/accounts/${ACCOUNT}/ai-search/namespaces/default/instances`;
      const headerPath = "source_params.web_crawler.parse_options.include_headers";
      const instance = {
        id: "crawler",
        source_params: {
          web_crawler: {
            parse_options: {
              include_headers: { "X-Proof": "stored-crawl-credential-marker", Accept: "ordinary-header-marker" },
            },
          },
        },
      };
      for (const [method, suffix, body] of [
        ["GET", "", undefined],
        ["GET", "/crawler", undefined],
        ["POST", "", { id: "crawler", source: "web-crawler", source_params: instance.source_params }],
        ["PUT", "/crawler", { source_params: instance.source_params }],
        ["DELETE", "/crawler", undefined],
      ] as const) {
        const tool = method === "GET" ? "cloudflare_api_read" : "cloudflare_api_write";
        for (const select of [undefined, [headerPath]]) {
          respond = () => envelope(method === "GET" && !suffix ? [instance] : instance);
          const result = (await connector.callTool(
            tool,
            {
              method,
              path: path + suffix,
              ...(body ? { body } : {}),
              ...(select ? { fields: select.map((field) => `result.${field}`) } : {}),
            },
            token(),
          )) as any;
          const data = Array.isArray(result.data.result) ? result.data.result[0] : result.data.result;
          expect(data.source_params.web_crawler.parse_options.include_headers).toEqual({
            "X-Proof": "[redacted]",
            Accept: "[redacted]",
          });
          expect(JSON.stringify(result)).not.toMatch(/stored-crawl-credential-marker|ordinary-header-marker/);
        }
        respond = () =>
          Response.json(
            {
              success: false,
              errors: [
                {
                  code: 1001,
                  message: JSON.stringify(instance),
                  config: instance,
                },
              ],
            },
            { status: 400 },
          );
        const error = await refusal(
          connector.callTool(tool, { method, path: path + suffix, ...(body ? { body } : {}) }, token()),
        );
        expect(JSON.stringify(error)).not.toMatch(/stored-crawl-credential-marker|ordinary-header-marker/);
        expect(error.message).not.toMatch(/stored-crawl-credential-marker|ordinary-header-marker/);
      }
    });

    it("refuses credential producers before sending in the upload tool", async () => {
      const connector = cloudflare("cf", TOKEN);
      const producers: Array<[string, Record<string, unknown>]> = [
        [
          "cloudflare_api_upload",
          { method: "POST", path: `/accounts/${ACCOUNT}/images/v2/direct_upload`, parts: [{ name: "a", text: "b" }] },
        ],
      ];
      for (const [tool, args] of producers) {
        const error = await refusal(connector.callTool(tool, args, token()));
        expect(error.code, String(args["path"])).toBe("invalid_args");
        expect(error.message).toMatch(/Connecta does not|signed URL or bearer token|client secret/);
      }
      expect(sent).toEqual([]);
    });

    it("sends signed-token refusals to Cloudflare and only direct uploads to the matching upload", async () => {
      const connector = cloudflare("cf", TOKEN);
      const managed = "This operation returns a signed URL or bearer token. Manage it in Cloudflare.";
      const cases: Array<[string, string, string]> = [
        ["POST", `/accounts/${ACCOUNT}/images/v2/direct_upload`, "POST /accounts/{account_id}/images/v1"],
        ["POST", `/accounts/${ACCOUNT}/stream/direct_upload`, "POST /accounts/{account_id}/stream"],
        ["POST", `/accounts/${ACCOUNT}/stream/video-1/token`, ""],
        ["POST", `/accounts/${ACCOUNT}/workers/scripts/edge-worker/assets-upload-session`, ""],
        ["POST", `/accounts/${ACCOUNT}/builds/workers/edge-worker/deploy_hooks`, ""],
      ];
      for (const [method, path, upload] of cases) {
        const error = await refusal(connector.callTool("cloudflare_api_write", { method, path, body: {} }, token()));
        expect(error.code, path).toBe("invalid_args");
        expect(error.message, path).toContain(managed);
        if (upload)
          expect(error.message, path).toContain(`To upload the file itself, use cloudflare_api_upload with ${upload}.`);
        else expect(error.message, path).not.toContain("cloudflare_api_upload");
      }
      expect(sent).toEqual([]);
    });
  });

  it("INV-5: withholds application setup form defaults before fields without losing field metadata", async () => {
    const connector = cloudflare("cf", TOKEN);
    const form_fields = [
      { name: "client_secret", type: "password", default_value: "stored-secret-marker" },
      { name: "proof", type: "password", default_value: "stored-password-marker" },
      { name: "region", type: "text", default_value: "default-region" },
    ];
    respond = () =>
      Response.json({ success: true, result: [{ id: "flow_1", steps: [{ type: "form", form_fields }] }] });
    const result = await connector.callTool(
      "cloudflare_api_read",
      {
        path: `/accounts/${ACCOUNT}/one/applications/OPENAI/setup-flows`,
        fields: ["result.id", "result.steps.form_fields"],
      },
      token(),
    );
    expect(JSON.stringify(result)).not.toMatch(/stored-secret-marker|stored-password-marker|default-region/);
    expect(result).toMatchObject({
      data: {
        result: [
          {
            id: "flow_1",
            steps: [
              {
                form_fields: form_fields.map(({ default_value: _defaultValue, ...field }) => ({
                  ...field,
                  default_value: "[redacted]",
                })),
              },
            ],
          },
        ],
      },
    });
  });

  it("INV-5: keeps CWS secret metadata, redacts unexpected secrets, and refuses payment client secrets", async () => {
    const connector = cloudflare("cf", TOKEN);
    const path = `/accounts/${ACCOUNT}/cws/basic-auth-credentials/c1/secrets`;
    respond = () =>
      Response.json({ success: true, result: [{ id: "s1", created_at: "2026-10-19", password: "stored-password" }] });
    const read = await connector.callTool("cloudflare_api_read", { path }, token());
    expect(JSON.stringify(read)).not.toContain("stored-password");
    expect(read).toMatchObject({ data: { result: [{ id: "s1", password: "[redacted]" }] } });
    respond = () => Response.json({ success: true, result: { id: "s1", expires_at: null } });
    expect(
      await connector.callTool(
        "cloudflare_api_write",
        { method: "POST", path, body: { password: "new-password" } },
        token(),
      ),
    ).toMatchObject({ data: { result: { id: "s1", expires_at: null } } });
    const before = sent.length;
    const error = await refusal(
      connector.callTool(
        "cloudflare_api_write",
        { method: "POST", path: `/accounts/${ACCOUNT}/ai-gateway/billing/topup/config`, body: {} },
        token(),
      ),
    );
    expect(error.message).toContain("payment client secret");
    expect(sent).toHaveLength(before);
  });

  it("keeps billed, activating, and outbound POSTs out of the read tool", async () => {
    const connector = cloudflare("cf", TOKEN);
    for (const path of [
      `/accounts/${ACCOUNT}/ai-search/namespaces/ns/instances/i1/search`,
      `/accounts/${ACCOUNT}/ai-search/namespaces/ns/search`,
      `/accounts/${ACCOUNT}/autorag/rags/r1/search`,
      `/zones/${ZONE}/monetization`,
      `/accounts/${ACCOUNT}/monetization`,
      `/accounts/${ACCOUNT}/flagship/apps/a1/evaluate`,
      `/zones/${ZONE}/ai-audit/robots/bulk`,
      `/accounts/${ACCOUNT}/cloudforce-one/v2/brand-protection/logo/search`,
    ]) {
      const error = await refusal(
        connector.callTool("cloudflare_api_read", { method: "POST", path, body: {} }, token()),
      );
      expect(error.message, path).toContain("cloudflare_api_write");
    }
    expect(sent).toEqual([]);
  });

  it("reads standard GraphQL variable declarations and defaults as declarations, not filters", async () => {
    const connector = cloudflare("cf", { ...TOKEN, pin: { zoneIds: [ZONE] } });
    respond = () => Response.json({ data: { viewer: { zones: [] } } });
    const query = (header: string) =>
      `query Daily(${header}) { viewer { zones(filter: { zoneTag: $zoneTag }) { httpRequests1dGroups(limit: 1) { sum { requests } } } } }`;
    await connector.callTool(
      "graphql_query",
      { query: query("$zoneTag: String!"), variables: { zoneTag: ZONE } },
      token(),
    );
    await connector.callTool("graphql_query", { query: query(`$zoneTag: String = "${ZONE}"`) }, token());
    expect(sent).toHaveLength(2);
    await refusal(connector.callTool("graphql_query", { query: query(`$zoneTag: String = "${OTHER_ZONE}"`) }, token()));
    await refusal(
      connector.callTool(
        "graphql_query",
        { query: query(`$zoneTag: String = "${ZONE}"`), variables: { zoneTag: OTHER_ZONE } },
        token(),
      ),
    );
    const accounts = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } });
    await accounts.callTool(
      "graphql_query",
      {
        query: "query ($accountTag: String!) { viewer { accounts(filter: { accountTag: $accountTag }) { x } } }",
        variables: { accountTag: ACCOUNT },
      },
      token(),
    );
    expect(sent).toHaveLength(3);
  });

  it("frames a Vectorize record list as NDJSON before validating it", async () => {
    const connector = cloudflare("cf", TOKEN);
    respond = () => envelope({ mutationId: "m1" });
    await connector.callTool(
      "cloudflare_api_write",
      {
        method: "POST",
        path: `/accounts/${ACCOUNT}/vectorize/v2/indexes/idx/insert`,
        body: [
          { id: "a", values: [0.1, 0.2] },
          { id: "b", values: [0.3, 0.4] },
        ],
      },
      token(),
    );
    expect(sent[0]!.headers.get("content-type")).toBe("application/x-ndjson");
    expect(
      String(sent[0]!.body)
        .split("\n")
        .map((line) => JSON.parse(line).id),
    ).toEqual(["a", "b"]);
    const bad = await refusal(
      connector.callTool(
        "cloudflare_api_write",
        { method: "POST", path: `/accounts/${ACCOUNT}/vectorize/v2/indexes/idx/insert`, body: [1, 2] },
        token(),
      ),
    );
    expect(bad.message).toContain("list of objects");
    const path = `/accounts/${ACCOUNT}/vectorize/v2/indexes/idx/insert`;
    for (const value of ["[redacted]", "https://files.example/x?sig=[redacted]"]) {
      const rows = [{ id: "a", values: [1], metadata: { private: value } }];
      for (const body of [rows, rows.map((row) => JSON.stringify(row)).join("\n")]) {
        sent = [];
        const blocked = await refusal(
          connector.callTool("cloudflare_api_write", { method: "POST", path, body }, token()),
        );
        expect(blocked.code).toBe("invalid_args");
        expect(sent).toHaveLength(0);
      }
    }
    sent = [];
    const body = ' {"id":"a","values":[1]}\r\n\n{"id":"b","values":[2]}\n';
    await connector.callTool("cloudflare_api_write", { method: "POST", path, body }, token());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toBe(body);
  });

  it("bounds zone-ownership reads per call", async () => {
    const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } });
    respond = (request) => envelope({ id: request.url.pathname.split("/").pop(), account: { id: ACCOUNT } });
    const zones = ["1", "2", "3", "4"].map((digit) => `"${digit.repeat(32)}"`).join(", ");
    const error = await refusal(
      connector.callTool(
        "graphql_query",
        { query: `{ viewer { zones(filter: { zoneTag_in: [${zones}] }) { x } } }` },
        token(),
      ),
    );
    expect(error.message).toContain("more than 3 zones");
    expect(sent.filter((request) => request.url.pathname.startsWith("/client/v4/zones/"))).toHaveLength(3);
    expect(sent.some((request) => request.url.pathname.endsWith("/graphql"))).toBe(false);
  });

  describe("pins check each GraphQL field and body account; provider headers, env vars and bindings are redacted", () => {
    it("INV-4: checks every scoped GraphQL field's resolved filter on its own", async () => {
      const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT], zoneIds: [ZONE] } });
      respond = () => Response.json({ data: { viewer: {} } });
      const bypasses: Array<[string, Record<string, unknown>]> = [
        [
          `query Q($zoneTag: ZoneFilter_InputObject) { viewer { ok: zones(filter: {zoneTag: "${ZONE}"}) { zoneTag } escaped: zones(filter: $zoneTag) { zoneTag } } }`,
          { zoneTag: { zoneTag: OTHER_ZONE } },
        ],
        [
          `query Q($f: ZoneFilter_InputObject) { viewer { zones(filter: $f) { x } } }`,
          { f: { zoneTag_in: [ZONE, OTHER_ZONE] } },
        ],
        [`query Q($z: String) { viewer { zones(filter: {zoneTag: $z}) { x } } }`, {}],
        [`query Q($t: [String!]) { viewer { zones(filter: {zoneTag_in: $t}) { x } } }`, { t: [OTHER_ZONE] }],
        [
          `query Q($f: ZoneFilter_InputObject) { viewer { zones(filter: $f) { x } } }`,
          { f: { zoneTag: ZONE, datetime_gt: "x" } },
        ],
        [
          `{ viewer { accounts(filter: {accountTag: "${OTHER_ACCOUNT}"}) { x } zones(filter: {zoneTag: "${ZONE}"}) { x } } }`,
          {},
        ],
        [`{ viewer { zones: accounts(filter: {accountTag: "${OTHER_ACCOUNT}"}) { x } } }`, {}],
      ];
      for (const [query, variables] of bypasses) {
        await refusal(connector.callTool("graphql_query", { query, variables }, token()));
      }
      expect(sent.filter((request) => request.url.pathname.endsWith("/graphql"))).toEqual([]);
      sent = [];
      await connector.callTool(
        "graphql_query",
        {
          query: `query Q($f: ZoneFilter_InputObject, $a: AccountFilter_InputObject) { viewer { one: zones(filter: $f) { x } two: zones(filter: {zoneTag_in: ["${ZONE}"]}) { x } accounts(filter: $a) { x } } }`,
          variables: { f: { zoneTag: ZONE }, a: { accountTag: ACCOUNT } },
        },
        token(),
      );
      expect(sent.filter((request) => request.url.pathname.endsWith("/graphql"))).toHaveLength(1);
    });

    it("refuses the bulk subscription payment secret and redacts custom-provider headers in either shape", async () => {
      const connector = cloudflare("cf", TOKEN);
      const payment = await refusal(
        connector.callTool(
          "cloudflare_api_write",
          { method: "POST", path: `/accounts/${ACCOUNT}/bulk/subscriptions`, body: { subscriptions: [] } },
          token(),
        ),
      );
      expect(payment.message).toContain("client secret");
      expect(sent).toEqual([]);
      for (const headers of [
        JSON.stringify({ Authorization: "Bearer THIRD-PARTY" }),
        { Authorization: "Bearer THIRD-PARTY" },
      ]) {
        respond = () => envelope({ id: "p1", name: "mine", headers });
        const result = (await connector.callTool(
          "cloudflare_api_read",
          { path: `/accounts/${ACCOUNT}/ai-gateway/custom-providers/p1` },
          token(),
        )) as any;
        expect(result.data.result).toEqual({ id: "p1", name: "mine", headers: "[redacted]" });
      }
    });

    it("redacts environment and binding values across Pages, Containers, Builds, and Workers, keeping names and types", async () => {
      const connector = cloudflare("cf", TOKEN);
      const cases: Array<[string, unknown, (data: any) => void]> = [
        [
          `/accounts/${ACCOUNT}/pages/projects/site`,
          {
            name: "site",
            deployment_configs: {
              production: { env_vars: { PAYMENTS: { type: "plain_text", value: "sk_live_THIRD-PARTY" } } },
              preview: { env_vars: { DEBUG: { type: "plain_text", value: "1" } } },
            },
            latest_deployment: { env_vars: { PAYMENTS: { type: "plain_text", value: "sk_live_THIRD-PARTY" } } },
          },
          (data) => {
            expect(data.deployment_configs.production.env_vars.PAYMENTS).toEqual({
              type: "plain_text",
              value: "[redacted]",
            });
            expect(data.latest_deployment.env_vars.PAYMENTS.value).toBe("[redacted]");
          },
        ],
        [
          `/accounts/${ACCOUNT}/containers/applications/app1`,
          { id: "app1", configuration: { environment_variables: [{ name: "DB_URL", value: "postgres://u:p@db" }] } },
          (data) => expect(data.configuration.environment_variables).toEqual([{ name: "DB_URL", value: "[redacted]" }]),
        ],
        [
          `/accounts/${ACCOUNT}/workers/scripts/s1/settings`,
          {
            bindings: [
              { name: "API", type: "plain_text", text: "THIRD-PARTY" },
              { name: "KV", type: "kv_namespace", namespace_id: "n1" },
            ],
          },
          (data) => {
            expect(data.bindings[0]).toEqual({ name: "API", type: "plain_text", text: "[redacted]" });
            expect(data.bindings[1].namespace_id).toBe("n1");
          },
        ],
        [
          `/accounts/${ACCOUNT}/builds/triggers/t1/environment_variables`,
          { API_KEY: { is_secret: false, value: "THIRD-PARTY" } },
          (data) => expect(data.API_KEY).toBe("[redacted]"),
        ],
      ];
      for (const [path, result, check] of cases) {
        respond = () => envelope(result);
        const response = (await connector.callTool("cloudflare_api_read", { path }, token())) as any;
        check(response.data.result);
        expect(JSON.stringify(response)).not.toContain("THIRD-PARTY");
      }
    });

    it("INV-4: places a pinned zone only by body.account.id, not a look-alike field", async () => {
      const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } });
      for (const body of [
        { name: "example.org", account: {}, account_id: ACCOUNT },
        { name: "example.org", account: { id: OTHER_ACCOUNT }, account_id: ACCOUNT },
      ]) {
        await refusal(connector.callTool("cloudflare_api_write", { method: "POST", path: "/zones", body }, token()));
      }
      expect(sent).toEqual([]);
    });
  });

  describe("pinned GraphQL runs one operation; URL Scanner captures are refused and headers redacted", () => {
    it("INV-4: runs one GraphQL operation per document under a pin, with its own defaults and every fragment it reaches", async () => {
      const connector = cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT], zoneIds: [ZONE] } });
      respond = () => Response.json({ data: { viewer: { zones: [] } } });
      const zoneQuery = (name: string, zone: string) =>
        `query ${name}($z: String = "${zone}") { viewer { zones(filter: {zoneTag: $z}) { zoneTag } } }`;
      const refused: Array<[string, string | undefined, string]> = [
        [`${zoneQuery("Escape", OTHER_ZONE)}\n${zoneQuery("Decoy", ZONE)}`, "Escape", "one query operation"],
        [`${zoneQuery("Decoy", ZONE)}\n${zoneQuery("Escape", OTHER_ZONE)}`, undefined, "one query operation"],
        [zoneQuery("Decoy", ZONE), "Escape", "names no query"],
        [
          `query Q { viewer { ...Z } } fragment Z on Viewer { zones(filter: {zoneTag: "${OTHER_ZONE}"}) { x } }`,
          undefined,
          "outside",
        ],
        [`query Q { viewer { ...Missing } }`, undefined, "undefined fragment"],
        [
          `query Q { viewer { zones(filter: {zoneTag: "${ZONE}"}) { x } } } fragment U on Viewer { x }`,
          undefined,
          "unused fragments",
        ],
        [
          `query Q { viewer { ...A } } fragment A on Viewer { ...B } fragment B on Viewer { ...A }`,
          undefined,
          "spreads itself",
        ],
      ];
      for (const [query, operationName, message] of refused) {
        const error = await refusal(
          connector.callTool("graphql_query", { query, ...(operationName ? { operationName } : {}) }, token()),
        );
        expect(error.message, query).toContain(message);
      }
      expect(sent.filter((request) => request.url.pathname.endsWith("/graphql"))).toEqual([]);
      await connector.callTool(
        "graphql_query",
        {
          query: `query Daily { viewer { ...Mine } } fragment Mine on Viewer { zones(filter: {zoneTag: "${ZONE}"}) { x } }`,
          operationName: "Daily",
        },
        token(),
      );
      await connector.callTool("graphql_query", { query: zoneQuery("Daily", ZONE), operationName: "Daily" }, token());
      expect(sent.filter((request) => request.url.pathname.endsWith("/graphql"))).toHaveLength(2);
    });

    it("refuses URL Scanner captures and redacts cookie values, header maps, and header arrays inside kept fields", async () => {
      const connector = cloudflare("cf", TOKEN);
      for (const path of [
        `/accounts/${ACCOUNT}/urlscanner/v2/har/scan1`,
        `/accounts/${ACCOUNT}/urlscanner/v2/result/scan1`,
        `/accounts/${ACCOUNT}/urlscanner/v2/dom/scan1`,
        `/accounts/${ACCOUNT}/urlscanner/v2/responses/r1`,
      ]) {
        const error = await refusal(connector.callTool("cloudflare_api_read", { path }, token()));
        expect(error.message, path).toContain("captured session");
      }
      expect(sent).toEqual([]);
      respond = () =>
        Response.json({
          success: true,
          errors: [],
          result: "<html></html>",
          meta: {
            headers: {
              "content-type": "text/html",
              "set-cookie": "session=SESSION-VALUE",
              Authorization: "Bearer HEADER-MAP",
            },
            redirectChain: [
              {
                headers: [
                  { name: "Authorization", value: "Bearer HEADER-ARRAY" },
                  { name: "Server", value: "nginx" },
                ],
              },
            ],
          },
        });
      const rendered = (await connector.callTool(
        "cloudflare_api_write",
        {
          method: "POST",
          path: `/accounts/${ACCOUNT}/browser-rendering/content`,
          body: { url: "https://example.com" },
        },
        token(),
      )) as any;
      expect(rendered.data.meta).toEqual({
        headers: { "content-type": "text/html", "set-cookie": "[redacted]", Authorization: "[redacted]" },
        redirectChain: [
          {
            headers: [
              { name: "Authorization", value: "[redacted]" },
              { name: "Server", value: "nginx" },
            ],
          },
        ],
      });
      respond = () =>
        envelope([
          {
            id: "s1",
            cookies: [{ name: "session", value: "COOKIE-VALUE", domain: "example.com" }],
            headers: [
              { name: "Authorization", value: "Bearer ARRAY-VALUE" },
              { name: "Accept", value: "text/html" },
            ],
            header_map: { Cookie: "c=COOKIE-HEADER", "X-Api-Key": "API-KEY", Host: "example.com" },
          },
        ]);
      const result = (await connector.callTool(
        "cloudflare_api_read",
        { path: `/accounts/${ACCOUNT}/workers/scripts` },
        token(),
      )) as any;
      const text = JSON.stringify(result);
      for (const secret of ["COOKIE-VALUE", "ARRAY-VALUE", "COOKIE-HEADER", "API-KEY"])
        expect(text, secret).not.toContain(secret);
      expect(result.data.result[0].headers[1]).toEqual({ name: "Accept", value: "text/html" });
      expect(result.data.result[0].header_map.Host).toBe("example.com");
      expect(result.data.result[0].cookies).toBe("[redacted]");
    });
  });

  describe("the consolidated credential detector redacts nested secrets (#801)", () => {
    it("INV-5: redacts webhook destinations, database and storage credentials, and transform header values", async () => {
      const connector = cloudflare("cf", TOKEN);
      const read = async (path: string, result: unknown) => {
        respond = () => envelope(result);
        return ((await connector.callTool("cloudflare_api_read", { path }, token())) as any).data.result;
      };
      expect(
        await read(`/accounts/${ACCOUNT}/alerting/v3/destinations/webhooks/w1`, {
          id: "w1",
          url: "https://hooks.slack.com/services/T0/B0/SLACK-SECRET",
          type: "slack",
        }),
      ).toEqual({ id: "w1", url: "https://hooks.slack.com/[redacted]", type: "slack" });
      const hyperdrive = await read(`/accounts/${ACCOUNT}/hyperdrive/configs/h1`, {
        id: "h1",
        origin: { host: "db.example.com", user: "app", password: "DB-PASSWORD", access_client_secret: "ACCESS-SECRET" },
      });
      expect(hyperdrive.origin).toEqual({
        host: "db.example.com",
        user: "app",
        password: "[redacted]",
        access_client_secret: "[redacted]",
      });
      const ruleset = await read(`/zones/${ZONE}/rulesets/r1`, {
        id: "r1",
        rules: [
          {
            action: "rewrite",
            action_parameters: {
              headers: {
                Authorization: { operation: "set", value: "Bearer ORIGIN-TOKEN" },
                "X-Upstream": { operation: "set", value: "UPSTREAM-SECRET" },
                "X-Request-Id": { operation: "set", expression: "cf.ray_id" },
              },
              cache_key: { custom_key: { cookie: { include: ["session_id"] } } },
            },
          },
        ],
      });
      expect(ruleset.rules[0].action_parameters.headers).toEqual({
        Authorization: "[redacted]",
        "X-Upstream": { operation: "set", value: "[redacted]" },
        "X-Request-Id": { operation: "set", expression: "cf.ray_id" },
      });
      expect(ruleset.rules[0].action_parameters.cache_key.custom_key.cookie).toEqual({ include: ["session_id"] });
      respond = () =>
        Response.json({
          success: true,
          data: { id: "m1", recording_config: { storage_config: { type: "aws", bucket: "b", secret: "AWS-SECRET" } } },
        });
      const meeting = (await connector.callTool(
        "cloudflare_api_read",
        { path: `/accounts/${ACCOUNT}/realtime/kit/app1/meetings/m1` },
        token(),
      )) as any;
      expect(JSON.stringify(meeting)).not.toContain("AWS-SECRET");
      const posture = await read(`/accounts/${ACCOUNT}/data-security/posture/webhooks/p1`, {
        id: "p1",
        destination_url: "https://hooks.example.com/p/POSTURE-SECRET",
        headers: [{ key: "X-Token" }],
      });
      expect(posture.destination_url).toBe("https://hooks.example.com/[redacted]");
      expect(await read(`/accounts/${ACCOUNT}/storage/kv/namespaces/n1/keys`, [{ name: "feature-flags" }])).toEqual([
        { name: "feature-flags" },
      ]);
    });
  });

  it("runs read-only GraphQL and refuses mutations however they are hidden", async () => {
    const connector = cloudflare("cf", TOKEN);
    for (const query of [
      "mutation { deleteZone(id: 1) }",
      "query A { viewer { x } }\nmutation B { y }",
      "{ viewer { x } } subscription S { y }",
      "# comment\n  mutation{y}",
      "﻿mutation { y }",
      "schema { query: Q }",
      '{ viewer { x(s: "unterminated) } }',
      "{ viewer { x }",
    ]) {
      const error = await refusal(connector.callTool("graphql_query", { query }, token()));
      expect(error.code, query).toBe("invalid_args");
    }
    expect(sent).toEqual([]);
    respond = () =>
      Response.json({
        data: { viewer: { zones: [{ dimensions: { date: "2026-10-01" } }] } },
      });
    const query = `# mutation in a comment\nquery Daily { viewer { zones(filter: { zoneTag: "${ZONE}", note: "mutation { x }" }) { dimensions { date } } } }`;
    expect(await connector.callTool("graphql_query", { query, operationName: "Daily" }, token())).toEqual({
      data: { viewer: { zones: [{ dimensions: { date: "2026-10-01" } }] } },
    });
    expect(sent[0]!.url.href).toBe(`${CLOUDFLARE_API_BASE}/graphql`);
    expect(JSON.parse(String(sent[0]!.body))).toEqual({
      query,
      operationName: "Daily",
    });
    respond = () => Response.json({ data: null, errors: [{ message: "unknown field 'x'" }] });
    expect(
      (await refusal(connector.callTool("graphql_query", { query: "{ viewer { x } }" }, token()))).message,
    ).toContain("unknown field");
  });

  it("refuses a zone or account named where its 32-hex id belongs before any request, pinned or not", async () => {
    const domain = "shop.example";
    const daily = (filter: string) =>
      `{ viewer { zones(filter: ${filter}) { httpRequests1dGroups(limit: 1) { sum { requests } } } } }`;
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["graphql_query", { query: daily(`{ zoneTag: "${domain}" }`) }],
      ["graphql_query", { query: daily(`{ zoneTag_in: ["${ZONE}", "${domain}"] }`) }],
      [
        "graphql_query",
        { query: `query Q($z: String!) { viewer { zones(filter: { zoneTag: $z }) { x } } }`, variables: { z: domain } },
      ],
      ["graphql_query", { query: `{ viewer { accounts(filter: { accountTag: "alice-account" }) { x } } }` }],
      ["graphql_query", { query: daily(`{ zoneTag_in: "${domain}" }`) }],
      [
        "graphql_query",
        {
          query: `query Q($t: [String!]) { viewer { zones(filter: { zoneTag_in: $t }) { x } } }`,
          variables: { t: domain },
        },
      ],
      ["cloudflare_api_read", { path: `/zones/${domain}/dns_records` }],
      ["cloudflare_api_write", { method: "POST", path: `/zones/${domain}/purge_cache`, body: { files: [] } }],
    ];
    for (const connector of [cloudflare("cf", TOKEN), cloudflare("cf", { ...TOKEN, pin: { accountIds: [ACCOUNT] } })]) {
      for (const [tool, args] of attempts) {
        const ctx = token();
        if (tool === "cloudflare_api_write") attachCallClassification(ctx, "write");
        const error = await refusal(connector.callTool(tool, args, ctx));
        expect(error.code, JSON.stringify(args)).toBe("invalid_args");
        expect(error.message).toContain("32 hexadecimal characters");
        expect(error.message).toContain("list_zones");
        expect(error.message).not.toContain(domain);
        expect(error.message).not.toContain("alice-account");
      }
    }
    const operations = (first: string, second: string) =>
      `query A($z: String = "${first}") { viewer { zones(filter: { zoneTag: $z }) { x } } }
       query B($z: String = "${second}") { viewer { zones(filter: { zoneTag: $z }) { x } } }`;
    const unpinned = cloudflare("cf", TOKEN);
    const selectedDefault = await refusal(
      unpinned.callTool("graphql_query", { query: operations(domain, ZONE), operationName: "A" }, token()),
    );
    expect(selectedDefault.message).toContain("32 hexadecimal characters");
    expect(sent).toEqual([]);
    respond = () => Response.json({ data: { viewer: { zones: [] } } });
    const block = daily(`{ zoneTag: """\n      ${ZONE}\n    """ }`);
    const admitted: Array<[ReturnType<typeof cloudflare>, Record<string, unknown>]> = [
      [unpinned, { query: daily(`{ zoneTag: "${ZONE.toUpperCase()}" }`) }],
      [unpinned, { query: operations(ZONE, domain), operationName: "A" }],
      [unpinned, { query: operations(domain, ZONE), operationName: "B" }],
      [unpinned, { query: operations(domain, ZONE) }],
      [unpinned, { query: block }],
      [cloudflare("cf", { ...TOKEN, pin: { zoneIds: [ZONE] } }), { query: block }],
    ];
    for (const [connector, args] of admitted) {
      await connector.callTool("graphql_query", args, token());
    }
    expect(sent.map((request) => request.url.pathname)).toEqual(admitted.map(() => "/client/v4/graphql"));
  });
});
