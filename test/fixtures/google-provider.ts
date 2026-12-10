import { afterEach, beforeEach, vi } from "vitest";
import { memoryStorage } from "../../src/storage/memory.js";
import type { Connector, ConnectorContext } from "../../src/types.js";
import { silentLogger } from "../helpers.js";
import { PRIVATE_KEY } from "./rsa.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface GoogleCall {
  url: URL;
  method: string;
  headers: Headers;
  body: any;
  raw: Uint8Array | undefined;
}

export interface GoogleReply {
  status?: number;
  body?: unknown;
  payload?: string | Uint8Array;
  contentType?: string;
  stream?: ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
  network?: boolean;
  response?: () => Response;
}

export type GoogleRoute = (call: GoogleCall) => GoogleReply | undefined;

type GoogleFactory = (name: string, options: any) => Connector;

function reply(sent: GoogleReply): Response {
  if (sent.network) throw new TypeError("fetch failed: connection reset");
  if (sent.response) return sent.response();
  const status = sent.status ?? 200;
  if (sent.stream || sent.payload !== undefined) {
    return new Response(sent.stream ?? sent.payload, {
      status,
      headers: { "Content-Type": sent.contentType ?? "application/octet-stream", ...sent.headers },
    });
  }
  if (status === 204) return new Response(null, { status });
  return Response.json(sent.body ?? {}, { status, ...(sent.headers ? { headers: sent.headers } : {}) });
}

async function record(input: unknown, init: RequestInit): Promise<GoogleCall> {
  const request = input instanceof Request ? input : undefined;
  const sent = init.body ?? (request?.body ? await request.text() : undefined);
  return {
    url: new URL(request?.url ?? String(input)),
    method: init.method ?? request?.method ?? "GET",
    headers: new Headers(init.headers ?? request?.headers),
    body: typeof sent === "string" && sent ? JSON.parse(sent) : undefined,
    raw: sent instanceof Uint8Array ? sent : undefined,
  };
}

export function googleHarness<F extends GoogleFactory>(
  factory: F,
  defaults: { name: string; purpose: string; subject: string; accessToken?: string },
) {
  const calls: GoogleCall[] = [];
  let route: GoogleRoute = () => undefined;
  let tokenCalls = 0;
  let storage = memoryStorage();
  let accounts = 0;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    calls.length = 0;
    route = () => undefined;
    tokenCalls = 0;
    storage = memoryStorage();
    globalThis.fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
      if ((input instanceof Request ? input.url : String(input)) === TOKEN_URL) {
        tokenCalls += 1;
        return Response.json({ access_token: defaults.accessToken ?? "token", expires_in: 3599 });
      }
      const call = await record(input, init);
      calls.push(call);
      return reply(route(call) ?? {});
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function connection(overrides: Record<string, unknown> = {}): Connector {
    accounts += 1;
    return factory(defaults.name, {
      purpose: defaults.purpose,
      serviceAccount: {
        clientEmail: `${defaults.name}-${accounts}@project.iam.gserviceaccount.com`,
        privateKey: PRIVATE_KEY,
      },
      subject: defaults.subject,
      ...overrides,
    } as Parameters<F>[1]);
  }

  function context(): ConnectorContext {
    return { storage, logger: silentLogger, baseUrl: "https://connecta.example" };
  }

  function call(connector: Connector, name: string, args: Record<string, unknown> = {}, ctx = context()): Promise<any> {
    return connector.callTool(name, args, ctx) as Promise<any>;
  }

  return {
    calls,
    connection,
    context,
    call,
    get route() {
      return route;
    },
    set route(next: GoogleRoute) {
      route = next;
    },
    get tokenCalls() {
      return tokenCalls;
    },
    get storage() {
      return storage;
    },
  };
}
