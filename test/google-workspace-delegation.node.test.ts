// Node-only: runs each simulated request in its own node:async_hooks context.
import { NODE, WORKERS } from "./fixtures/runtime-tags.js";
import { docs } from "../src/providers/docs/index.js";
import { drive } from "../src/providers/drive/index.js";
import { forms } from "../src/providers/forms/index.js";
import { meet } from "../src/providers/meet/index.js";
import { CALENDAR_SCOPES, calendar } from "../src/providers/calendar/index.js";
import { sheets } from "../src/providers/sheets/index.js";
import { slides } from "../src/providers/slides/index.js";
// Google Workspace domain-wide delegation, the layer every Workspace product
// provider shares (src/providers/_shared/google/). Driven through gmail() because the
// layer has no export of its own; the Gmail suite owns the tool surface.
//
// What this pins: the RS256 JWT-bearer assertion (header, claims, and a
// signature that verifies against the key's public half, signed with Web
// Crypto in whichever runtime runs this suite), the in-memory token cache and
// its refresh and dedupe, and the one rule INV-3 exists for — the
// subject comes from deployment config applied to the admitted identity, and
// from nothing a call, a header, or a program sends (#678).
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { machineAuth } from "./helpers/machine-auth.js";
import { attachCaller, type ConnectorCaller } from "../src/connector-caller.js";
import { callClassification, attachCallClassification } from "../src/call-classification.js";
import { Context, Effect } from "effect";
import {
  GOOGLE_GRANT_RENEWAL,
  googleErrors,
  googleClient,
  googleGrant,
  googleOutcomeOf,
  type GoogleOutcome,
  type GoogleRequest,
  type GoogleRequestOptions,
} from "../src/providers/_shared/google/kit.js";
import { workspaceConnection, type GoogleWorkspaceSubject } from "../src/providers/_shared/google/workspace.js";
import {
  DRIVE,
  DriveApi,
  driveContentClient,
  safety as driveSafety,
  result as driveResult,
} from "../src/providers/drive/api.js";
import { driveIndex } from "../src/providers/drive/lib/hatch.js";
import { guardedClient } from "../src/http/client.js";
import { StatusFailure, UnreadableBody, toConnectorCallError, type HttpFailure } from "../src/http/errors.js";
import { bearer, Grant, refreshOnce } from "../src/http/oauth.js";
import { boundCursor } from "../src/http/paging.js";
import { resultSafety } from "../src/http/safety.js";
import {
  Classification,
  Dispatches,
  ReadTool,
  fromConnectorContext,
  type CallServices,
  type Dispatch,
} from "../src/http/services.js";
import { connect, type Connection } from "../src/http/vendor.js";
import { runEdge } from "../src/runtime/run.js";
import { classifyCallError, ConnectorCallError } from "../src/errors.js";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { installOwnedTransport } from "./fixtures/owned-transport.js";
import { failureRecord } from "../src/operator-record.js";
import { readRequest, isKnownProviderFailure } from "../src/provider-call.js";
import { errors as gmailErrors } from "../src/providers/gmail/api.js";
import { GMAIL_SCOPES, gmail } from "../src/providers/gmail/index.js";
import { DRIVE_SCOPES } from "../src/providers/drive/index.js";
import { DOCS_SCOPES } from "../src/providers/docs/index.js";
import { SHEETS_SCOPES } from "../src/providers/sheets/index.js";
import { SLIDES_SCOPES } from "../src/providers/slides/index.js";
import { FORMS_SCOPES } from "../src/providers/forms/index.js";
import { MEET_SCOPES } from "../src/providers/meet/index.js";
import { PEOPLE_SCOPES, people } from "../src/providers/people/index.js";
import { identityStorageKey } from "../src/identity.js";
import { workspaceSubjectOf } from "../src/workspace-subject.js";
import {
  accountRefusalOf,
  accountRestrictionOf,
  OAuthAccountRefusedError,
  OAuthAccountUnverifiedError,
  resolveAccountPeople,
} from "../src/oauth-account.js";
import { GOOGLE_JWKS_URL } from "../src/providers/_shared/google/account.js";
import { providerCallFailure, settleWrite, classifyWriteOutcome } from "../src/write-outcome.js";
import { memoryStorage } from "../src/storage/memory.js";
import { encryptedCredentialVault } from "../src/credentials.js";
import type { AuthenticatedIdentity, Connector, ConnectorContext, InboundAuth, KVStorage } from "../src/types.js";
import { createMetaTools } from "../src/meta-tools.js";
import { sharedGuides } from "../src/skills.js";
import { activitySink, createTestConnecta, makeRegistry, silentLogger } from "./helpers.js";
import { fakeClerkAuth, mcpRpc, readJsonRpc } from "./fixtures/http.js";
import { CREDENTIAL_KEY } from "./fixtures/ui.js";
import { GOOGLE_PRODUCTS, googleAccount, type GoogleAccountOptions } from "../src/google-account.js";
import { scriptedExecutor } from "./fixtures/misc.js";
import { issueAgentToken } from "./helpers/agent-tokens.js";
import { accessTokens } from "../src/access-tokens.js";

/** The search_tools hits for "labels" in one Gmail connector, best first. */
const LABEL_HITS = [
  "list_labels",
  "update_message_labels",
  "update_thread_labels",
  "batch_update_message_labels",
  "delete_label",
  "create_label",
  "update_label",
  "restore_message",
];

const TOKEN_URL = "https://oauth2.googleapis.com/token";

const keys = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;

function pem(der: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(der)) binary += String.fromCharCode(byte);
  const body = btoa(binary)
    .match(/.{1,64}/g)!
    .join("\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

const PRIVATE_KEY = pem((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
const DER_BASE64 = PRIVATE_KEY.replace(/-----[A-Z ]+-----|\s/g, "");

/** A second, distinct RSA key, for rotation under one client email. */
const ROTATED_KEY = pem(
  (await crypto.subtle.exportKey(
    "pkcs8",
    (
      (await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair
    ).privateKey,
  )) as ArrayBuffer,
);

const EC_PRIVATE_KEY = pem(
  (await crypto.subtle.exportKey(
    "pkcs8",
    (
      (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair
    ).privateKey,
  )) as ArrayBuffer,
);

const RSA_OID = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

function indexOf(der: Uint8Array, needle: readonly number[]): number {
  for (let at = 0; at + needle.length <= der.length; at += 1) {
    if (needle.every((byte, offset) => der[at + offset] === byte)) return at;
  }
  throw new Error("pattern not found in the fixture key");
}

/** Where the NULL parameters' tag sits, right after the rsaEncryption OID. */
function afterOid(der: Uint8Array): number {
  return indexOf(der, RSA_OID) + RSA_OID.length;
}

/** The RSAPrivateKey's own version byte: OCTET STRING, SEQUENCE, INTEGER 0. */
function rsaVersionAt(der: Uint8Array): number {
  const nullAt = afterOid(der);
  // 05 00 | 04 82 hh ll | 30 82 hh ll | 02 01 00
  return nullAt + 2 + 4 + 4 + 2;
}

/** The fixture key with its DER changed in place, plus any appended bytes. */
function mutated(change: (der: Uint8Array) => void, append: number[] = []): string {
  const der = Uint8Array.from(atob(DER_BASE64), (character) => character.charCodeAt(0));
  change(der);
  return armor(String.fromCharCode(...der, ...append));
}

/** Arbitrary binary in PEM armor. */
function armor(binary: string): string {
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`;
}

/** Each test gets its own service account, so the module-level cache is fresh. */
let accounts = 0;
function account(): { clientEmail: string; privateKey: string; clientId: string } {
  accounts += 1;
  return {
    clientEmail: `delegate-${accounts}@project.iam.gserviceaccount.com`,
    privateKey: PRIVATE_KEY,
    clientId: `10000000000000000${accounts}`,
  };
}

function identity(id: string): AuthenticatedIdentity {
  return {
    actor: { kind: "test-users", id, namespace: "https://identity.test" },
    subject: { namespace: "https://identity.test", id },
    principal: { namespace: "https://identity.test", id },
    interactive: true,
  };
}

function context(caller?: AuthenticatedIdentity, signal?: AbortSignal, authenticated = true): ConnectorContext {
  const ctx: ConnectorContext = {
    storage: memoryStorage(),
    logger: silentLogger,
    baseUrl: "https://connecta.example",
    ...(signal ? { signal } : {}),
  };
  return caller ? attachCaller(ctx, { identity: caller, authenticated }) : ctx;
}

const DIRECTORY: Readonly<Record<string, string>> = {
  alice: "alice@org.example",
  bob: "bob@org.example",
};

function mailbox(overrides: Record<string, unknown> = {}, serviceAccount: unknown = account()): Connector {
  return gmail("mail", {
    purpose: "Staff email",
    serviceAccount,
    subject: (who: AuthenticatedIdentity) => DIRECTORY[who.principal?.id ?? ""],
    ...overrides,
  } as Parameters<typeof gmail>[1]);
}

// --- Network stub -----------------------------------------------------------------

interface TokenCall {
  grant: string | null;
  assertion: string;
}

interface ApiCall {
  url: string;
  method: string;
  authorization: string | null;
  accept: string | null;
  body: unknown;
}

type Reply = () => Response | Promise<Response>;

const tokenCalls: TokenCall[] = [];
const apiCalls: ApiCall[] = [];
let tokenReplies: Reply[] = [];
let apiReplies: Reply[] = [];
const realFetch = globalThis.fetch;

function tokenResponse(token: string, expiresIn = 3599): Response {
  return Response.json({ access_token: token, expires_in: expiresIn, token_type: "Bearer" });
}

/** A response held until the test releases it, honoring the request's signal. */
function deferred(): { reply: Reply; release: (response: Response) => void } {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { reply: () => pending, release };
}

beforeEach(() => {
  tokenCalls.length = 0;
  apiCalls.length = 0;
  tokenReplies = [];
  apiReplies = [];
  globalThis.fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const signal = init.signal ?? undefined;
    const answer = async (reply: Reply): Promise<Response> => {
      if (!signal) return await reply();
      if (signal.aborted) throw signal.reason;
      return await new Promise<Response>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        Promise.resolve(reply()).then(resolve, reject);
      });
    };
    if (url === TOKEN_URL) {
      const form = new URLSearchParams(String(init.body));
      tokenCalls.push({ grant: form.get("grant_type"), assertion: form.get("assertion") ?? "" });
      const count = tokenCalls.length;
      return await answer(tokenReplies.shift() ?? (() => tokenResponse(`token-${count}`)));
    }
    apiCalls.push({
      url,
      method: init.method ?? "GET",
      authorization: new Headers(init.headers).get("authorization"),
      accept: new Headers(init.headers).get("accept"),
      body: init.body instanceof Uint8Array ? [...init.body] : init.body,
    });
    return await answer(apiReplies.shift() ?? (() => Response.json({ labels: [] })));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function decodeSegment(segment: string): any {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4)));
}

function bytesOf(segment: string): Uint8Array {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

const labels = (connector: Connector, ctx: ConnectorContext, args: Record<string, unknown> = {}) =>
  connector.callTool("list_labels", args, ctx) as Promise<any>;

// Exercise the signed paging seam against the real delegated send path.
// The paging suites cover named-list and hatch adapters through api().
async function continuedLabels(
  registry: ReturnType<typeof makeRegistry>,
  caller: ConnectorCaller,
  cursor?: string,
): Promise<string> {
  const ctx = registry.scoped({ connectorIds: "all", caller }).contextFor("mail", "https://connecta.example");
  const lease = fromConnectorContext(ctx, "read");
  try {
    return await runEdge(
      Effect.gen(function* () {
        if (cursor) yield* boundCursor.decode("list_labels", {}, cursor);
        yield* Effect.promise(() => labels(registry.getConnector("mail")!, ctx));
        return yield* boundCursor.encode("list_labels", {}, "next");
      }).pipe(Effect.provideContext(lease.services)),
    );
  } finally {
    lease.close();
  }
}

// Exercise the shared adapter with the production Drive binary/text projection.
const clientOutcomes = new WeakMap<object, GoogleOutcome>();
const outcomeOf = (failure: object) => clientOutcomes.get(failure);

function client(maxResponseBytes = 1024, subject: GoogleWorkspaceSubject = "alice@org.example") {
  const product = { ...DRIVE, scopes: ["https://www.googleapis.com/auth/drive.readonly"] };
  const grant = googleGrant(
    product,
    workspaceConnection("drive", {
      purpose: "Shared files",
      serviceAccount: account(),
      subject,
    }),
  );
  const connected = connect(
    DriveApi,
    refreshOnce(
      guardedClient({
        provider: product.provider,
        baseUrl: "https://www.googleapis.com/drive/v3",
        maxResponseBytes,
        authenticate: bearer,
      }),
      GOOGLE_GRANT_RENEWAL,
    ),
    {
      errors: googleErrors(product, { standard: true, revisionConflicts: true }),
      safety: resultSafety(driveSafety),
      result: driveResult,
    },
  );
  const authorize = <A>(work: Effect.Effect<A, HttpFailure, CallServices | Grant>) =>
    work.pipe(Effect.provideServiceEffect(Grant, grant));
  const connection: Connection = {
    ...connected,
    send: (...args) => authorize(connected.send(...args)),
    sendPath: (...args) => authorize(connected.sendPath(...args)),
    sendItem: (...args) => authorize(connected.sendItem(...args)),
  };
  let dispatches: Dispatch[] = [];
  const drive = driveContentClient(googleClient(connection, driveIndex));
  const run = <A>(request: GoogleRequest, ctx: ConnectorContext, work: Effect.Effect<A, HttpFailure, CallServices>) => {
    // Product tools already carry this verdict into their context. This direct
    // adapter fixture supplies the old direct-call method fallback explicitly.
    const classification = callClassification(ctx) ?? (request.method === "GET" ? "read" : "write");
    attachCallClassification(ctx, classification);
    const lease = fromConnectorContext(ctx, classification);
    const map = {
      classification: Context.get(lease.services, Classification),
      dispatches: Context.get(lease.services, Dispatches),
      withholds: connection.safety.withholdsErrors,
      signal: ctx.signal,
    };
    dispatches = map.dispatches;
    return runEdge(
      work.pipe(
        Effect.provideService(
          ReadTool,
          map.classification === "read" ? { review: "Shared Google read fixture" } : undefined,
        ),
        Effect.mapError((failure) => {
          const mapped = toConnectorCallError(failure, connection.errors, map);
          const own = map.dispatches.find((entry) => entry.failure === failure);
          const boundary = providerCallFailure(ctx, { title: product.provider }, mapped, {
            dispatched: own?.request?.dispatched === true,
            ...(own?.status === undefined ? {} : { status: own.status }),
            fallback: map.classification,
            request: own?.request,
          });
          const error = settleWrite(
            map.dispatches.flatMap(({ request }) => (request && !readRequest(request) ? [request] : [])),
            boundary,
            isKnownProviderFailure(boundary),
          );
          // Products inspect the Effect failure here, before Promise error mapping.
          const outcome = googleOutcomeOf(failure);
          if (outcome && error !== null && typeof error === "object") clientOutcomes.set(error, outcome);
          return error;
        }),
        Effect.provideContext(lease.services),
        Effect.ensuring(Effect.sync(lease.close)),
      ),
      { signal: ctx.signal },
    );
  };
  return {
    get dispatches() {
      return dispatches;
    },
    json: (request: GoogleRequest, ctx: ConnectorContext, options?: GoogleRequestOptions) =>
      run(request, ctx, drive.json(request, options)),
    bytes: (
      request: GoogleRequest,
      ctx: ConnectorContext,
      accept?: string,
      options?: GoogleRequestOptions & { maxBytes?: number },
    ) => run(request, ctx, drive.bytes(request, accept, options)),
    text: (
      request: GoogleRequest,
      ctx: ConnectorContext,
      accept?: string,
      options?: GoogleRequestOptions & { maxBytes?: number },
    ) => run(request, ctx, drive.text(request, accept, options)),
  };
}

// --- The assertion ----------------------------------------------------------------

describe("the JWT-bearer assertion", () => {
  it("is RS256 with the delegation claims, and verifies against the key", WORKERS, async () => {
    const owner = account();
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await labels(mailbox({}, owner), context(identity("alice")));

    expect(tokenCalls).toHaveLength(1);
    const call = tokenCalls[0]!;
    expect(call.grant).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = call.assertion.split(".");
    expect(decodeSegment(header!)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeSegment(claims!)).toEqual({
      iss: owner.clientEmail,
      sub: "alice@org.example",
      scope: GMAIL_SCOPES.join(" "),
      aud: TOKEN_URL,
      iat: 1_800_000_000,
      exp: 1_800_000_000 + 3600,
    });
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keys.publicKey,
      bytesOf(signature!),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    expect(verified).toBe(true);
    expect(apiCalls[0]!.authorization).toBe("Bearer token-1");
  });

  it("accepts the downloaded JSON key text, escaped newlines included", NODE, async () => {
    const owner = account();
    const file = JSON.stringify({
      type: "service_account",
      project_id: "project",
      private_key_id: "abc",
      // An environment variable that kept the JSON's escapes literally.
      private_key: owner.privateKey.replace(/\n/g, "\\n"),
      client_email: owner.clientEmail,
      client_id: owner.clientId,
      token_uri: TOKEN_URL,
    });
    await labels(mailbox({}, file), context(identity("bob")));
    expect(decodeSegment(tokenCalls[0]!.assertion.split(".")[1]!)).toMatchObject({
      iss: owner.clientEmail,
      sub: "bob@org.example",
    });
  });
});

// --- Construction ---------------------------------------------------------------------

describe("construction refuses a structural mistake", () => {
  const build = (overrides: Record<string, unknown>) => () =>
    gmail("mail", {
      purpose: "Staff email",
      serviceAccount: account(),
      subject: () => undefined,
      ...overrides,
    } as Parameters<typeof gmail>[1]);

  it.each([
    ["no purpose", { purpose: " " }, /purpose/],
    ["no service account", { serviceAccount: undefined }, /serviceAccount/],
    ["a non-JSON string", { serviceAccount: "not json" }, /not JSON/],
    [
      "a user credential file",
      { serviceAccount: JSON.stringify({ type: "authorized_user" }) },
      /not a service_account/,
    ],
    ["no client email", { serviceAccount: { privateKey: PRIVATE_KEY } }, /clientEmail/],
    ["no private key", { serviceAccount: { clientEmail: "a@b.iam.gserviceaccount.com" } }, /privateKey/],
    [
      "a PKCS#1 key",
      {
        serviceAccount: {
          clientEmail: "a@b.c",
          privateKey: "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----",
        },
      },
      /PKCS#1/,
    ],
    [
      "a key that is not PKCS#8",
      {
        serviceAccount: {
          clientEmail: "a@b.c",
          privateKey: `-----BEGIN PRIVATE KEY-----\n${btoa("x".repeat(100))}\n-----END PRIVATE KEY-----`,
        },
      },
      /PKCS#8/,
    ],
    [
      "a PEM that only opens like PKCS#8",
      { serviceAccount: { clientEmail: "a@b.c", privateKey: armor(`0${"k".repeat(95)}`) } },
      /PKCS#8 RSA/,
    ],
    [
      "a truncated key",
      { serviceAccount: { clientEmail: "a@b.c", privateKey: armor(atob(DER_BASE64).slice(0, 600)) } },
      /PKCS#8 RSA/,
    ],
    [
      "a well-formed key of another algorithm",
      { serviceAccount: { clientEmail: "a@b.c", privateKey: EC_PRIVATE_KEY } },
      /PKCS#8 RSA/,
    ],
    [
      "rsaEncryption parameters that are not NULL",
      {
        serviceAccount: {
          clientEmail: "a@b.c",
          privateKey: mutated((der) => {
            der[afterOid(der)] = 0xff;
          }),
        },
      },
      /PKCS#8 RSA/,
    ],
    [
      "bytes after the key that are not attributes",
      {
        serviceAccount: {
          clientEmail: "a@b.c",
          privateKey: mutated(
            (der) => {
              // Grow the outer SEQUENCE by two and put a NULL after the key.
              const length = (der[2]! << 8) + der[3]! + 2;
              der[2] = length >> 8;
              der[3] = length & 0xff;
            },
            [0x05, 0x00],
          ),
        },
      },
      /PKCS#8 RSA/,
    ],
    [
      "a multi-prime RSAPrivateKey version with no other primes",
      {
        serviceAccount: {
          clientEmail: "a@b.c",
          privateKey: mutated((der) => {
            der[rsaVersionAt(der)] = 0x01;
          }),
        },
      },
      /PKCS#8 RSA/,
    ],
    ["no subject", { subject: undefined }, /subject/],
    ["a fixed subject that is not an address", { subject: "alice" }, /email address/],
  ])("%s", WORKERS, (_name, overrides, message) => {
    expect(build(overrides)).toThrow(message);
  });

  it("never puts the key in a construction error", NODE, () => {
    const secret = `-----BEGIN PRIVATE KEY-----\n${btoa("x".repeat(100))}\n-----END PRIVATE KEY-----`;
    try {
      build({ serviceAccount: { clientEmail: "a@b.c", privateKey: secret } })();
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(btoa("x".repeat(100)).slice(0, 20));
    }
  });
});

// --- Subject ------------------------------------------------------------------------

describe("whose account a call acts as", () => {
  it("fails closed with no admitted caller, before any network call", NODE, async () => {
    await expect(labels(mailbox(), context())).rejects.toMatchObject({
      code: "auth_required",
      message: expect.stringContaining("no admitted caller"),
    });
    expect(tokenCalls).toEqual([]);
    expect(apiCalls).toEqual([]);
  });

  it("never asks the mapping about an unauthenticated caller", NODE, async () => {
    // An open deployment admits everyone as the anonymous actor; a mapping
    // that answers for anyone must still never be consulted for them.
    const mapping = vi.fn(() => "alice@org.example");
    const failure = await labels(
      mailbox({ subject: mapping }),
      context({ actor: { kind: "anonymous" }, interactive: false }, undefined, false),
    ).catch((error) => error);
    expect(failure).toMatchObject({
      code: "auth_required",
      message: expect.stringContaining("without authentication"),
    });
    expect(mapping).not.toHaveBeenCalled();
    expect(tokenCalls).toEqual([]);
    // A fixed subject is the deployment's explicit choice and still works.
    await labels(
      mailbox({ subject: "shared-inbox@org.example" }),
      context({ actor: { kind: "anonymous" }, interactive: false }, undefined, false),
    );
    expect(tokenCalls).toHaveLength(1);
  });

  it("INV-7: hands an async mapping the revocable call signal, once per call", WORKERS, async () => {
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const connector = mailbox({
      subject: async (_who: AuthenticatedIdentity, { signal }: { signal?: AbortSignal }) => {
        seen.push(signal);
        return "alice@org.example";
      },
    });
    apiReplies.push(
      () => Response.json({ threads: [{ id: "t1" }, { id: "t2" }] }),
      () => Response.json({ id: "t1", messages: [] }),
      () => Response.json({ id: "t2", messages: [] }),
    );
    await connector.callTool("search_threads", {}, context(identity("alice"), controller.signal));
    expect(apiCalls).toHaveLength(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(controller.signal);
    expect(seen[0]?.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });

  it("fails closed when the mapping has no account for this caller", NODE, async () => {
    await expect(labels(mailbox(), context(identity("mallory")))).rejects.toMatchObject({
      code: "auth_required",
      message: expect.stringContaining("no Google Workspace account mapped"),
    });
    expect(tokenCalls).toEqual([]);
    expect(apiCalls).toEqual([]);
  });

  it("refuses a mapping that throws or answers something that is not an address", NODE, async () => {
    const thrower = mailbox({
      subject: () => {
        throw new Error("directory down: secret-detail");
      },
    });
    const failure = await labels(thrower, context(identity("alice"))).catch((error) => error);
    expect(failure).toMatchObject({ code: "connector_call_failed" });
    expect(failure.message).not.toContain("secret-detail");
    await expect(
      labels(mailbox({ subject: () => "not an address" }), context(identity("alice"))),
    ).rejects.toMatchObject({ code: "connector_call_failed" });
    expect(tokenCalls).toEqual([]);
  });

  it("INV-3: cannot be chosen by an argument", NODE, async () => {
    // Every schema is closed, so a subject- or user-shaped argument is refused
    // locally rather than reaching anything that might read it.
    for (const args of [{ subject: "ceo@org.example" }, { userId: "ceo@org.example" }]) {
      await expect(labels(mailbox(), context(identity("alice")), args)).rejects.toMatchObject({
        code: "invalid_args",
      });
    }
    // An id cannot climb out of users/me either.
    await expect(
      mailbox().callTool("get_thread", { threadId: "../../ceo@org.example/threads/1" }, context(identity("alice"))),
    ).rejects.toMatchObject({ code: "invalid_args" });
    expect(tokenCalls).toEqual([]);
    expect(apiCalls).toEqual([]);
  });
});

describe("over MCP, the subject is the authorization's and nothing else's", () => {
  function users(): InboundAuth {
    return {
      kind: "test-users",
      interactiveOperator: true,
      activityActorNamespace: "https://identity.test",
      authorize(request) {
        const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
        return user
          ? { ok: true, userId: user, subjectId: user }
          : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
      },
    };
  }

  it("maps each admitted user to their own mailbox, whatever the request says", NODE, async () => {
    const connecta = createTestConnecta({
      connectors: [mailbox()],
      auth: users(),
      maintainers: ["alice", "bob"],
      logger: silentLogger,
    });
    const call = async (user: "alice" | "bob", args: Record<string, unknown>) => {
      const request = mcpRpc(
        "tools/call",
        {
          name: "call_tool",
          arguments: { address: "mail.list_labels", args },
        },
        { token: user },
      );
      // A header naming someone else's mailbox is just a header.
      request.headers.set("X-Goog-Subject", "ceo@org.example");
      request.headers.set("X-Connecta-Subject", "ceo@org.example");
      return await readJsonRpc(await connecta.fetch(request));
    };

    const alice = await call("alice", {});
    expect(alice.result.isError).toBeFalsy();
    const bob = await call("bob", {});
    expect(bob.result.isError).toBeFalsy();
    const forged = await call("alice", { subject: "ceo@org.example" });
    expect(forged.result.isError).toBe(true);
    expect(JSON.stringify(forged.result)).toContain("invalid_args");

    const subjects = tokenCalls.map((entry) => decodeSegment(entry.assertion.split(".")[1]!).sub);
    expect(subjects).toEqual(["alice@org.example", "bob@org.example"]);
    expect(JSON.stringify(subjects)).not.toContain("ceo");

    for (const subject of [(who: AuthenticatedIdentity) => DIRECTORY[who.principal?.id ?? ""], "shared@org.example"]) {
      const registry = makeRegistry([mailbox({ subject })]);
      const alice: ConnectorCaller = { identity: identity("alice"), authenticated: true };
      const cursor = await continuedLabels(registry, alice);
      const before = { tokens: tokenCalls.length, requests: apiCalls.length };
      const bob: ConnectorCaller = { identity: identity("bob"), authenticated: true };
      if (typeof subject === "function") {
        const refused = await continuedLabels(registry, bob, cursor).catch((error) => error);
        expect(refused.error).toMatchObject({ code: "invalid_args" });
        expect(tokenCalls).toHaveLength(before.tokens);
        expect(apiCalls).toHaveLength(before.requests);
        expect(JSON.stringify(decodeSegment(cursor))).not.toContain("alice");
      } else {
        expect(await continuedLabels(registry, bob, cursor)).toBe(cursor);
      }
      // Object property order is not part of the identity.
      expect(await continuedLabels(registry, { authenticated: true, identity: identity("alice") }, cursor)).toBe(
        cursor,
      );
    }
    // Product row: real Forms named-list and hatch continuations retain the
    // caller-identity tag applied by the delegated provider constructor.
    for (const tool of ["list_responses", "forms_api_read"]) {
      const connector = forms("forms", {
        purpose: "Forms responses",
        serviceAccount: account(),
        subject: (who) => DIRECTORY[who.principal?.id ?? ""],
      });
      const registry = makeRegistry([connector]);
      const read = (person: "alice" | "bob", cursor?: string) => {
        const ctx = registry
          .scoped({ connectorIds: "all", caller: { identity: identity(person), authenticated: true } })
          .contextFor("forms", "https://connecta.example");
        return connector.callTool(
          tool,
          {
            ...(tool === "list_responses" ? { formId: "f" } : { path: "/forms/f/responses" }),
            ...(cursor ? { cursor } : {}),
          },
          ctx,
        ) as Promise<any>;
      };
      const form = () => Response.json({ formId: "f", revisionId: "r1", items: [] });
      if (tool === "list_responses") apiReplies.push(form);
      apiReplies.push(() =>
        Response.json({ responses: [{ responseId: "r1", answers: {} }], nextPageToken: "next-page" }),
      );
      const first = await read("alice");
      expect(first.page.hasMore).toBe(true);
      const cursor = first.page.nextCursor as string;
      expect(decodeSegment(cursor)).toMatchObject({ v: 2, m: expect.any(String) });
      const before = { tokens: tokenCalls.length, requests: apiCalls.length };
      await expect(read("bob", cursor)).rejects.toMatchObject({ code: "invalid_args" });
      expect(tokenCalls).toHaveLength(before.tokens);
      expect(apiCalls).toHaveLength(before.requests);
      if (tool === "list_responses") apiReplies.push(form);
      apiReplies.push(() => Response.json({ responses: [{ responseId: "r2", answers: {} }] }));
      const next = await read("alice", cursor);
      expect(next.page.hasMore).toBe(false);
      expect(JSON.stringify(next)).toContain("r2");
      expect(new URL(apiCalls.at(-1)!.url).searchParams.get("pageToken")).toBe("next-page");
    }
    await connecta.close();
  });

  const labelsOver = async (connecta: { fetch(request: Request): Promise<Response> }, token?: string) =>
    readJsonRpc(
      await connecta.fetch(
        mcpRpc(
          "tools/call",
          { name: "call_tool", arguments: { address: "mail.list_labels", args: {} } },
          token ? { token } : {},
        ),
      ),
    );

  it("counts a machine token without a person behind it as authenticated", NODE, async () => {
    const mapping = vi.fn((who: AuthenticatedIdentity) =>
      who.actor.kind === "access_token" ? "robot@org.example" : undefined,
    );
    const connecta = createTestConnecta({
      connectors: [mailbox({ subject: mapping })],
      auth: machineAuth("service-secret"),
      logger: silentLogger,
    });
    const result = await labelsOver(connecta, "service-secret");
    expect(result.result.isError).toBeFalsy();
    expect(mapping).toHaveBeenCalledTimes(1);
    expect(decodeSegment(tokenCalls[0]!.assertion.split(".")[1]!).sub).toBe("robot@org.example");
  });
});

// --- Pool owners --------------------------------------------------------------------

describe("pool owners: agents act as the pool's owner, humans as themselves", () => {
  const agent = (name: string): AuthenticatedIdentity => ({
    actor: { kind: "access_token", id: `agent:${name}` },
    subject: { namespace: "connecta:agent", id: name },
    agent: name,
    interactive: false,
  });
  const inPool = (who: AuthenticatedIdentity, pool?: string, poolOwner?: string): ConnectorContext =>
    attachCaller(
      { storage: memoryStorage(), logger: silentLogger, baseUrl: "https://connecta.example" },
      { identity: who, authenticated: true, ...(pool ? { pool } : {}), ...(poolOwner ? { poolOwner } : {}) },
    );
  const sub = (index = 0) => decodeSegment(tokenCalls[index]!.assertion.split(".")[1]!).sub;

  it(
    "INV-3: an agent in an ownerless pool, or in no pool, fails auth_required before anything leaves",
    NODE,
    async () => {
      const mapping = vi.fn(() => "alice@org.example");
      for (const ctx of [
        inPool(agent("assistant"), "team"),
        inPool(agent("assistant")),
        // An owner without the pool it belongs to is not one core set.
        inPool(agent("assistant"), undefined, "bob@org.example"),
      ]) {
        const failure = await labels(mailbox({ subject: mapping }), ctx).catch((error) => error);
        expect(failure).toBeInstanceOf(ConnectorCallError);
        expect(failure).toMatchObject({ code: "auth_required", message: expect.stringContaining("has no owner") });
        expect(failure.message).not.toContain("@");
      }
      expect(mapping).not.toHaveBeenCalled();
      expect(tokenCalls).toEqual([]);
      expect(apiCalls).toEqual([]);
    },
  );

  it("INV-3: a fixed subject applies to humans and agents alike, and the pool owner is ignored", NODE, async () => {
    const shared = mailbox({ subject: "shared-inbox@org.example" });
    await labels(shared, inPool(identity("alice"), "assistant-bob", "bob@org.example"));
    await labels(shared, inPool(agent("assistant"), "assistant-bob", "bob@org.example"));
    await labels(shared, inPool(agent("assistant"), "team"));
    expect(tokenCalls.map((_, index) => sub(index))).toEqual(["shared-inbox@org.example"]);
    expect(apiCalls).toHaveLength(3);

    for (const connector of [shared, mailbox()]) {
      const registry = makeRegistry([connector]);
      const alice: ConnectorCaller = {
        identity: agent("assistant"),
        authenticated: true,
        pool: "assistant-alice",
        poolOwner: "alice@org.example",
      };
      const cursor = await continuedLabels(registry, alice);
      const bob = { ...alice, pool: "assistant-bob", poolOwner: "bob@org.example" };
      const before = { tokens: tokenCalls.length, requests: apiCalls.length };
      if (connector === shared) {
        expect(await continuedLabels(registry, bob, cursor)).toBe(cursor);
      } else {
        const refused = await continuedLabels(registry, bob, cursor).catch((error) => error);
        expect(refused.error).toMatchObject({ code: "invalid_args" });
        expect(tokenCalls).toHaveLength(before.tokens);
        expect(apiCalls).toHaveLength(before.requests);
      }
      expect(await continuedLabels(registry, alice, cursor)).toBe(cursor);
    }
  });

  describe("over MCP", () => {
    const NAMESPACE = "https://identity.test";
    function people(): InboundAuth {
      return {
        kind: "test-users",
        interactiveOperator: true,
        activityActorNamespace: NAMESPACE,
        authorize(request) {
          const user = /^Bearer (alice|bob)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
          return user
            ? { ok: true, userId: user, subjectId: user }
            : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
        },
      };
    }

    // One gmail() serves a pool per person, built in code from the team list.
    const team = [
      { id: "alice", email: "alice@org.example" },
      { id: "bob", email: "bob@org.example" },
    ];

    async function deployment(
      options: { executor?: Parameters<typeof createTestConnecta>[0]["executor"]; extra?: Connector[] } = {},
    ) {
      const storage = memoryStorage();
      const mapping = vi.fn((who: AuthenticatedIdentity) => DIRECTORY[who.principal?.id ?? ""]);
      const connecta = createTestConnecta({
        connectors: [mailbox({ subject: mapping }), ...(options.extra ?? [])],
        auth: people(),
        maintainers: ["carol"],
        agents: ["assistant"],
        accessTokens: accessTokens(storage),
        storage,
        pools: {
          ...Object.fromEntries(
            team.map((person) => [
              `assistant-${person.id}`,
              { tools: ["mail"], owner: person.email, members: ["agent:assistant"] },
            ]),
          ),
          // Alice assists Bob: Bob owns it, and Alice still acts as herself.
          "assist-bob": { tools: ["mail"], owner: "bob@org.example", members: ["alice"] },
          // A group pool names no owner, so its agents have no mailbox.
          group: {
            tools: ["mail", ...(options.extra ?? []).map((connector) => connector.id)],
            members: ["bob"],
          },
          "group-agents": {
            tools: ["mail", ...(options.extra ?? []).map((connector) => connector.id)],
            members: ["agent:assistant"],
          },
        },
        ...(options.executor ? { executor: options.executor } : {}),
        logger: silentLogger,
      });
      return { connecta, mapping, assistant: await issueAgentToken(storage, "assistant") };
    }

    const callOver = async (
      connecta: { fetch(request: Request): Promise<Response> },
      token: string,
      agentPool?: string,
      args: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) => {
      const request = mcpRpc(
        "tools/call",
        { name: "call_tool", arguments: { address: "mail.list_labels", args } },
        { token, ...(agentPool ? { agentPool } : {}) },
      );
      for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
      return (await readJsonRpc(await connecta.fetch(request))).result;
    };

    it(
      "INV-3: one connector serves per-person pools, and each agent call at /agent/<pool> reaches only its pool owner's mailbox",
      NODE,
      async () => {
        const { connecta, mapping, assistant } = await deployment();
        // The same agent at the people's endpoint is refused before any delegation.
        const human = await connecta.fetch(
          mcpRpc(
            "tools/call",
            { name: "call_tool", arguments: { address: "mail.list_labels", args: {} } },
            { token: assistant },
          ),
        );
        expect(human.status).toBe(401);
        expect(await human.text()).toContain("host_auth_required");
        expect(tokenCalls).toEqual([]);
        expect((await callOver(connecta, assistant, "assistant-alice")).isError).toBeFalsy();
        expect((await callOver(connecta, assistant, "assistant-bob")).isError).toBeFalsy();
        expect((await callOver(connecta, assistant, "assistant-alice")).isError).toBeFalsy();
        expect(mapping).not.toHaveBeenCalled();
        // The delegated subject in each token request; the third reuses Alice's token.
        expect(tokenCalls.map((_, index) => sub(index))).toEqual(["alice@org.example", "bob@org.example"]);
        expect(apiCalls.map((call) => call.authorization)).toEqual([
          "Bearer token-1",
          "Bearer token-2",
          "Bearer token-1",
        ]);
        await connecta.close();
      },
    );

    it("INV-3: a human in someone else's owned pool still acts as themselves", NODE, async () => {
      const { connecta, mapping } = await deployment();
      expect((await callOver(connecta, "alice")).isError).toBeFalsy();
      expect(mapping).toHaveBeenCalledTimes(1);
      expect(tokenCalls.map((_, index) => sub(index))).toEqual(["alice@org.example"]);
      await connecta.close();
    });

    it(
      "INV-4: an agent in an ownerless pool does not see a mapping Workspace connector anywhere, and a call fails as for a missing connector",
      NODE,
      async () => {
        // A fixed subject is the shared-account exception and stays visible.
        const shared = gmail("shared_mail", {
          purpose: "Shared inbox",
          serviceAccount: account(),
          subject: "shared-inbox@org.example",
        } as Parameters<typeof gmail>[1]);
        // A kit-built mapping connector carries the same subject tag.
        const formsMapping = vi.fn(() => "alice@org.example");
        const mappedForms = forms("forms", { purpose: "Forms", serviceAccount: account(), subject: formsMapping });
        const code = (error: unknown) => String((error as { code?: string }).code ?? error);
        const { connecta, mapping, assistant } = await deployment({
          extra: [shared, mappedForms],
          executor: scriptedExecutor(async (fns) => ({
            search: ((await fns.search!({ query: "labels" })) as { tools: { address: string }[] }).tools.map(
              (tool) => tool.address,
            ),
            describe: await fns.describe!({ address: "mail.list_labels" }).catch(code),
            describeGhost: await fns.describe!({ address: "ghost.list_labels" }).catch(code),
            call: await fns.call!("mail.list_labels", {}).catch(code),
            callGhost: await fns.call!("ghost.list_labels", {}).catch(code),
          })),
        });
        const rpc = async (token: string, endpoint: { agentPool?: string }, name: string, args: object) =>
          (
            await readJsonRpc(
              await connecta.fetch(mcpRpc("tools/call", { name, arguments: args }, { token, ...endpoint })),
            )
          ).result;
        const addresses = (result: { structuredContent: { tools: { address: string }[] } }) =>
          result.structuredContent.tools.map((tool) => tool.address);
        const group = { agentPool: "group-agents" };

        // Every Gmail label tool matches; only the fixed-subject connector's appear.
        const labelHits = (connector: string) => LABEL_HITS.map((tool) => `${connector}.${tool}`);
        expect(addresses(await rpc(assistant, group, "search_tools", { query: "labels" }))).toEqual(
          labelHits("shared_mail"),
        );
        const called = await rpc(assistant, group, "call_tool", { address: "mail.list_labels", args: {} });
        const ghost = await rpc(assistant, group, "call_tool", { address: "ghost.list_labels", args: {} });
        expect(called.isError).toBe(true);
        expect(called.structuredContent.error).toEqual({
          ...ghost.structuredContent.error,
          message: 'Unknown address "mail.list_labels"',
        });
        expect(called.structuredContent.error).toMatchObject({
          code: "unknown_address",
          configuredConnectors: ["shared_mail"],
        });
        const written = await rpc(assistant, group, "call_destructive_tool", { address: "mail.list_labels", args: {} });
        expect(written.structuredContent.error.code).toBe("unknown_address");
        const authorize = await rpc(assistant, group, "authorize_connector", { connector: "mail" });
        expect(authorize.content[0].text).toBe('Unknown connector "mail"');
        const skills = await rpc(assistant, group, "skills", {});
        expect(skills.structuredContent.skills.map((skill: { name: string }) => skill.name)).not.toContain(
          "connector:mail",
        );
        expect(skills.structuredContent.skills.map((skill: { name: string }) => skill.name)).not.toContain(
          "connector:forms",
        );
        expect(
          addresses(await rpc(assistant, group, "search_tools", { query: "form" })).filter((address) =>
            address.startsWith("forms."),
          ),
        ).toEqual([]);
        expect(
          (await rpc(assistant, group, "call_tool", { address: "forms.get_form", args: { formId: "f" } }))
            .structuredContent.error.code,
        ).toBe("unknown_address");
        expect(
          (await rpc(assistant, group, "call_destructive_tool", { address: "forms.create_form", args: { title: "x" } }))
            .structuredContent.error.code,
        ).toBe("unknown_address");
        expect(skills.structuredContent.skills.map((skill: { name: string }) => skill.name)).toContain(
          "connector:shared_mail",
        );
        const program = (await rpc(assistant, group, "execute_code", { code: "async () => null" })).structuredContent
          .result;
        expect(program.search).toEqual(labelHits("shared_mail"));
        // Byte-for-byte what a connector that never existed gets, name aside.
        const asGhost = (value: unknown) => JSON.stringify(value).replaceAll('"mail.', '"ghost.');
        expect(asGhost(program.describe)).toBe(JSON.stringify(program.describeGhost));
        expect(asGhost(program.call)).toBe(JSON.stringify(program.callGhost));

        // People in the same pool, and the agent in an owned pool, still see it.
        const both = await rpc("bob", {}, "search_tools", { query: "labels" });
        expect(both.structuredContent.tools.map((tool: { address: string; alsoOn?: string[] }) => tool.alsoOn)).toEqual(
          LABEL_HITS.map((tool) => [`shared_mail.${tool}`]),
        );
        expect(addresses(both)).toEqual(labelHits("mail"));
        expect(
          addresses(await rpc(assistant, { agentPool: "assistant-alice" }, "search_tools", { query: "labels" })),
        ).toEqual(labelHits("mail"));
        expect(addresses(await rpc("bob", {}, "search_tools", { query: "form" }))).toContain("forms.get_form");
        expect(mapping).not.toHaveBeenCalled();
        expect(formsMapping).not.toHaveBeenCalled();
        expect(tokenCalls).toEqual([]);
        expect(apiCalls).toEqual([]);
        await connecta.close();
      },
    );

    it.each([
      {
        name: "connector-word partial-match guidance",
        args: { query: "mail zzzzzqwerty" },
        expected: {
          matchMode: "partial",
          queryAnalysis: { representedTerms: ["mail"], unmatchedTerms: ["zzzzzqwerty"] },
        },
      },
      {
        name: "absent-service connector roster",
        args: { query: "slack zzzzzqwerty" },
        expected: { tools: [], absence: { service: "Slack", configuredConnectors: ["mail", "shared_mail"] } },
      },
      {
        name: "unknown-scope connector roster",
        args: { connector: "missing" },
        expected: {
          tools: [],
          queryAnalysis: { unknownConnector: true, configuredConnectors: ["mail", "shared_mail"] },
        },
      },
      {
        name: "off-page aggregate counts",
        args: { query: "labels", offset: 10_000 },
        // The label tools, the operation index and the tools whose input properties name labels,
        // each offered identically by both Gmail connectors.
        expected: { tools: [], total: 12, hasMore: false },
      },
      {
        name: "fixed-subject guide control",
        args: { connector: "shared_mail", query: "zzzzzqwerty" },
        expected: { tools: [], queryAnalysis: { guide: "connector:shared_mail", guideSummary: expect.any(String) } },
      },
    ])("INV-4: return paging rechecks $name after a pool owner is removed", NODE, async ({ name, args, expected }) => {
      const storage = memoryStorage();
      const mapping = vi.fn((who: AuthenticatedIdentity) => DIRECTORY[who.principal?.id ?? ""]);
      const mail = mailbox({ subject: mapping, title: "Staff mailbox" });
      const shared = gmail("shared_mail", {
        purpose: "Shared inbox",
        serviceAccount: account(),
        subject: "shared-inbox@org.example",
      } as Parameters<typeof gmail>[1]);
      const connectors = [mail, shared];
      let resultId: string | undefined;
      const executor = scriptedExecutor(async (fns) => {
        if (resultId) return fns.result!(resultId, { maxBytes: 8_000 });
        const search = await fns.search!(args);
        expect(search).toMatchObject(expected);
        return { search, padding: "x".repeat(30_000) };
      });
      const deployment = (owner?: string) =>
        createTestConnecta({
          connectors,
          auth: people(),
          maintainers: ["alice"],
          agents: ["assistant"],
          accessTokens: accessTokens(storage),
          storage,
          pools: {
            group: {
              tools: connectors.map((connector) => connector.id),
              members: ["bob"],
              ...(owner ? { owner } : {}),
            },
            "group-agents": {
              tools: connectors.map((connector) => connector.id),
              members: ["agent:assistant"],
              ...(owner ? { owner } : {}),
            },
          },
          executor,
          logger: silentLogger,
        });
      const assistant = await issueAgentToken(storage, "assistant");
      const owned = deployment("alice@org.example");
      const run = async (connecta: ReturnType<typeof deployment>) =>
        (
          await readJsonRpc(
            await connecta.fetch(
              mcpRpc(
                "tools/call",
                {
                  name: "execute_code",
                  arguments: { code: "async () => null" },
                },
                { token: assistant, agentPool: "group-agents" },
              ),
            ),
          )
        ).result;
      try {
        const original = await run(owned);
        expect(original.isError, JSON.stringify(original.structuredContent)).toBeFalsy();
        resultId = original.structuredContent.result.resultId;
        expect(resultId).toMatch(/^[a-f0-9-]{36}$/);
        const page = await run(owned);
        expect(page.isError).toBeFalsy();
        expect(page.structuredContent.result.text).toContain('{"search":');
      } finally {
        await owned.close();
      }
      // Same storage, token, identity and endpoint; only the owner changes.
      const ownerless = deployment();
      try {
        if (name.startsWith("off-page")) {
          const fresh = await readJsonRpc(
            await ownerless.fetch(
              mcpRpc(
                "tools/call",
                { name: "search_tools", arguments: args },
                { token: assistant, agentPool: "group-agents" },
              ),
            ),
          );
          expect(fresh.result.structuredContent).toMatchObject({ tools: [], total: 12, hasMore: false });
        }
        const page = await run(ownerless);
        if (name === "fixed-subject guide control") {
          expect(page.isError).toBeFalsy();
          expect(page.structuredContent.result.text).toContain("connector:shared_mail");
        } else {
          expect(page.isError).toBe(true);
          expect(page.structuredContent).toMatchObject({ error: { code: "not_found" } });
          expect(JSON.stringify(page)).not.toContain('"mail"');
          expect(JSON.stringify(page)).not.toContain("connector:mail");
        }
        expect(mapping).not.toHaveBeenCalled();
        expect(tokenCalls).toEqual([]);
        expect(apiCalls).toEqual([]);
      } finally {
        await ownerless.close();
      }
    });

    it(
      "INV-3: nothing an agent sends — arguments, headers, or a program — moves it off its pool owner",
      NODE,
      async () => {
        const { connecta, assistant } = await deployment({
          executor: scriptedExecutor(async (fns) => {
            const forged = await fns.call!("mail.list_labels", { subject: "bob@org.example" }).catch((error) =>
              String((error as { code?: string }).code ?? error),
            );
            await fns.call!("mail.list_labels", {});
            return forged;
          }),
        });
        const forged = await callOver(connecta, assistant, "assistant-alice", { userId: "bob@org.example" });
        expect(forged.isError).toBe(true);
        expect(JSON.stringify(forged)).toContain("invalid_args");
        const headed = await callOver(
          connecta,
          assistant,
          "assistant-alice",
          {},
          {
            "X-Goog-Subject": "bob@org.example",
            "X-Connecta-Pool-Owner": "bob@org.example",
          },
        );
        expect(headed.isError).toBeFalsy();
        const program = (
          await readJsonRpc(
            await connecta.fetch(
              mcpRpc(
                "tools/call",
                { name: "execute_code", arguments: { code: "async () => null" } },
                { token: assistant, agentPool: "assistant-alice" },
              ),
            ),
          )
        ).result;
        expect(program.isError).toBeFalsy();
        expect(JSON.stringify(program)).toContain("invalid_args");
        expect(tokenCalls.map((_, index) => sub(index))).toEqual(["alice@org.example"]);
        expect(apiCalls).toHaveLength(2);
        await connecta.close();
      },
    );

    it("INV-11: construction refuses an owner that is not a Workspace address", NODE, () => {
      for (const owner of ["bob", "bob@", "two@at@org.example", "bob @org.example", "", 42]) {
        expect(() =>
          createTestConnecta({
            connectors: [mailbox()],
            auth: people(),
            maintainers: ["alice"],
            pools: { mine: { tools: ["mail"], members: ["bob"], owner: owner as string } },
            logger: silentLogger,
          }),
        ).toThrow("ConnectaConfig.pools.mine.owner must be a Google Workspace email address.");
      }
    });
  });
});

// --- Token cache --------------------------------------------------------------------

describe("the in-memory token cache", () => {
  it("reuses a token until a minute before it expires, then mints anew", NODE, async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const connector = mailbox();
    const ctx = () => context(identity("alice"));

    await labels(connector, ctx());
    now += 30 * 60_000;
    await labels(connector, ctx());
    expect(tokenCalls).toHaveLength(1);

    // 3,599 s granted: at 3,538 s it still has more than the minute's margin.
    now = 1_800_000_000_000 + 3_538_000;
    await labels(connector, ctx());
    expect(tokenCalls).toHaveLength(1);

    now = 1_800_000_000_000 + 3_540_000;
    await labels(connector, ctx());
    expect(tokenCalls).toHaveLength(2);
    expect(apiCalls.map((call) => call.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
      "Bearer token-1",
      "Bearer token-2",
    ]);
  });

  it("keys by subject and scope set, and shares across connectors on one account", NODE, async () => {
    const owner = account();
    const first = mailbox({}, owner);
    const second = mailbox({}, owner);
    await labels(first, context(identity("alice")));
    await labels(second, context(identity("alice")));
    expect(tokenCalls).toHaveLength(1);
    await labels(second, context(identity("bob")));
    expect(tokenCalls).toHaveLength(2);
  });

  it("sends concurrent callers through one mint", WORKERS, async () => {
    const held = deferred();
    tokenReplies.push(held.reply);
    const connector = mailbox();
    const pending = [1, 2, 3].map(() => labels(connector, context(identity("alice"))));
    await vi.waitFor(() => expect(tokenCalls).toHaveLength(1));
    held.release(tokenResponse("shared"));
    await Promise.all(pending);
    expect(tokenCalls).toHaveLength(1);
    expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer shared", "Bearer shared", "Bearer shared"]);
  });

  it("lets a follower in another request mint again, never reading the owner's signal", WORKERS, async () => {
    // On workerd an AbortSignal belongs to the request that made it, and
    // reading it from another throws. Each "request" here runs in its own
    // async context, and the owner's signal throws the same way when read
    // from anywhere else — so a follower that so much as checks whether the
    // owner was cancelled fails this test.
    const requests = new AsyncLocalStorage<string>();
    const owner = new AbortController();
    const ownersSignal = new Proxy(owner.signal, {
      get(target, key) {
        if ((key === "aborted" || key === "reason") && requests.getStore() !== "owner") {
          throw new Error("Cannot perform I/O on behalf of a different request.");
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    tokenReplies.push(deferred().reply);
    const connector = mailbox();
    const owning = requests.run("owner", () => labels(connector, context(identity("alice"), ownersSignal)));
    await vi.waitFor(() => expect(tokenCalls).toHaveLength(1));
    const following = requests.run("follower", () => labels(connector, context(identity("alice"))));
    requests.run("owner", () => owner.abort(new Error("owner left")));
    // The owner failed for its own reason; reading its own signal was fine.
    const ownerFailure = await owning.catch((error) => error);
    expect(ownerFailure.cause?.message ?? ownerFailure.message).toBe("owner left");
    await following;
    // The follower heard "abandoned" and asked Google itself.
    expect(tokenCalls).toHaveLength(2);
    expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer token-2"]);
  });

  it("forgets only the token a late 401 rejected, never a newer one", NODE, async () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const late = deferred();
    apiReplies.push(late.reply);
    const connector = mailbox();
    const first = labels(connector, context(identity("alice")));
    await vi.waitFor(() => expect(apiCalls).toHaveLength(1));
    // token-1 nears expiry while that request is out; the next call renews.
    now += 3_545_000;
    await labels(connector, context(identity("alice")));
    late.release(Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }));
    await first;
    // The 401 named token-1, which was already replaced: token-2 survives and
    // carries the replay, and nothing mints a third.
    expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer token-1", "Bearer token-2", "Bearer token-2"]);
    await labels(connector, context(identity("alice")));
    expect(tokenCalls).toHaveLength(2);

    // A kit-built write's late 401 discards only the token it carried
    // (writeRenewal "discard"): it mints nothing and the newer token stays.
    const restore = installOwnedTransport();
    try {
      const form = forms("forms", { purpose: "Forms", serviceAccount: account(), subject: "alice@example.com" });
      const lateWrite = deferred();
      apiReplies.push(lateWrite.reply);
      const write = form
        .callTool("update_form_info", { formId: "f", title: "Renamed" }, context(identity("alice")))
        .catch((error) => error);
      await vi.waitFor(() => expect(apiCalls).toHaveLength(5));
      now += 3_545_000;
      await form.callTool("get_form", { formId: "f" }, context(identity("alice")));
      lateWrite.release(Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }));
      expect(await write).toMatchObject({ code: "auth_required", retryable: false, writeOutcome: "unknown" });
      await form.callTool("get_form", { formId: "f" }, context(identity("alice")));
      expect(apiCalls.slice(4).map((call) => [call.method, call.authorization])).toEqual([
        ["POST", "Bearer token-3"],
        ["GET", "Bearer token-4"],
        ["GET", "Bearer token-4"],
      ]);
      expect(tokenCalls).toHaveLength(4);
    } finally {
      restore.restore();
    }
  });

  it("keys the cache by the key itself, so a rotated key never reuses a token", WORKERS, async () => {
    const owner = account();
    await labels(mailbox({}, owner), context(identity("alice")));
    await labels(mailbox({}, { ...owner, privateKey: ROTATED_KEY }), context(identity("alice")));
    expect(tokenCalls).toHaveLength(2);
  });

  it("stays bounded, dropping the oldest token first", { ...NODE, timeout: 60_000 }, async () => {
    const connector = mailbox({ subject: (who: AuthenticatedIdentity) => `${who.principal?.id}@org.example` });
    await labels(connector, context(identity("first")));
    for (let index = 0; index < 512; index += 1) {
      await labels(connector, context(identity(`user${index}`)));
    }
    expect(tokenCalls).toHaveLength(513);
    await labels(connector, context(identity("user511")));
    expect(tokenCalls).toHaveLength(513);
    await labels(connector, context(identity("first")));
    expect(tokenCalls).toHaveLength(514);
  });

  it("shares a refusal from Google with everyone waiting on it", NODE, async () => {
    const held = deferred();
    tokenReplies.push(held.reply);
    const connector = mailbox();
    const pending = [1, 2].map(() => labels(connector, context(identity("alice"))).catch((error) => error));
    await vi.waitFor(() => expect(tokenCalls).toHaveLength(1));
    held.release(Response.json({ error: "unauthorized_client" }, { status: 401 }));
    const failures = await Promise.all(pending);
    expect(failures.map((error) => error.code)).toEqual(["provider_permission_denied", "provider_permission_denied"]);
    expect(tokenCalls).toHaveLength(1);
  });

  it("stops waiting on another caller's mint at its deadline", NODE, async () => {
    tokenReplies.push(deferred().reply);
    const connector = mailbox();
    const short = context(identity("alice"));
    short.timeoutMs = 50;
    // The owner's request hangs and never settles its flight.
    void labels(connector, short).catch(() => undefined);
    await vi.waitFor(() => expect(tokenCalls).toHaveLength(1));
    await labels(connector, context(identity("alice")));
    expect(tokenCalls).toHaveLength(2);
  });

  it("INV-9: the fresh token for a read's replay never clears another request's 401", NODE, async () => {
    apiReplies.push(
      () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
      () => Response.json({ files: [] }),
    );
    const files = drive("files", { purpose: "Shared files", serviceAccount: account(), subject: "alice@org.example" });
    const tickets = guardedFetch({
      provider: "Tickets",
      baseUrl: "https://tickets.example",
      authenticate: () => ({}),
      maxResponseBytes: 1024,
      fetch: async () => new Response(null, { status: 401 }),
    });
    // A direct write that sends a Tickets POST, then reads Drive, then fails.
    const mixed = api("mixed", {
      tools: [
        {
          name: "create",
          description: "Create a ticket and look up its file",
          annotations: { readOnlyHint: false },
          handler: async (_args, ctx) => {
            await tickets({ method: "POST", path: "/items" }, ctx, () => {
              throw new ConnectorCallError("auth_required", "Tickets rejected its token.");
            }).catch(() => undefined);
            await files.callTool("search_files", {}, ctx);
            throw new ConnectorCallError("unavailable", "A later failure.");
          },
        },
      ],
    });
    const failure = await mixed.callTool("create", {}, context(identity("alice"))).catch((error: unknown) => error);
    expect(classifyCallError(failure)).toMatchObject({
      code: "auth_required",
      retryable: false,
      writeOutcome: "unknown",
      message:
        "Tickets rejected its token. The write was sent before Tickets rejected its credential, so whether it took " +
        "effect is unknown: check the target before repeating it.",
    });
    expect(apiCalls.map(({ method, authorization }) => `${method} ${authorization}`)).toEqual([
      "GET Bearer token-1",
      "GET Bearer token-2",
    ]);
  });

  it("INV-9: an auxiliary read inside a write stops on 401 before sending the draft write", NODE, async () => {
    apiReplies.push(
      () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
      () =>
        Response.json({
          id: "d1",
          message: {
            id: "m1",
            threadId: "t1",
            payload: { mimeType: "text/plain", headers: [{ name: "To", value: "bob@org.example" }], body: {} },
          },
        }),
      () => Response.json({ error: { code: 503, message: "Backend Error" } }, { status: 503 }),
    );
    // A write call never replays even its auxiliary GET (0010 B.2).
    const restoreTransport = installOwnedTransport();
    try {
      const failure = await mailbox()
        .callTool("update_draft", { draftId: "d1", body: "Revised." }, context(identity("alice")))
        .catch((error: unknown) => error);
      const error = classifyCallError(failure);
      expect(error).toMatchObject({ code: "auth_required", retryable: false });
      expect(error.message).toContain("Google rejected a freshly minted delegated token");
      expect(error).not.toHaveProperty("writeOutcome");
      expect(error).not.toHaveProperty("reconciliationRequired");
      expect(isKnownProviderFailure(failure)).toBe(true);
      expect(
        classifyWriteOutcome({ ok: false, dispatched: true, answered: isKnownProviderFailure(failure), error }),
      ).toBe("failed");
      expect(apiCalls.map(({ method, authorization }) => `${method} ${authorization}`)).toEqual(["GET Bearer token-1"]);
      expect(apiCalls.filter(({ method }) => method === "POST" || method === "PUT")).toHaveLength(0);
      expect(tokenCalls).toHaveLength(1);
    } finally {
      restoreTransport.restore();
    }
  });
});

describe("Workspace served classification on unauthorized requests", () => {
  // Kit-built Workspace writes go through the Node owned transport that listen() installs.
  beforeEach(() => {
    installOwnedTransport();
  });

  it("INV-9: honors classification: { gmail: { list_labels: write } } for a GET answered 401", NODE, async () => {
    apiReplies.push(
      () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
      () => Response.json({ labels: [] }),
    );
    const connector = gmail("gmail", { purpose: "Mail", serviceAccount: account(), subject: "alice@example.com" });
    const registry = makeRegistry([connector], { classification: { gmail: { list_labels: "write" } } });
    const tools = createMetaTools(registry, "https://connecta.example");
    const result = await tools.callDestructiveTool({ address: "gmail.list_labels", args: {} });
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: {
        code: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
        reconciliationRequired: true,
        nextAction: { tool: "authorize_connector", arguments: { connector: "gmail" } },
      },
    });
    expect(apiCalls.map(({ method, authorization }) => ({ method, authorization }))).toEqual([
      { method: "GET", authorization: "Bearer token-1" },
    ]);
    expect(tokenCalls).toHaveLength(1);
    // A deliberate repeat is a new call and uses a fresh token.
    expect((await tools.callDestructiveTool({ address: "gmail.list_labels", args: {} })).isError).toBeFalsy();
    expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);

    // Every multi-request mail read also completes when served as a write.
    // Distinct body and row steps must survive more than one summary or body.
    const stored = (id: string) => ({
      id,
      threadId: "t1",
      payload: { mimeType: "text/plain", body: { attachmentId: "body", size: 3 } },
    });
    const body = { data: "YWJj", size: 3 };
    const messages = [stored("m1"), stored("m2"), stored("m3")];
    const thread = { id: "t1", messages };
    const draft = { id: "d1", message: stored("m1") };
    for (const [tool, args, replies] of [
      ["get_message", { messageId: "m1" }, [stored("m1"), body]],
      ["get_draft", { draftId: "d1" }, [draft, body]],
      [
        "get_attachment",
        { messageId: "m1", partId: "1" },
        [
          {
            id: "m1",
            payload: { partId: "1", mimeType: "text/plain", filename: "a.txt", body: { attachmentId: "a1", size: 3 } },
          },
          body,
        ],
      ],
      ["get_thread", { threadId: "t1" }, [thread, body, body, body]],
      ["search_threads", { limit: 2 }, [{ threads: [{ id: "t1" }, { id: "t2" }] }, thread, { ...thread, id: "t2" }]],
      ["list_drafts", { limit: 2 }, [{ drafts: [{ id: "d1" }, { id: "d2" }] }, draft, { ...draft, id: "d2" }]],
    ] as const) {
      let expected;
      for (const served of ["read", "write"] as const) {
        apiReplies.push(...replies.map((reply) => () => Response.json(reply)));
        const meta = createMetaTools(
          makeRegistry([connector], { classification: { gmail: { [tool]: served } } }),
          "https://connecta.example",
        );
        const sent = apiCalls.length;
        const answer = await (served === "write" ? meta.callDestructiveTool : meta.callTool)({
          address: `gmail.${tool}`,
          args,
        });
        expect(answer.isError, `${tool}: ${JSON.stringify(answer.structuredContent)}`).toBeFalsy();
        expect(apiCalls.slice(sent).map((call) => call.method)).toEqual(replies.map(() => "GET"));
        if (served === "read") expected = answer.content;
        else expect(answer.content, tool).toEqual(expected);
      }
    }
  });

  it(
    "INV-1 INV-9: a read override on a declared write POST still sends once and never replays after 401",
    NODE,
    async () => {
      apiReplies.push(
        () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
        () => Response.json({ id: "draft-1", message: { id: "message-1", threadId: "thread-1" } }),
      );
      const connector = gmail("gmail", { purpose: "Mail", serviceAccount: account(), subject: "alice@example.com" });
      const registry = makeRegistry([connector], { classification: { gmail: { create_draft: "read" } } });
      const tools = createMetaTools(registry, "https://connecta.example");
      const refused = await tools.callTool({ address: "gmail.create_draft", args: { body: "Draft text" } });
      expect(refused.structuredContent).toMatchObject({ error: { code: "destructive_tool_requires_approval" } });
      expect(apiCalls).toEqual([]);
      const result = await tools.callDestructiveTool({
        address: "gmail.create_draft",
        args: { body: "Draft text" },
      });
      expect(result.structuredContent).toMatchObject({ ok: false, error: { code: "auth_required", retryable: false } });
      expect(apiCalls.map(({ method, authorization }) => ({ method, authorization }))).toEqual([
        { method: "POST", authorization: "Bearer token-1" },
      ]);
      expect(apiCalls[0]!.body).toBeTypeOf("string");
      expect(tokenCalls).toHaveLength(1);
    },
  );

  it.each([503, "reset"] as const)(
    "INV-9: a write-classified Google GET's %s stays an unknown outcome",
    NODE,
    async (answer) => {
      apiReplies.push(() => {
        if (answer === "reset") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        return Response.json({ error: { code: 503 } }, { status: 503 });
      });
      const registry = makeRegistry(
        [gmail("gmail", { purpose: "Mail", serviceAccount: account(), subject: "alice@example.com" })],
        { classification: { gmail: { list_labels: "write" } } },
      );
      const result = await createMetaTools(registry, "https://connecta.example").callDestructiveTool({
        address: "gmail.list_labels",
        args: {},
      });
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: { code: "connector_call_failed", retryable: false },
      });
      expect(apiCalls).toHaveLength(1);
      // Forms reads that send two requests declare a step for each: served as
      // writes, both GETs leave once and the call answers as on a read.
      const paired = createMetaTools(
        makeRegistry(
          [forms("workspace", { purpose: "Forms", serviceAccount: account(), subject: "alice@example.com" })],
          { classification: { workspace: { list_responses: "write", get_response: "write" } } },
        ),
        "https://connecta.example",
      );
      for (const [tool, args] of [
        ["list_responses", { formId: "form-1" }],
        ["get_response", { formId: "form-1", responseId: "r1" }],
      ] as const) {
        const sent = apiCalls.length;
        const served = await paired.callDestructiveTool({ address: `workspace.${tool}`, args });
        expect(served.isError, JSON.stringify(served.structuredContent)).toBeFalsy();
        expect(apiCalls.slice(sent).map((call) => call.method)).toEqual(["GET", "GET"]);
      }

      const driveReads = createMetaTools(
        makeRegistry([drive("files", { purpose: "Files", serviceAccount: account(), subject: "alice@example.com" })], {
          classification: { files: { get_file_content: "write", list_folder_items: "write" } },
        }),
        "https://connecta.example",
      );
      for (const [mimeType, payload, format, content] of [
        ["text/plain", "hello", "text", "hello"],
        ["application/pdf", new Uint8Array([1, 2, 3]), "base64", "AQID"],
        ["application/vnd.google-apps.document", "# hi", "markdown", "# hi"],
      ] as const) {
        apiReplies.push(
          () => Response.json({ id: "f1", name: "F", mimeType }),
          () => new Response(payload, { headers: { "content-type": "text/plain" } }),
        );
        const sent = apiCalls.length;
        const served = await driveReads.callDestructiveTool({
          address: "files.get_file_content",
          args: { fileId: "f1" },
        });
        expect(served.isError, JSON.stringify(served.structuredContent)).toBeFalsy();
        const block = served.content[0];
        expect(block?.type).toBe("text");
        expect(JSON.parse(block?.type === "text" ? block.text : "null")).toMatchObject({ format, content });
        expect(apiCalls.slice(sent).map((call) => call.method)).toEqual(["GET", "GET"]);
      }
      apiReplies.push(
        () => Response.json({ id: "folder-1", mimeType: "application/vnd.google-apps.folder" }),
        () => Response.json({ files: [{ id: "f1", name: "F" }] }),
      );
      const sent = apiCalls.length;
      const listing = await driveReads.callDestructiveTool({
        address: "files.list_folder_items",
        args: { folderId: "folder-1" },
      });
      expect(listing.isError, JSON.stringify(listing.structuredContent)).toBeFalsy();
      const block = listing.content[0];
      expect(block?.type).toBe("text");
      expect(JSON.parse(block?.type === "text" ? block.text : "null")).toMatchObject({
        items: [{ id: "f1", name: "F" }],
      });
      expect(apiCalls.slice(sent).map((call) => call.method)).toEqual(["GET", "GET"]);
    },
  );

  it.each([
    ["gmail", gmail, "create_draft", { body: "Draft text" }],
    ["drive", drive, "create_folder", { name: "Example" }],
    ["docs", docs, "create_document", { title: "Example" }],
    ["forms", forms, "create_form", { title: "Example" }],
    ["sheets", sheets, "create_spreadsheet", { title: "Example" }],
    ["slides", slides, "create_presentation", { title: "Example" }],
    ["meet", meet, "create_space", { accessType: "TRUSTED" }],
    ["people", people, "create_contact_group", { name: "Example" }],
    ["calendar", calendar, "quick_add_event", { text: "Lunch tomorrow at noon" }],
  ] as const)(
    "INV-9: %s preserves the write's authorization verdict and unknown outcome through recovery advice",
    NODE,
    async (_name, provider, tool, args) => {
      apiReplies.push(() => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }));
      const registry = makeRegistry([
        provider("workspace", { purpose: "Files", serviceAccount: account(), subject: "alice@example.com" }),
      ]);
      const result = await createMetaTools(registry, "https://connecta.example").callDestructiveTool({
        address: `workspace.${tool}`,
        args,
      });
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: "auth_required",
          retryable: false,
          writeOutcome: "unknown",
          reconciliationRequired: true,
          nextAction: { tool: "authorize_connector", arguments: { connector: "workspace" } },
        },
      });
      expect(apiCalls).toHaveLength(1);
      expect(tokenCalls).toHaveLength(1);
      // A program's call meets the same catalog schema before any handler:
      // an undeclared argument is refused and nothing is minted or sent.
      const connecta = createTestConnecta({
        connectors: [
          provider("workspace", { purpose: "Files", serviceAccount: account(), subject: "alice@example.com" }),
        ],
        auth: machineAuth("service-secret"),
        executor: scriptedExecutor(async (fns) =>
          fns.call!(`workspace.${tool}`, { ...args, undeclared: true }).catch((error) =>
            String((error as { code?: string }).code ?? error),
          ),
        ),
        logger: silentLogger,
      });
      const program = (
        await readJsonRpc(
          await connecta.fetch(
            mcpRpc(
              "tools/call",
              { name: "execute_code", arguments: { code: "async () => null" } },
              { token: "service-secret" },
            ),
          ),
        )
      ).result;
      expect(JSON.stringify(program.structuredContent)).toContain("invalid_args");
      expect(apiCalls).toHaveLength(1);
      expect(tokenCalls).toHaveLength(1);
      await connecta.close();
      if (_name === "forms") {
        // The product's indexed methods cross native and program boundaries
        // with the same delegated subject, admission and write-once verdict.
        const storage = memoryStorage();
        const native = createTestConnecta({
          connectors: [
            forms("workspace", { purpose: "Forms", serviceAccount: account(), subject: "alice@example.com" }),
          ],
          agents: ["assistant"],
          storage,
          accessTokens: accessTokens(storage),
          logger: silentLogger,
          pools: {
            native: { tools: ["workspace"], members: ["agent:assistant"], surface: "native" },
            reads: { tools: ["workspace"], members: ["agent:assistant"], surface: "native", readOnly: true },
          },
          executor: scriptedExecutor(async (fns) => fns.call!("workspace.forms_api_read", { path: "/forms/f" })),
        });
        const token = await issueAgentToken(storage, "assistant");
        const rpc = async (pool: string, name: string, args: object) =>
          (
            await readJsonRpc(
              await native.fetch(mcpRpc("tools/call", { name, arguments: args }, { token, agentPool: pool })),
            )
          ).result;
        try {
          apiReplies.push(() => Response.json({ formId: "f", info: { title: "Native form" } }));
          const read = await rpc("native", "workspace__forms_api_read", { path: "/forms/f" });
          expect(read.isError, JSON.stringify(read)).toBeFalsy();
          expect(JSON.stringify(read)).toContain("Native form");
          const before = apiCalls.length;
          const denied = await rpc("reads", "workspace__WRITE__forms_api_write", {
            path: "/forms",
            method: "POST",
            body: { info: { title: "Denied" } },
          });
          expect(denied.isError).toBe(true);
          const refused = await rpc("native", "workspace__WRITE__forms_api_write", {
            path: "/forms/f/watches",
            method: "POST",
            body: {},
          });
          expect(refused.isError).toBe(true);
          expect(apiCalls).toHaveLength(before);
          apiReplies.push(() => Response.json({ error: { code: 500 } }, { status: 500 }));
          const unknown = await rpc("native", "workspace__WRITE__forms_api_write", {
            path: "/forms",
            method: "POST",
            body: { info: { title: "Once" } },
          });
          expect(unknown.isError).toBe(true);
          expect(JSON.stringify(unknown)).toContain('"writeOutcome":"unknown"');
          expect(apiCalls).toHaveLength(before + 1);
          apiReplies.push(() => Response.json({ formId: "f", info: { title: "Program form" } }));
          const program = await rpc("native", "execute_code", { code: "async () => null" });
          expect(program.isError, JSON.stringify(program)).toBeFalsy();
          expect(JSON.stringify(program)).toContain("Program form");
        } finally {
          await native.close();
        }
      }
      if (_name === "drive") {
        // INV-5/9: the primary and upload connections share one delegated
        // cache. A late upload refusal must discard only its exact token,
        // never the newer token the primary connection has already minted.
        tokenCalls.length = 0;
        apiCalls.length = 0;
        const shared = drive("shared", {
          purpose: "Files",
          serviceAccount: account(),
          subject: "alice@example.com",
        });
        const ok = () => Response.json({ id: "f1", name: "File" });
        const rejected = () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 });
        const read = () => shared.callTool("get_file", { fileId: "f1" }, context(identity("alice")));
        const upload = () =>
          shared.callTool(
            "update_file_content",
            { fileId: "f1", mimeType: "text/plain", content: "Hello" },
            context(identity("alice")),
          );
        apiReplies.push(ok, ok);
        await read();
        await upload();
        expect(tokenCalls).toHaveLength(1);
        expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer token-1", "Bearer token-1"]);
        expect(new URL(apiCalls[0]!.url).pathname).toBe("/drive/v3/files/f1");
        expect(new URL(apiCalls[1]!.url).pathname).toBe("/upload/drive/v3/files/f1");

        const held = deferred();
        apiReplies.push(held.reply);
        const pending = upload().catch((error) => error);
        await vi.waitFor(() => expect(apiCalls).toHaveLength(3));
        apiReplies.push(rejected, ok);
        await read();
        expect(tokenCalls).toHaveLength(2);
        held.release(rejected());
        expect(await pending).toMatchObject({ code: "auth_required", retryable: false });
        // A refused write does not mint or resend, and its old-token discard
        // leaves token-2 available to both connections on their next calls.
        expect(tokenCalls).toHaveLength(2);
        expect(apiCalls).toHaveLength(5);
        apiReplies.push(ok, ok);
        await upload();
        await read();
        expect(tokenCalls).toHaveLength(2);
        expect(apiCalls.slice(-2).map((call) => call.authorization)).toEqual(["Bearer token-2", "Bearer token-2"]);
      }
    },
  );
});

// --- Failures -----------------------------------------------------------------------

describe("token refusals map to what fixes them, and never carry a secret", () => {
  async function refusedWith(status: number, body: unknown, headers: Record<string, string> = {}) {
    tokenReplies.push(() => Response.json(body, { status, headers }));
    const owner = account();
    const failure = await labels(mailbox({}, owner), context(identity("alice"))).catch((error) => error);
    expect(failure).toBeInstanceOf(ConnectorCallError);
    expect(failure.message).not.toContain("PRIVATE KEY");
    expect(failure.message).not.toContain(tokenCalls[0]!.assertion.split(".")[2]!.slice(0, 16));
    expect(apiCalls).toEqual([]);
    return { failure, owner };
  }

  it("names the client ID and exact scopes when delegation is not granted", NODE, async () => {
    const { failure, owner } = await refusedWith(401, {
      error: "unauthorized_client",
      error_description: "Client is unauthorized to retrieve access tokens using this method.",
    });
    expect(failure.code).toBe("provider_permission_denied");
    expect(failure.message).toContain(owner.clientId);
    expect(failure.message).toContain(GMAIL_SCOPES.join(","));
    expect(failure.message).toContain("Manage Domain Wide Delegation");
    expect(failure.message).toContain("24 hours");
  });

  it.each(["access_denied", undefined])(
    "INV-6: delegation refusal %s asks an administrator for the exact grant without token-endpoint text",
    NODE,
    async (error) => {
      const { failure } = await refusedWith(403, { error, error_description: "downstream-text-sentinel" });
      expect(failure).toMatchObject({ code: "provider_permission_denied", retryable: false });
      expect(failure.message).toContain("Manage Domain Wide Delegation");
      expect(failure.message).toContain(GMAIL_SCOPES.join(","));
      expect(failure.message).not.toContain("downstream-text-sentinel");
    },
  );

  it("explains invalid_grant: unknown or suspended user, deleted key, or clock skew", NODE, async () => {
    const { failure } = await refusedWith(400, {
      error: "invalid_grant",
      error_description: "Invalid email or User ID",
    });
    expect(failure.code).toBe("auth_required");
    // The step, the host, and the code; never the server's description (#695).
    expect(failure.message).toContain(
      "The token request to https://oauth2.googleapis.com was answered HTTP 400 with OAuth error invalid_grant",
    );
    expect(failure.message).not.toContain("Invalid email or User ID");
    expect(failure.message).toMatch(/suspended/);
    expect(failure.message).toMatch(/clock/);
  });

  it("withholds the token endpoint's description on every refusal (#695)", NODE, async () => {
    const planted = "planted-secret-7f3a9c";
    for (const [status, error] of [
      [401, "unauthorized_client"],
      [400, "invalid_grant"],
      [401, "invalid_client"],
      [429, "rate_limit_exceeded"],
      [503, "temporarily_unavailable"],
      [400, `${planted}_code`],
    ] as const) {
      const { failure } = await refusedWith(status, { error, error_description: `refused ${planted}` });
      expect(failure.message).toContain(
        `The token request to https://oauth2.googleapis.com was answered HTTP ${status}`,
      );
      expect(`${String(failure)} ${failure.stack ?? ""} ${JSON.stringify({ ...failure })}`).not.toContain(planted);
    }
  });

  it("passes on Google's wait and its outages as retryable", NODE, async () => {
    const limited = await refusedWith(429, { error: "rate_limit_exceeded" }, { "Retry-After": "7" });
    expect(limited.failure).toMatchObject({ code: "rate_limited", retryAfterMs: 7000 });
    const down = await refusedWith(503, {});
    expect(down.failure).toMatchObject({ code: "unavailable", retryable: true });
  });

  it("refuses a success that carries no token", NODE, async () => {
    const { failure } = await refusedWith(200, { token_type: "Bearer" });
    expect(failure.code).toBe("connector_call_failed");
  });
});

describe("API refusals map by Google's reason codes", () => {
  // The kit passes only bounded token facts to its detail mapper. These replace
  // assertions against the legacy client's private googleReasonsOf WeakMap.
  let detail: MockInstance<typeof gmailErrors.detail>;
  beforeEach(() => {
    detail = vi.spyOn(gmailErrors, "detail");
  });
  const displayedReasons = () => detail.mock.calls.at(-1)?.[0].facts.reasons ?? [];
  async function apiFailure(status: number, error: Record<string, unknown>) {
    apiReplies.push(() => Response.json({ error: { code: status, ...error } }, { status }));
    return await labels(mailbox(), context(identity("alice"))).catch((failure) => failure);
  }

  it.each([undefined, "value"] as const)(
    "INV-6: scope recovery reaches the agent in %s mode while Google prose stays out of operator sinks",
    NODE,
    async (resultMode) => {
      apiReplies.push(() =>
        Response.json(
          {
            error: {
              code: 403,
              message: "downstream-text-sentinel",
              details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
            },
          },
          { status: 403 },
        ),
      );
      const warn = vi.fn();
      const target = activitySink();
      const registry = makeRegistry([mailbox({ subject: "alice@org.example" })], { logger: { ...silentLogger, warn } });
      const result = await createMetaTools(registry, "https://connecta.example", {
        activity: target.activity,
      }).callTool({
        address: "mail.list_labels",
        ...(resultMode === undefined ? {} : { resultMode }),
      });
      const text = JSON.parse(result.content[0]!.text);
      expect(result.isError).toBe(true);
      expect(text).toEqual(result.structuredContent);
      expect(text).toMatchObject({
        ok: false,
        error: {
          code: "provider_permission_denied",
          retryable: false,
          message: expect.stringContaining(GMAIL_SCOPES.join(",")),
          retry: expect.stringContaining("administrator"),
        },
      });
      expect(text.error.message).toContain("Admin console");
      expect(text.error.message).toContain("downstream-text-sentinel");
      expect(text.error).not.toHaveProperty("nextAction");
      expect(apiCalls).toHaveLength(1);
      expect(tokenCalls).toHaveLength(1);
      expect(target.events).toHaveLength(1);
      expect(
        JSON.stringify([warn.mock.calls, target.events, await registry.statusFor("mail", "https://connecta.example")]),
      ).not.toContain("downstream-text-sentinel");
    },
  );

  it("reports a refused precondition neutrally, with Google's own words for which", NODE, async () => {
    // The same reason means a user without Gmail and a stale write elsewhere,
    // so the classification asserts neither; Google's message says which.
    const failure = await apiFailure(400, {
      message: "Mail service not enabled",
      status: "FAILED_PRECONDITION",
      errors: [{ reason: "failedPrecondition" }],
    });
    expect(failure.code).toBe("connector_call_failed");
    expect(failure.message).toContain("Mail service not enabled");
    expect(failure.message).toContain("Google refused the request's precondition");
    expect(failure.message).not.toMatch(/disabled/);
  });

  it("names a disabled API by Google's reason, whatever status carries it", NODE, async () => {
    const failure = await apiFailure(400, {
      message: "Gmail API has not been used in project 1 before or it is disabled.",
      status: "FAILED_PRECONDITION",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
    });
    expect(failure.code).toBe("connector_call_failed");
    expect(failure.message).toContain("Gmail API is not enabled");
  });

  it.each([
    ["exportSizeLimitExceeded", "larger than Google will export"],
    ["domainPolicy", "domain policy forbids"],
    ["insufficientFilePermissions", "does not have the permission on this item"],
  ])("names a 403 %s precisely", NODE, async (reason, words) => {
    const failure = await apiFailure(403, {
      message: "The caller does not have permission",
      status: "PERMISSION_DENIED",
      errors: [{ reason, domain: "global" }],
    });
    expect(failure).toMatchObject({
      code: reason === "exportSizeLimitExceeded" ? "connector_call_failed" : "provider_permission_denied",
      retryable: false,
    });
    expect(failure.message).toContain(words);
    expect(displayedReasons()).toEqual([reason, "PERMISSION_DENIED"]);
  });

  it("maps either rate-limit reason to rate_limited, whatever the status", NODE, async () => {
    const standard = googleErrors({ ...DRIVE, notFound: "ambiguous" }, { standard: true, revisionConflicts: true });
    const map = { classification: "read" as const, dispatches: [] };
    expect(standard.meanings).toMatchObject({ unknownId: "connector_call_failed", provesAbsence: false });
    expect(standard.bodyFailures?.statusOnly).toEqual([]);
    expect(toConnectorCallError(new UnreadableBody({ readFailed: true }), standard, map).message).toBe(
      "Google Drive's response could not be read completely.",
    );
    for (const [status, code] of [
      [400, "invalid_args"],
      [422, "invalid_args"],
      [429, "rate_limited"],
      [500, "unavailable"],
      [404, "connector_call_failed"],
    ] as const) {
      const error = toConnectorCallError(
        new StatusFailure({
          status,
          headers: new Headers(),
          body: undefined,
          operation: { method: "GET", template: "/files/:id" },
        }),
        standard,
        map,
      );
      expect(error.code).toBe(code);
      expect(error.message).toContain(`Google Drive returned HTTP ${status}.`);
    }
    const gmailStandard = googleErrors({ ...DRIVE, provider: "Gmail", notFound: "absent" }, { standard: true });
    expect(gmailStandard.meanings).toMatchObject({ unknownId: "not_found", provesAbsence: true, conflicts: [] });

    for (const reason of ["rateLimitExceeded", "userRateLimitExceeded"]) {
      const failure = await apiFailure(403, { message: "Rate Limit Exceeded", errors: [{ reason }] });
      expect(failure.code).toBe("rate_limited");
      expect(displayedReasons()).toEqual([reason]);
    }
  });

  it("exposes Google's reasons sanitized and bounded, never its words", NODE, async () => {
    const failure = await apiFailure(403, {
      message: "secret-bearing prose about file Q3-payroll.xlsx",
      status: "PERMISSION_DENIED",
      errors: [
        { reason: "cannotDownloadAbusiveFile", message: "prose" },
        { reason: "has spaces; and punctuation" },
        { reason: "x".repeat(129) },
        { reason: 42 },
        ...Array.from({ length: 10 }, (_, index) => ({ reason: `extra${index}` })),
      ],
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "cannotDownloadAbusiveFile" }],
    });
    expect(failure).toMatchObject({ code: "provider_permission_denied", retryable: false });
    const reasons = displayedReasons();
    expect(reasons).toEqual([
      "cannotDownloadAbusiveFile",
      "extra0",
      "extra1",
      "extra2",
      "extra3",
      "extra4",
      "extra5",
      "extra6",
    ]);
    expect(reasons).toHaveLength(8);
    expect(reasons).not.toContain("has spaces; and punctuation");
    expect(reasons).not.toContain("x".repeat(129));
    expect(JSON.stringify(reasons)).not.toContain("payroll");
  });
});

// --- Non-JSON requests ----------------------------------------------------------------

describe("the shared client reads bytes and text for the products that need them", () => {
  beforeEach(() => {
    installOwnedTransport();
  });

  it("decodes text in the charset the response declares", NODE, async () => {
    apiReplies.push(
      () =>
        new Response(new Uint8Array([67, 97, 102, 0xe9]), {
          headers: { "Content-Type": "text/plain; charset=iso-8859-1" },
        }),
    );
    const result = await client().text(
      {
        method: "GET",
        path: "/files/f1/export",
        template: "/files/{fileId}/export",
        query: { mimeType: "text/plain" },
      },
      context(),
    );
    expect(result).toEqual({
      text: "Café",
      contentType: "text/plain; charset=iso-8859-1",
      truncated: false,
      status: 200,
      contentRange: undefined,
    });
  });

  describe("a revision-guarded write", () => {
    const stale = (status: number, reason: string) => () =>
      Response.json(
        {
          error: {
            code: status,
            message: "The required revision ID 'r1' does not match the latest revision.",
            status: reason,
          },
        },
        { status },
      );
    const write = { method: "PATCH" as const, path: "/files/f1", template: "/files/{fileId}", body: { name: "Plan" } };

    it.each([
      [400, "FAILED_PRECONDITION"],
      [409, "ABORTED"],
    ])("maps HTTP %i %s to conflict with fixed words", NODE, async (status, reason) => {
      apiReplies.push(stale(status, reason));
      const failure = await client()
        .json(write, context(), { revisionGuarded: true })
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ConnectorCallError);
      expect(failure).toMatchObject({
        code: "conflict",
        retryable: false,
        message: "Google Drive refused the write because the item changed after the revision it named.",
      });
      // Its advice to send it again is a segment of its own, composed at output.
      expect(classifyCallError(failure).message).toBe(
        "Google Drive refused the write because the item changed after the revision it named. Re-read it for the current revision, reapply the change, and retry.",
      );
    });

    it("applies to bytes and text requests too", NODE, async () => {
      apiReplies.push(stale(400, "FAILED_PRECONDITION"), stale(409, "ABORTED"));
      const drive = client();
      await expect(drive.bytes(write, context(), undefined, { revisionGuarded: true })).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(drive.text(write, context(), "text/plain", { revisionGuarded: true })).rejects.toMatchObject({
        code: "conflict",
      });
    });

    it("leaves an unflagged request exactly as before", NODE, async () => {
      apiReplies.push(stale(400, "FAILED_PRECONDITION"), stale(409, "ABORTED"));
      const drive = client();
      await expect(drive.json(write, context())).rejects.toMatchObject({ code: "connector_call_failed" });
      await expect(drive.json(write, context(), {})).rejects.toMatchObject({ code: "connector_call_failed" });
    });

    // Google's specific reason outranks the guard: a guarded write refused
    // because the API is off, a quota ran out, or a policy forbids it must
    // say so, never "re-read and retry".
    it.each([
      ["SERVICE_DISABLED", 400, "FAILED_PRECONDITION", "connector_call_failed", "is not enabled"],
      ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", 400, "FAILED_PRECONDITION", "provider_permission_denied", "lacks a scope"],
      ["rateLimitExceeded", 409, "ABORTED", "rate_limited", "wait before retrying"],
    ])("lets %s outrank the guard on HTTP %i %s", NODE, async (reason, status, canonical, code, words) => {
      apiReplies.push(() =>
        Response.json(
          {
            error: {
              code: status,
              message: "Refused.",
              status: canonical,
              details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }],
            },
          },
          { status },
        ),
      );
      const failure: any = await client()
        .json(write, context(), { revisionGuarded: true })
        .catch((error) => error);
      expect(failure).toMatchObject({ code });
      expect(classifyCallError(failure).message).toContain(words);
    });

    it("does not turn an unrelated refusal into a conflict", NODE, async () => {
      apiReplies.push(() =>
        Response.json(
          { error: { code: 400, message: "Invalid requests[0]", status: "INVALID_ARGUMENT" } },
          { status: 400 },
        ),
      );
      await expect(client().json(write, context(), { revisionGuarded: true })).rejects.toMatchObject({
        code: "invalid_args",
      });
    });
  });

  describe("how far a failed request got, and what that means for retrying it", () => {
    /** A 200 whose body breaks off partway, as a dropped socket does. */
    const brokenReply = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":'));
            controller.error(new TypeError("other side closed"));
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const write = { method: "POST" as const, path: "/files", template: "/files", body: { name: "Plan" } };
    const read = { method: "GET" as const, path: "/files/f1", template: "/files/{fileId}" };
    const failing = (promise: Promise<unknown>) =>
      promise.then(
        () => expect.unreachable(),
        (error) => error,
      );

    it("before-send: nothing left, nothing happened", NODE, async () => {
      const mapped = client(1024, () => "alice@org.example");
      const unadmitted = await failing(mapped.json(write, context()));
      expect(unadmitted.code).toBe("auth_required");
      expect(outcomeOf(unadmitted)).toEqual({ dispatched: false, phase: "before-send" });

      // The kit's closed operation review rejects a path no tool declares.
      const undeclared = await failing(
        client().json({ method: "POST", path: "/undeclared", template: "/undeclared" }, context()),
      );
      expect(undeclared).toMatchObject({ code: "invalid_args", retryable: false });
      expect(apiCalls).toEqual([]);
      expect(tokenCalls).toEqual([]);
    });

    it("reading-body: a broken 2xx preserves the write outcome and recovery phase", NODE, async () => {
      apiReplies.push(brokenReply, brokenReply, brokenReply);
      const drive = client();

      const accepted = await failing(drive.json(write, context()));
      expect(accepted).toMatchObject({
        code: "connector_call_failed",
        retryable: false,
        writeOutcome: "unknown",
      });
      expect(outcomeOf(accepted)).toEqual({ dispatched: true, status: 200, phase: "reading-body" });

      // The same for a write through bytes(), whose read is not JSON.
      const viaBytes = await failing(
        drive.bytes({ ...write, method: "PATCH", path: "/files/f1", template: "/files/{fileId}" }, context()),
      );
      expect(viaBytes).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(outcomeOf(viaBytes)).toMatchObject({ status: 200, phase: "reading-body" });

      // A read broken off the same way keeps its unreadable-body refusal.
      const reread = await failing(drive.bytes(read, context()));
      // The kit's UnreadableBody verdict is non-retryable for reads too.
      expect(reread).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(reread.message).toBe("Google Drive's response could not be read completely.");
      expect(outcomeOf(reread)).toEqual({ dispatched: true, status: 200, phase: "reading-body" });
    });

    it("reading-body: an overflowing 2xx or a redirect after a write is never a retryable refusal", NODE, async () => {
      apiReplies.push(
        () => new Response(new Uint8Array(4096), { status: 200 }),
        () => new Response(null, { status: 303, headers: { Location: "https://elsewhere.example/" } }),
        () => new Response(new Uint8Array(4096), { status: 200 }),
      );
      const drive = client(1024);

      const overflow = await failing(drive.json(write, context()));
      expect(overflow).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(overflow).toMatchObject({ writeOutcome: "unknown" });
      expect(outcomeOf(overflow)).toEqual({ dispatched: true, status: 200, phase: "reading-body" });
      expect(failureRecord({}, overflow).httpStatus).toBe(200);

      const redirected = await failing(
        drive.json({ ...write, method: "DELETE", path: "/files/f1", template: "/files/{fileId}" }, context()),
      );
      expect(redirected).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(redirected).toMatchObject({ writeOutcome: "unknown" });
      expect(redirected.message).not.toContain("probably applied");
      expect(outcomeOf(redirected)).toEqual({ dispatched: true, status: 303, phase: "redirected" });

      // A read that overflows keeps its own, unchanged refusal.
      const big = await failing(drive.bytes(read, context()));
      expect(big.message).toContain("1024-byte");
      expect(outcomeOf(big)).toEqual({ dispatched: true, status: 200, phase: "reading-body" });
      expect(failureRecord({}, big).httpStatus).toBe(200);
    });

    it("refused: an error status stays a refusal when its body is past the ceiling", NODE, async () => {
      apiReplies.push(() => new Response(new Uint8Array(4096), { status: 403, headers: { "Content-Length": "4096" } }));
      const failure = await failing(client(1024).json(write, context()));
      expect(failure).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(failure.message).toContain("1024-byte response ceiling");
      expect(failure.message).not.toContain("probably applied");
      expect(outcomeOf(failure)).toEqual({ dispatched: true, status: 403, phase: "reading-body" });
      expect(failureRecord({}, failure).httpStatus).toBe(403);
    });

    it(
      "reading-body: keeps a stream's or parser's error, and the body it quotes, out of every failure (#695)",
      NODE,
      async () => {
        const planted = "planted-secret-7f3a9c";
        const quoting = () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`{"echo":"${planted}`));
                controller.error(new TypeError(`other side closed after ${planted}`));
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        const malformed = () =>
          new Response(`${planted} is not json`, { headers: { "Content-Type": "application/json" } });
        apiReplies.push(quoting, quoting, malformed, malformed);
        const drive = client();
        const failures = [
          await failing(drive.json(write, context())),
          await failing(drive.json(read, context())),
          await failing(drive.json(write, context())),
          await failing(drive.json(read, context())),
        ];
        expect(failures.map((failure) => [failure.code, failure.retryable])).toEqual([
          ["connector_call_failed", false],
          ["connector_call_failed", false],
          ["connector_call_failed", false],
          ["connector_call_failed", false],
        ]);
        for (const failure of failures) {
          expect(failure.cause).toBeUndefined();
          expect(outcomeOf(failure)).toMatchObject({ status: 200, phase: "reading-body" });
          expect(`${String(failure)} ${failure.stack ?? ""} ${JSON.stringify({ ...failure })}`).not.toContain(planted);
        }
      },
    );

    it("refuses an oversized 401 body without renewing or replaying the read", NODE, async () => {
      apiReplies.push(
        () => new Response(new Uint8Array(4096), { status: 401, headers: { "Content-Length": "4096" } }),
        () => Response.json({ id: "f1" }),
      );
      const failure = await failing(client(1024).json(read, context()));
      expect(failure).toMatchObject({ code: "connector_call_failed", retryable: false });
      expect(failure.message).toContain("1024-byte response ceiling");
      expect(outcomeOf(failure)).toEqual({ dispatched: true, status: 401, phase: "reading-body" });
      expect(failureRecord({}, failure).httpStatus).toBe(401);
      expect(tokenCalls).toHaveLength(1);
      expect(apiCalls.map((entry) => entry.authorization)).toEqual(["Bearer token-1"]);
    });

    describe("a cancellation that lands after Google's status", () => {
      function cancelledOnAnswer(reply: () => Response) {
        const controller = new AbortController();
        apiReplies.push(() => {
          const response = reply();
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                pull() {
                  controller.abort(new Error("caller left"));
                },
              },
              { highWaterMark: 0 },
            ),
            { status: response.status, headers: response.headers },
          );
        });
        return context(undefined, controller.signal);
      }
      it.each([
        ["POST", 503],
        ["POST", 200],
      ] as const)("%s → %i keeps its dispatch status when cancelled", NODE, async (method, status) => {
        const ctx = cancelledOnAnswer(() => new Response(null, { status }));
        const drive = client(1024);
        const failure = await failing(drive.json({ method, path: "/files", template: "/files", body: {} }, ctx));
        expect(failure).toBe(ctx.signal!.reason);
        expect(drive.dispatches).toMatchObject([{ status, request: { dispatched: true, status } }]);
        expect(tokenCalls).toHaveLength(1);
        expect(apiCalls).toHaveLength(1);
      });

      it("neither refreshes nor replays a 401 once the caller has left, and keeps the 401", NODE, async () => {
        // Abort during body reading, with JSON and non-JSON headers. The
        // caller's reason wins while the ledger retains Google's 401.
        for (const request of [write, read]) {
          for (const reply of [
            () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
            () => new Response(null, { status: 401 }),
          ]) {
            tokenCalls.length = 0;
            apiCalls.length = 0;
            const ctx = cancelledOnAnswer(reply);
            const drive = client(1024);
            const failure = await failing(drive.json(request, ctx));
            expect(ctx.signal!.aborted).toBe(true);
            expect(failure).toBe(ctx.signal!.reason);
            expect(drive.dispatches).toMatchObject([{ status: 401, request: { dispatched: true, status: 401 } }]);
            expect(tokenCalls).toHaveLength(1);
            expect(apiCalls).toHaveLength(1);
            expect(apiCalls[0]!.method).toBe(request.method);
          }
        }
      });
    });
  });

  describe("a bounded read (maxBytes)", () => {
    const CHUNK = 64 * 1024;

    /** A 2 MiB body produced chunk by chunk, recording what was pulled. */
    function source(chunks = 32) {
      const seen = { pulled: 0, cancelled: false };
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (seen.pulled >= chunks) {
              controller.close();
              return;
            }
            seen.pulled += 1;
            controller.enqueue(new Uint8Array(CHUNK).fill(65));
          },
          cancel() {
            seen.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { seen, stream };
    }

    it("reads one byte past the bound, then cancels the rest of the stream unread", WORKERS, async () => {
      const { seen, stream } = source();
      apiReplies.push(
        () =>
          new Response(stream, {
            status: 206,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(32 * CHUNK),
              "Content-Range": "bytes 0-9/2097152",
            },
          }),
      );
      const result = await client(16 * 1024 * 1024).bytes(
        {
          method: "GET",
          path: "/files/f1",
          template: "/files/{fileId}",
          query: { alt: "media" },
          headers: { Range: "bytes=0-9" },
        },
        context(),
        undefined,
        { maxBytes: 10 },
      );
      expect(result.bytes).toEqual(new Uint8Array(10).fill(65));
      expect(result).toMatchObject({ truncated: true, status: 206, contentRange: "bytes 0-9/2097152" });
      // An ignored Range sent the whole file; almost none of it was read.
      await vi.waitFor(() => expect(seen.cancelled).toBe(true));
      expect(seen.pulled).toBeLessThan(4);
    });

    it("returns a capped prefix of a body past the ceiling instead of failing", NODE, async () => {
      apiReplies.push(
        () => new Response(new Uint8Array(4096).fill(66), { headers: { "Content-Length": "4096" } }),
        () => new Response(new Uint8Array(4096).fill(67), { headers: { "Content-Length": "4096" } }),
      );
      const drive = client(1024);
      const small = await drive.bytes(
        { method: "GET", path: "/files/f1", template: "/files/{fileId}" },
        context(),
        undefined,
        { maxBytes: 100 },
      );
      expect(small).toMatchObject({ truncated: true, status: 200 });
      expect(small.bytes.length).toBe(100);
      // A bound past the ceiling reads to the ceiling, and says it stopped.
      const large = await drive.bytes(
        { method: "GET", path: "/files/f1", template: "/files/{fileId}" },
        context(),
        undefined,
        { maxBytes: 5000 },
      );
      expect(large).toMatchObject({ truncated: true });
      expect(large.bytes.length).toBe(1024);
    });

    it("reports a body that fits the bound as whole", NODE, async () => {
      apiReplies.push(() => new Response("hello", { headers: { "Content-Type": "text/plain" } }));
      const result = await client().text(
        { method: "GET", path: "/files/f1", template: "/files/{fileId}" },
        context(),
        undefined,
        { maxBytes: 5 },
      );
      expect(result).toEqual({
        text: "hello",
        contentType: "text/plain",
        truncated: false,
        status: 200,
        contentRange: undefined,
      });
    });

    it("drops a code point the cut left incomplete", NODE, async () => {
      apiReplies.push(() => new Response("hé!", { headers: { "Content-Type": "text/plain; charset=utf-8" } }));
      const result = await client().text(
        { method: "GET", path: "/files/f1", template: "/files/{fileId}" },
        context(),
        undefined,
        { maxBytes: 2 },
      );
      expect(result).toMatchObject({ text: "h", truncated: true });
    });

    it("answers an empty file's 416 as an empty result, only when bounded", NODE, async () => {
      const empty = () =>
        new Response("Requested range not satisfiable", {
          status: 416,
          headers: { "Content-Range": "bytes */0", "Content-Type": "text/plain" },
        });
      apiReplies.push(
        empty,
        empty,
        () =>
          new Response("Requested range not satisfiable", { status: 416, headers: { "Content-Range": "bytes */100" } }),
      );
      const drive = client();
      const request = {
        method: "GET" as const,
        path: "/files/f1",
        template: "/files/{fileId}",
        query: { alt: "media" },
        headers: { Range: "bytes=0-99" },
      };
      await expect(drive.bytes(request, context(), undefined, { maxBytes: 100 })).resolves.toEqual({
        bytes: new Uint8Array(),
        truncated: false,
        status: 416,
        contentType: "text/plain",
        contentRange: "bytes */0",
      });
      // Unbounded reads behave exactly as before: a 416 is a failure.
      await expect(drive.bytes(request, context())).rejects.toMatchObject({ code: "connector_call_failed" });
      // And a 416 for a file that is not empty is still one.
      await expect(drive.bytes(request, context(), undefined, { maxBytes: 100 })).rejects.toMatchObject({
        code: "connector_call_failed",
      });
    });

    it("refuses an invalid internal prefix bound when the answer is read", NODE, async () => {
      for (const maxBytes of [-1, 1.5, Number.NaN]) {
        await expect(
          client().bytes({ method: "GET", path: "/files/f1", template: "/files/{fileId}" }, context(), undefined, {
            maxBytes,
          }),
        ).rejects.toThrow("A success prefix needs a whole byte ceiling >= 0 for bytes or >= 1 for text.");
      }
      expect(apiCalls).toHaveLength(3);
      expect(tokenCalls).toHaveLength(3);
    });
  });

  it("INV-9: a method override on a positive Google read is never replayed", NODE, async () => {
    apiReplies.push(
      () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 }),
      () => Response.json({ id: "unexpected-replay" }),
    );
    const ctx = context();
    attachCallClassification(ctx, "read");
    const error = await client()
      .json(
        {
          method: "GET",
          path: "/files/f1",
          template: "/files/{fileId}",
          headers: { "X-HTTP-Method-Override": "POST" },
        },
        ctx,
      )
      .catch((failure) => failure);
    expect(error).toMatchObject({ retryable: false, writeOutcome: "unknown" });
    expect(apiCalls).toHaveLength(1);
    expect(tokenCalls).toHaveLength(1);
  });

  it("INV-9: preserves a read POST's bytes across deliberate calls and never replays writes", NODE, async () => {
    const rejected = () => Response.json({ error: { code: 401, message: "Invalid Credentials" } }, { status: 401 });
    apiReplies.push(rejected, () => Response.json({ id: "f9" }), rejected);
    const request = {
      method: "POST" as const,
      path: "/files",
      template: "/files",
      headers: { "Content-Type": "application/octet-stream" },
      rawBody: new Uint8Array([1, 2, 3, 4]),
    };
    // A served read's physical POST is never replayable; a deliberate new
    // call sends the same bytes with the replacement delegated token.
    const readCall = context();
    attachCallClassification(readCall, "read");
    const drive = client();
    await expect(drive.json(request, readCall)).rejects.toMatchObject({ code: "auth_required", retryable: false });
    expect(apiCalls).toHaveLength(1);
    const repeatedRead = context();
    attachCallClassification(repeatedRead, "read");
    await expect(drive.json(request, repeatedRead)).resolves.toEqual({ id: "f9" });
    expect(apiCalls.map((call) => call.authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(apiCalls.map((call) => call.body)).toEqual([
      [1, 2, 3, 4],
      [1, 2, 3, 4],
    ]);
    // A write's is sent once, whatever classification is missing or says.
    for (const classification of [undefined, "write"] as const) {
      apiCalls.length = 0;
      apiReplies.push(rejected);
      const writeCall = context();
      if (classification) attachCallClassification(writeCall, classification);
      await expect(client().json(request, writeCall)).rejects.toMatchObject({
        code: "auth_required",
        retryable: false,
        writeOutcome: "unknown",
      });
      expect(apiCalls).toHaveLength(1);
    }
  });
});

// --- OAuth mode ----------------------------------------------------------------------

describe("OAuth mode: each connected Google account's own grant (#1375)", () => {
  const CLIENT = { clientId: "client-1.apps.googleusercontent.com", clientSecret: "client-secret-do-not-print" };
  const BASE = "https://connecta.example";
  const PRODUCTS = [
    ["gmail", gmail, GMAIL_SCOPES, "https://gmail.googleapis.com"],
    ["drive", drive, DRIVE_SCOPES, "https://www.googleapis.com"],
    ["docs", docs, DOCS_SCOPES, "https://docs.googleapis.com"],
    ["sheets", sheets, SHEETS_SCOPES, "https://sheets.googleapis.com"],
    ["slides", slides, SLIDES_SCOPES, "https://slides.googleapis.com"],
    ["forms", forms, FORMS_SCOPES, "https://forms.googleapis.com"],
    ["meet", meet, MEET_SCOPES, "https://meet.googleapis.com"],
    ["people", people, PEOPLE_SCOPES, "https://people.googleapis.com"],
    ["calendar", calendar, CALENDAR_SCOPES, "https://www.googleapis.com"],
  ] as const;
  const unauthorized = () =>
    Response.json({ error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } }, { status: 401 });

  /** Google's token endpoint and APIs for authorization-code grants, keyed by owner. */
  let google: {
    tokenRequests: URLSearchParams[];
    api: { url: string; method: string; authorization: string }[];
    replies: Reply[];
    codes: Map<string, string>;
    access: Map<string, string>;
    refresh: Map<string, string>;
    /** The ID token each owner's code exchange answers with, if any. */
    idTokens: Map<string, string>;
    /** The signing keys Google publishes. */
    jwks: Record<string, unknown>[];
    jwksReads: number;
    minted: number;
    /** Answers the next refresh, and lets a test act the moment it is redeemed. */
    refreshGate?: (() => "ok" | "invalid_grant") | undefined;
    /** The access token the latest code exchange issued. */
    codeAccess?: string;
    /** `expires_in` of the next tokens issued; 3599 by default. */
    expiresIn?: number | undefined;
  };
  beforeEach(() => {
    google = {
      tokenRequests: [],
      api: [],
      replies: [],
      codes: new Map(),
      access: new Map(),
      refresh: new Map(),
      idTokens: new Map(),
      jwks: [],
      jwksReads: 0,
      minted: 0,
    };
    globalThis.fetch = vi.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === GOOGLE_JWKS_URL) {
        google.jwksReads += 1;
        return Response.json({ keys: google.jwks });
      }
      if (url.href === TOKEN_URL) {
        const form = new URLSearchParams(String(init.body));
        google.tokenRequests.push(form);
        if (form.get("client_id") !== CLIENT.clientId || form.get("client_secret") !== CLIENT.clientSecret)
          return Response.json({ error: "invalid_client" }, { status: 401 });
        const grant = form.get("grant_type");
        const owner =
          grant === "authorization_code"
            ? google.codes.get(form.get("code") ?? "")
            : grant === "refresh_token"
              ? google.refresh.get(form.get("refresh_token") ?? "")
              : undefined;
        if (!owner) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const gate = grant === "refresh_token" ? google.refreshGate : undefined;
        if (gate) {
          google.refreshGate = undefined;
          if (gate() === "invalid_grant") return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        google.minted += 1;
        const access = `ya29.${owner}-${google.minted}`;
        google.access.set(access, owner);
        const refresh = grant === "authorization_code" ? `1//${owner}` : undefined;
        if (refresh) google.refresh.set(refresh, owner);
        const idToken = grant === "authorization_code" ? google.idTokens.get(owner) : undefined;
        if (grant === "authorization_code") google.codeAccess = access;
        return Response.json({
          access_token: access,
          expires_in: google.expiresIn ?? 3599,
          token_type: "Bearer",
          ...(refresh ? { refresh_token: refresh } : {}),
          ...(idToken ? { id_token: idToken } : {}),
        });
      }
      if (url.hostname === "oauth2.googleapis.com") throw new Error(`unexpected Google OAuth request ${url.href}`);
      const authorization = new Headers(init.headers).get("authorization") ?? "";
      google.api.push({ url: url.href, method: init.method ?? "GET", authorization });
      const reply = google.replies.shift();
      if (reply) return await reply();
      const owner = google.access.get(authorization.replace(/^Bearer /, ""));
      if (!owner) return unauthorized();
      return Response.json(
        url.pathname.endsWith("/labels")
          ? { labels: [{ id: "Label_1", name: `${owner} label`, type: "user" }] }
          : url.pathname.endsWith("/drafts")
            ? { id: "d1", message: { id: "m1", threadId: "t1" } }
            : { id: "f1", name: `${owner} file`, mimeType: "text/plain" },
      );
    }) as unknown as typeof fetch;
  });

  beforeEach(() => {
    installOwnedTransport();
  });

  const personal = (overrides: Record<string, unknown> = {}) =>
    gmail("mail", { purpose: "Personal mail", oauth: CLIENT, authScope: "personal", ...overrides } as Parameters<
      typeof gmail
    >[1]);

  /** The parameters Google's authorization response carries, RFC 9207 `iss` included. */
  const googleCallback = (
    code: string,
    state: string,
    scope: string,
    iss: string | null = "https://accounts.google.com",
  ) => new URLSearchParams({ state, ...(iss === null ? {} : { iss }), code, scope, authuser: "0", prompt: "consent" });

  /** Start, consent as `owner`, and finish one grant through the connector's own hooks. */
  async function connect(connector: Connector, ctx: () => ConnectorContext, owner: string): Promise<URL> {
    const started = await connector.startAuth!(ctx());
    expect(started.state).toBe("auth_required");
    const url = new URL(started.authorizationUrl!);
    const code = `4/code-${owner}-${google.codes.size}`;
    google.codes.set(code, owner);
    const state = url.searchParams.get("state")!;
    expect(await connector.verifyState!(state, ctx())).toBe(true);
    const params = googleCallback(code, state, url.searchParams.get("scope")!);
    await connector.finishAuth!(code, ctx(), params);
    return url;
  }

  describe("construction refuses a structural mistake", () => {
    const build = (overrides: Record<string, unknown>) => () =>
      gmail("mail", {
        purpose: "Personal mail",
        oauth: CLIENT,
        authScope: "personal",
        ...overrides,
      } as Parameters<typeof gmail>[1]);

    it.each([
      ["both modes", { serviceAccount: account() }, /either \{ serviceAccount, subject \}.*never both/],
      ["a subject beside OAuth", { subject: "alice@org.example" }, /never both/],
      ["no mode", { oauth: undefined, authScope: undefined }, /requires one access mode/],
      ["no authScope", { authScope: undefined }, /requires authScope: "personal".*or "shared"/],
      ["an unknown authScope", { authScope: "team" }, /requires authScope/],
      ["no client", { oauth: undefined }, /requires oauth: \{ clientId, clientSecret \}/],
      ["a client that is not an object", { oauth: "client" }, /requires oauth: \{ clientId, clientSecret \}/],
      ["an empty client id", { oauth: { ...CLIENT, clientId: " " } }, /oauth\.clientId.*non-empty string/],
      ["an unset secret", { oauth: { ...CLIENT, clientSecret: "" } }, /oauth\.clientSecret.*non-empty string/],
      ["an unknown client key", { oauth: { ...CLIENT, revoke: true } }, /oauth\.revoke/],
    ])("%s", NODE, (_name, overrides, message) => {
      expect(build(overrides)).toThrow(message);
      try {
        build(overrides)();
      } catch (error) {
        expect(String(error)).not.toContain(CLIENT.clientSecret);
      }
    });
  });

  it.each(PRODUCTS)(
    "%s requests Google's consent for exactly its scopes, keeps no subject tag and configures no revocation",
    NODE,
    async (name, factory, scopes, origin) => {
      const connector = factory(name, {
        purpose: "Personal work",
        oauth: CLIENT,
        authScope: "personal",
      } as never) as Connector;
      expect(connector.authScope).toBe("personal");
      expect(workspaceSubjectOf(connector)).toBeUndefined();
      expect(connector.description).toContain("each person's own connected Google account");
      expect(JSON.stringify(connector.usageGuide)).toContain("Google account they connected themselves");
      expect(JSON.stringify(connector.usageGuide)).not.toContain("delegation is");
      const registry = makeRegistry([connector]);
      const key = await identityStorageKey({ namespace: "synthetic", id: "alice" });
      const ctx = () => registry.scoped({ connectorIds: "all", principalKey: key }).contextFor(name, BASE);
      const url = await connect(connector, ctx, "alice");
      expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
      expect(url.searchParams.get("client_id")).toBe(CLIENT.clientId);
      expect(url.searchParams.get("scope")).toBe(scopes.join(" "));
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/callback/${name}`);
      expect(url.href).not.toContain(CLIENT.clientSecret);
      // Google documents the client credentials in the token request body.
      const exchange = google.tokenRequests.at(-1)!;
      expect(exchange.get("grant_type")).toBe("authorization_code");
      expect(exchange.get("client_secret")).toBe(CLIENT.clientSecret);
      expect(exchange.get("code_verifier")).toBeTruthy();
      expect((await connector.status!(ctx())).state).toBe("ok");
      // Disconnect removes only Connecta's grant: revoking at Google would end
      // every grant the person gave the Google Cloud project, including its
      // other OAuth clients and other connectors.
      const before = google.tokenRequests.length;
      await connector.disconnectAuth!(ctx());
      expect(google.tokenRequests).toHaveLength(before);
      expect(google.api.some((call) => call.url.includes("revoke"))).toBe(false);
      expect((await connector.status!(ctx())).state).toBe("auth_required");
      expect(origin).toMatch(/^https:\/\/[a-z]+\.googleapis\.com$/);
    },
  );

  it(
    "INV-3 INV-9: a personal grant reads as its own account, renews a read once, and never resends a write",
    NODE,
    async () => {
      installOwnedTransport();
      const connector = personal();
      const registry = makeRegistry([connector]);
      const keys = await Promise.all(["alice", "bob"].map((id) => identityStorageKey({ namespace: "synthetic", id })));
      const as = (owner: number) => () =>
        registry.scoped({ connectorIds: "all", principalKey: keys[owner]! }).contextFor("mail", BASE);

      // Before consent, a read hands back authorization and sends nothing.
      const unconnected = await labels(connector, as(0)()).catch((error: unknown) => error);
      expect(classifyCallError(unconnected).code).toBe("downstream_oauth_required");
      expect(google.api).toEqual([]);

      await connect(connector, as(0), "alice");
      await connect(connector, as(1), "bob");
      expect(JSON.stringify(await labels(connector, as(0)()))).toContain("alice label");
      expect(JSON.stringify(await labels(connector, as(1)()))).toContain("bob label");
      expect(google.api.map((call) => call.authorization)).toEqual(["Bearer ya29.alice-1", "Bearer ya29.bob-2"]);
      expect(google.api.every((call) => call.url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/"))).toBe(
        true,
      );

      // A read answered 401 renews once and is replayed once, with the fresh token.
      google.replies.push(unauthorized);
      expect(JSON.stringify(await labels(connector, as(0)()))).toContain("alice label");
      const refresh = google.tokenRequests.at(-1)!;
      expect(refresh.get("grant_type")).toBe("refresh_token");
      expect(refresh.get("refresh_token")).toBe("1//alice");
      expect(google.api.slice(-2).map((call) => call.authorization)).toEqual([
        "Bearer ya29.alice-1",
        "Bearer ya29.alice-3",
      ]);

      // A replay answered 401 again is the grant's own refusal: no third request.
      const sent = google.api.length;
      google.replies.push(unauthorized, unauthorized);
      const twice = await labels(connector, as(0)()).catch((error: unknown) => error);
      expect(classifyCallError(twice).code).toBe("downstream_oauth_required");
      expect(google.api).toHaveLength(sent + 2);

      // A write answered 401 is never sent again; its outcome is unknown.
      const writes = () => google.api.filter((call) => call.method === "POST").length;
      google.replies.push(unauthorized);
      const failure = await connector
        .callTool("create_draft", { body: "Draft text" }, as(1)())
        .catch((error: unknown) => error);
      expect(classifyCallError(failure)).toMatchObject({ retryable: false, writeOutcome: "unknown" });
      expect(writes()).toBe(1);
      // The renewed grant serves the next deliberate call.
      expect(JSON.stringify(await labels(connector, as(1)()))).toContain("bob label");
      expect(google.api.at(-1)!.authorization).toMatch(/^Bearer ya29\.bob-\d+$/);
      expect(google.api.at(-1)!.authorization).not.toBe("Bearer ya29.bob-2");
    },
  );

  it("a shared grant is one connected account for every caller", NODE, async () => {
    const connector = personal({ authScope: "shared" });
    expect(connector.authScope).toBe("shared");
    expect(connector.description).toContain("one connected Google account");
    expect(JSON.stringify(connector.usageGuide)).toContain("one Google account a maintainer connected");
    const registry = makeRegistry([connector]);
    await connect(connector, () => registry.contextFor("mail", BASE), "inbox");
    for (const id of ["alice", "bob"]) {
      const key = await identityStorageKey({ namespace: "synthetic", id });
      const ctx = registry.scoped({ connectorIds: "all", principalKey: key }).contextFor("mail", BASE);
      expect(JSON.stringify(await labels(connector, ctx))).toContain("inbox label");
    }
    expect(new Set(google.api.map((call) => call.authorization))).toEqual(new Set(["Bearer ya29.inbox-1"]));
  });

  it("words a declined scope for reconnection, not delegation", NODE, async () => {
    const connector = personal();
    const registry = makeRegistry([connector]);
    const key = await identityStorageKey({ namespace: "synthetic", id: "alice" });
    const ctx = () => registry.scoped({ connectorIds: "all", principalKey: key }).contextFor("mail", BASE);
    await connect(connector, ctx, "alice");
    google.replies.push(() =>
      Response.json(
        {
          error: {
            code: 403,
            message: "Request had insufficient authentication scopes.",
            status: "PERMISSION_DENIED",
            details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
          },
        },
        { status: 403 },
      ),
    );
    const failure = classifyCallError(await labels(connector, ctx()).catch((error: unknown) => error));
    expect(failure.code).toBe("provider_permission_denied");
    expect(failure.message).toContain("Connect the account again and allow every requested permission");
    expect(failure.message).not.toContain("domain-wide delegation");
  });

  it("Drive's upload host uses the same person's OAuth grant", NODE, async () => {
    installOwnedTransport();
    const connector = drive("files", { purpose: "Files", oauth: CLIENT, authScope: "personal" });
    const registry = makeRegistry([connector]);
    const key = await identityStorageKey({ namespace: "synthetic", id: "alice" });
    const ctx = () => registry.scoped({ connectorIds: "all", principalKey: key }).contextFor("files", BASE);
    await connect(connector, ctx, "alice");
    await connector.callTool("create_file", { name: "Notes", content: "Hello" }, ctx());
    expect(google.api.map((call) => `${call.method} ${new URL(call.url).pathname} ${call.authorization}`)).toEqual([
      "POST /upload/drive/v3/files Bearer ya29.alice-1",
    ]);
  });

  it("INV-3: agents never see a personal Google connection", NODE, async () => {
    const storage = memoryStorage();
    const connecta = createTestConnecta({
      connectors: [personal()],
      agents: ["assistant"],
      storage,
      accessTokens: accessTokens(storage),
      pools: { team: { tools: ["mail"], members: ["agent:assistant"] } },
      logger: silentLogger,
    });
    try {
      const token = await issueAgentToken(storage, "assistant");
      const listed = await readJsonRpc(await connecta.fetch(mcpRpc("tools/list", {}, { token, agentPool: "team" })));
      const call = await readJsonRpc(
        await connecta.fetch(
          mcpRpc(
            "tools/call",
            { name: "call_tool", arguments: { address: "mail.list_labels", args: {} } },
            { token, agentPool: "team" },
          ),
        ),
      );
      expect(JSON.stringify(listed)).not.toContain("mail");
      expect(call.result.isError).toBe(true);
      expect(google.api).toEqual([]);
      expect(google.tokenRequests).toEqual([]);
    } finally {
      await connecta.close();
    }
  });

  describe("accounts: which Google account an OAuth connection may bind (#1381)", () => {
    /** A personal connection whose bare person keys resolve in "synthetic", as createConnecta resolves them. */
    const restricted = (overrides: Record<string, unknown> = {}) => {
      const connector = personal(overrides);
      const restriction = accountRestrictionOf(connector);
      if (restriction) resolveAccountPeople(restriction, ["synthetic"], "test");
      return connector;
    };
    const encoder = new TextEncoder();
    const b64url = (bytes: Uint8Array | string) =>
      btoa(String.fromCharCode(...(typeof bytes === "string" ? encoder.encode(bytes) : bytes)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    type Keys = { privateKey: CryptoKey; jwk: Record<string, unknown> };
    let signer: Keys;
    let forger: Keys;
    const keyPair = async (kid: string): Promise<Keys> => {
      const pair = (await crypto.subtle.generateKey(
        { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
      return { privateKey: pair.privateKey, jwk: { kty: "RSA", n: jwk.n, e: jwk.e, kid, alg: "RS256", use: "sig" } };
    };
    beforeAll(async () => {
      signer = await keyPair("google-key-1");
      // Same kid, another key: a token Google never signed.
      forger = await keyPair("google-key-1");
    });
    beforeEach(() => {
      google.jwks = [signer.jwk];
    });

    const now = () => Math.floor(Date.now() / 1000);
    const claimsFor = (email: string, extra: Record<string, unknown> = {}) => ({
      iss: "https://accounts.google.com",
      aud: CLIENT.clientId,
      azp: CLIENT.clientId,
      sub: `sub-${email}`,
      email,
      email_verified: true,
      iat: now(),
      exp: now() + 3600,
      ...extra,
    });
    const signed = async (claims: Record<string, unknown>, keys: Keys = signer, header: object = {}) => {
      const input = `${b64url(JSON.stringify({ alg: "RS256", kid: "google-key-1", typ: "JWT", ...header }))}.${b64url(JSON.stringify(claims))}`;
      const signature = new Uint8Array(
        await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, encoder.encode(input)),
      );
      return `${input}.${b64url(signature)}`;
    };
    /** The Google account `owner`'s next consent signs into. */
    const signsInAs = async (owner: string, email: string, extra: Record<string, unknown> = {}) =>
      google.idTokens.set(owner, await signed(claimsFor(email, extra)));

    const caller = (id: string): ConnectorCaller => ({
      identity: {
        actor: { kind: "test", id, namespace: "synthetic" },
        principal: { namespace: "synthetic", id },
        interactive: true,
      },
      authenticated: true,
    });
    /** A person's view of a personal connector, as the callback route builds it. */
    const asPerson = async (registry: ReturnType<typeof makeRegistry>, id: string) => {
      const principalKey = await identityStorageKey({ namespace: "synthetic", id });
      return () => registry.scoped({ connectorIds: "all", principalKey, caller: caller(id) }).contextFor("mail", BASE);
    };
    const refusalOf = async (work: Promise<unknown>) => {
      const error = await work.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeDefined();
      return accountRefusalOf(error);
    };

    it("binds an allowed account, keeps it as the grant's label, and adds only openid and email", NODE, async () => {
      const connector = restricted({ accounts: { alice: "Alice@Org.Example" } });
      const registry = makeRegistry([connector]);
      const alice = await asPerson(registry, "alice");
      await signsInAs("alice", "alice@ORG.example");
      const url = await connect(connector, alice, "alice");
      expect(url.searchParams.get("scope")).toBe([...GMAIL_SCOPES, "openid", "email"].join(" "));
      expect(url.searchParams.get("prompt")).toBe("select_account consent");
      expect(url.searchParams.get("access_type")).toBe("offline");
      expect(await connector.status!(alice())).toEqual({ state: "ok", account: "alice@org.example" });
      expect(JSON.stringify(await labels(connector, alice()))).toContain("alice label");
      // A refresh keeps the label it renewed.
      google.replies.push(unauthorized);
      await labels(connector, alice());
      expect(google.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
      expect((await connector.status!(alice())).account).toBe("alice@org.example");
      // Without accounts, consent asks for the product's scopes alone and keeps no label.
      const open = restricted();
      const openRegistry = makeRegistry([open]);
      const bob = await asPerson(openRegistry, "bob");
      await signsInAs("bob", "bob@org.example");
      const plain = await connect(open, bob, "bob");
      expect(plain.searchParams.get("scope")).toBe(GMAIL_SCOPES.join(" "));
      expect(plain.searchParams.get("prompt")).toBe("consent");
      expect(await open.status!(bob())).toEqual({ state: "ok" });
    });

    it("refuses another account, stores nothing, and names only the expected one", NODE, async () => {
      const connector = restricted({ accounts: { alice: ["alice@org.example", { domain: "alt.example" }] } });
      const registry = makeRegistry([connector]);
      const alice = await asPerson(registry, "alice");
      await signsInAs("alice", "mallory@org.example", { hd: "org.example" });
      const refusal = await refusalOf(connect(connector, alice, "alice"));
      expect(refusal).toBeInstanceOf(OAuthAccountRefusedError);
      expect((refusal as OAuthAccountRefusedError).expected).toBe("alice@org.example or an account in alt.example");
      expect(String(refusal)).not.toContain("mallory");
      expect((await connector.status!(alice())).state).toBe("auth_required");
      const unconnected = await labels(connector, alice()).catch((error: unknown) => error);
      expect(classifyCallError(unconnected).code).toBe("downstream_oauth_required");
      // Nothing reached Google's APIs, and nothing was revoked.
      expect(google.api).toEqual([]);
      expect(google.tokenRequests.map((form) => form.get("grant_type"))).toEqual(["authorization_code"]);
    });

    it('refuses a person with no entry, and "*" covers everyone without one', NODE, async () => {
      const listed = restricted({ accounts: { alice: "alice@org.example" } });
      const registry = makeRegistry([listed]);
      const bob = await asPerson(registry, "bob");
      await signsInAs("bob", "alice@org.example");
      const refusal = await refusalOf(connect(listed, bob, "bob"));
      expect(refusal).toBeInstanceOf(OAuthAccountRefusedError);
      expect((refusal as OAuthAccountRefusedError).expected).toBeUndefined();
      expect((await listed.status!(bob())).state).toBe("auth_required");

      const everyone = restricted({ accounts: { alice: "alice@org.example", "*": { domain: "org.example" } } });
      const everyoneRegistry = makeRegistry([everyone]);
      const carol = await asPerson(everyoneRegistry, "carol");
      await signsInAs("carol", "Carol@Org.Example", { hd: "ORG.example" });
      await connect(everyone, carol, "carol");
      expect((await everyone.status!(carol())).account).toBe("carol@org.example");
      // A person's own entry replaces "*" for them.
      const alice = await asPerson(everyoneRegistry, "alice");
      await signsInAs("alice", "alice2@org.example", { hd: "org.example" });
      expect(await refusalOf(connect(everyone, alice, "alice"))).toBeInstanceOf(OAuthAccountRefusedError);
    });

    it("matches a domain rule on Google's hosted-domain claim, never the address alone", NODE, async () => {
      const connector = restricted({ accounts: { domain: "org.example" } });
      const registry = makeRegistry([connector]);
      const dave = await asPerson(registry, "dave");
      // A consumer account with a verified address at the domain has no hd.
      await signsInAs("dave", "dave@org.example");
      const refusal = await refusalOf(connect(connector, dave, "dave"));
      expect((refusal as OAuthAccountRefusedError).expected).toBe("an account in org.example");
      await signsInAs("dave", "dave@org.example", { hd: "org.example" });
      await connect(connector, dave, "dave");
      expect((await connector.status!(dave())).account).toBe("dave@org.example");
    });

    it.each([
      ["no ID token", async () => undefined],
      ["an unsigned token", async () => signed(claimsFor("alice@org.example"), signer, { alg: "none" })],
      ["a token signed by another key", async () => signed(claimsFor("alice@org.example"), forger)],
      [
        "a tampered payload",
        async () => {
          const [header, , signature] = (await signed(claimsFor("mallory@org.example"))).split(".");
          return `${header}.${b64url(JSON.stringify(claimsFor("alice@org.example")))}.${signature}`;
        },
      ],
      ["another audience", async () => signed(claimsFor("alice@org.example", { aud: "other-client" }))],
      ["another issuer", async () => signed(claimsFor("alice@org.example", { iss: "https://issuer.example" }))],
      [
        "an audience list with an empty entry",
        async () => signed(claimsFor("alice@org.example", { aud: [CLIENT.clientId, ""] })),
      ],
      [
        "an audience list with a non-string entry",
        async () => signed(claimsFor("alice@org.example", { aud: [CLIENT.clientId, 17] })),
      ],
      ["an expired token", async () => signed(claimsFor("alice@org.example", { exp: now() - 600, iat: now() - 4000 }))],
      ["an unverified address", async () => signed(claimsFor("alice@org.example", { email_verified: false }))],
    ])("refuses %s and stores nothing", NODE, async (_name, token) => {
      const connector = restricted({ accounts: { alice: "alice@org.example" } });
      const registry = makeRegistry([connector]);
      const alice = await asPerson(registry, "alice");
      const idToken = await token();
      if (idToken) google.idTokens.set("alice", idToken);
      const refusal = await refusalOf(connect(connector, alice, "alice"));
      expect(refusal).toBeInstanceOf(OAuthAccountUnverifiedError);
      expect((await connector.status!(alice())).state).toBe("auth_required");
      expect(google.api).toEqual([]);
    });

    it("re-checks a reconnect, which replaces the grant only once its account is admitted", NODE, async () => {
      const connector = restricted({ accounts: { alice: ["alice@org.example", "alice@alt.example"] } });
      const registry = makeRegistry([connector]);
      const alice = await asPerson(registry, "alice");
      await signsInAs("alice", "alice@org.example");
      await connect(connector, alice, "alice");
      const startReconnect = async () => {
        const started = await connector.startAuth!(alice(), { force: true });
        expect(started.state).toBe("auth_required");
        const authorization = new URL(started.authorizationUrl!).searchParams;
        const state = authorization.get("state")!;
        const code = `4/code-alice-${google.codes.size}`;
        google.codes.set(code, "alice");
        return { state, code, scope: authorization.get("scope")! };
      };
      const finish = async ({ state, code, scope }: { state: string; code: string; scope: string }) => {
        expect(await connector.verifyState!(state, alice())).toBe(true);
        await connector.finishAuth!(code, alice(), googleCallback(code, state, scope));
      };
      const bound = { state: "ok", account: "alice@org.example" };

      // Pending and abandoned: the working grant and its label stay.
      await startReconnect();
      expect(await connector.status!(alice())).toEqual(bound);
      expect(JSON.stringify(await labels(connector, alice()))).toContain("alice label");

      // Refused: nothing replaces the grant, which still serves calls with its own token.
      await signsInAs("alice", "mallory@org.example");
      expect(await refusalOf(finish(await startReconnect()))).toBeInstanceOf(OAuthAccountRefusedError);
      expect(await connector.status!(alice())).toEqual(bound);
      await labels(connector, alice());
      expect(google.api.at(-1)!.authorization).toBe("Bearer ya29.alice-1");

      // Admitted: the exchange replaces the tokens and the label together.
      await signsInAs("alice", "alice@alt.example");
      await finish(await startReconnect());
      expect(await connector.status!(alice())).toEqual({ state: "ok", account: "alice@alt.example" });
      await labels(connector, alice());
      expect(google.api.at(-1)!.authorization).not.toBe("Bearer ya29.alice-1");

      // A Disconnect while a reconnect is pending wins: its consent cannot complete.
      const pending = await startReconnect();
      await connector.disconnectAuth!(alice());
      expect(await connector.verifyState!(pending.state, alice())).toBe(false);
      await connector.finishAuth!(
        pending.code,
        alice(),
        googleCallback(pending.code, pending.state, pending.scope),
      ).catch(() => undefined);
      expect((await connector.status!(alice())).state).toBe("auth_required");
      expect(await connector.status!(alice())).not.toHaveProperty("account");
    });

    it("matches a person on namespace and id both", NODE, async () => {
      const connector = restricted({
        accounts: [{ person: { namespace: "synthetic", id: "alice" }, accounts: "alice@org.example" }],
      });
      const registry = makeRegistry([connector]);
      // The same id in another namespace is someone else, with no entry.
      const principalKey = await identityStorageKey({ namespace: "elsewhere", id: "alice" });
      const impostor = () =>
        registry
          .scoped({
            connectorIds: "all",
            principalKey,
            caller: {
              identity: {
                actor: { kind: "test", id: "alice", namespace: "elsewhere" },
                principal: { namespace: "elsewhere", id: "alice" },
                interactive: true,
              },
              authenticated: true,
            },
          })
          .contextFor("mail", BASE);
      await signsInAs("impostor", "alice@org.example");
      const refusal = await refusalOf(connect(connector, impostor, "impostor"));
      expect(refusal).toBeInstanceOf(OAuthAccountRefusedError);
      expect((refusal as OAuthAccountRefusedError).expected).toBeUndefined();
      expect((await connector.status!(impostor())).state).toBe("auth_required");
      // The explicit reference admits its own person.
      const alice = await asPerson(registry, "alice");
      await signsInAs("alice", "alice@org.example");
      await connect(connector, alice, "alice");
      expect((await connector.status!(alice())).account).toBe("alice@org.example");
    });

    describe("an admitted reconnect commits under a new epoch", () => {
      /** Start a kept-grant reconnect and register the code its callback will carry. */
      const reconnectOf = (connector: Connector, ctx: () => ConnectorContext) => ({
        start: async () => {
          const started = await connector.startAuth!(ctx(), { force: true });
          expect(started.state).toBe("auth_required");
          const authorization = new URL(started.authorizationUrl!).searchParams;
          const state = authorization.get("state")!;
          const code = `4/code-alice-${google.codes.size}`;
          google.codes.set(code, "alice");
          return { state, code, scope: authorization.get("scope")! };
        },
        finish: async ({ state, code, scope }: { state: string; code: string; scope: string }) => {
          expect(await connector.verifyState!(state, ctx())).toBe(true);
          await connector.finishAuth!(code, ctx(), googleCallback(code, state, scope));
        },
      });
      /**
       * Another isolate's store: one store underneath, but its next grant
       * compare-and-set after `arm()` waits until `release()`, as a slow write
       * from an isolate that redeemed the refresh token before a reconnect.
       */
      const slowGrantWrites = (inner: KVStorage) => {
        let armed = false;
        let held!: () => void;
        let release!: () => void;
        const holding = new Promise<void>((resolve) => (held = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        const store = new Proxy(inner, {
          get(target, key) {
            if (key === "compareAndSet")
              return async (...args: Parameters<KVStorage["compareAndSet"]>) => {
                if (armed && args[0].endsWith(":oauth:grant")) {
                  armed = false;
                  held();
                  await released;
                }
                return target.compareAndSet(...args);
              };
            const value = Reflect.get(target, key, target) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return { store, arm: () => (armed = true), holding, release };
      };

      it.each(["ok", "invalid_grant"] as const)(
        "an old refresh answered %s after an admitted reconnect cannot touch the new grant",
        NODE,
        async (answer) => {
          // Two isolates of one deployment: separate connector instances, and
          // so separate refresh coordinators, over one store.
          const storage = memoryStorage();
          const slow = slowGrantWrites(storage);
          const accounts = { alice: ["alice@org.example", "alice@alt.example"] };
          const connector = restricted({ accounts });
          const elsewhere = restricted({ accounts });
          const alice = await asPerson(makeRegistry([connector], { storage }), "alice");
          const aliceElsewhere = await asPerson(makeRegistry([elsewhere], { storage: slow.store }), "alice");
          await signsInAs("alice", "alice@org.example");
          // The grant's token is within a minute of expiry, so a call renews it first.
          google.expiresIn = 30;
          await connect(connector, alice, "alice");
          google.expiresIn = undefined;
          const reconnect = reconnectOf(connector, alice);

          // In the other isolate, a read renews the token before sending it; its
          // grant write (the renewal, or dropping the refused grant) is slow to land.
          google.refreshGate = () => {
            slow.arm();
            return answer;
          };
          const stale = labels(elsewhere, aliceElsewhere()).catch((error: unknown) => error);
          await slow.holding;

          // Meanwhile the person reconnects, and Google hands back the same refresh token.
          await signsInAs("alice", "alice@alt.example");
          await reconnect.finish(await reconnect.start());
          const admitted = google.codeAccess!;
          expect(await connector.status!(alice())).toEqual({ state: "ok", account: "alice@alt.example" });

          // The old write lands late: it neither restores the old tokens nor deletes the new grant.
          slow.release();
          await stale;
          expect(await connector.status!(alice())).toEqual({ state: "ok", account: "alice@alt.example" });
          expect(JSON.stringify(await labels(connector, alice()))).toContain("alice label");
          expect(google.api.at(-1)!.authorization).toBe(`Bearer ${admitted}`);
        },
      );

      it("refresh, reconnect with the same refresh token, then refresh again keeps the grant", NODE, async () => {
        const connector = restricted({ accounts: { alice: ["alice@org.example", "alice@alt.example"] } });
        const registry = makeRegistry([connector]);
        const alice = await asPerson(registry, "alice");
        await signsInAs("alice", "alice@org.example");
        await connect(connector, alice, "alice");
        const reconnect = reconnectOf(connector, alice);
        const refreshes = () => google.tokenRequests.filter((form) => form.get("grant_type") === "refresh_token");

        google.replies.push(unauthorized);
        await labels(connector, alice());
        expect(refreshes()).toHaveLength(1);

        await signsInAs("alice", "alice@alt.example");
        await reconnect.finish(await reconnect.start());
        expect(google.tokenRequests.at(-1)!.get("grant_type")).toBe("authorization_code");

        // The same refresh token, redeemed again under the reconnected grant,
        // reaches Google and renews: nothing refuses it locally.
        google.replies.push(unauthorized);
        expect(JSON.stringify(await labels(connector, alice()))).toContain("alice label");
        expect(refreshes()).toHaveLength(2);
        expect(refreshes().at(-1)!.get("refresh_token")).toBe("1//alice");
        expect(await connector.status!(alice())).toEqual({ state: "ok", account: "alice@alt.example" });
      });
    });

    it("restricts a shared connection to its one account", NODE, async () => {
      const connector = restricted({ authScope: "shared", accounts: "inbox@org.example" });
      const registry = makeRegistry([connector]);
      await signsInAs("inbox", "other@org.example");
      expect(await refusalOf(connect(connector, () => registry.contextFor("mail", BASE), "inbox"))).toBeInstanceOf(
        OAuthAccountRefusedError,
      );
      await signsInAs("inbox", "INBOX@org.example");
      await connect(connector, () => registry.contextFor("mail", BASE), "inbox");
      expect(await connector.status!(registry.contextFor("mail", BASE))).toEqual({
        state: "ok",
        account: "inbox@org.example",
      });
    });

    describe("construction refuses a malformed restriction", () => {
      it.each([
        ["an empty map", { accounts: {} }, /accounts is empty/],
        ["a bad address", { accounts: { alice: "not an address" } }, /accounts\.alice to be an email address/],
        ["a bad domain", { accounts: { domain: "@org.example" } }, /accounts\.domain to be a domain name/],
        ["an empty list", { accounts: { alice: [] } }, /accounts\.alice is empty/],
        ["an agent", { accounts: { "agent:bot": "bot@org.example" } }, /agents never use a personal connection/],
        ["a namespaced map key", { accounts: { "ns:alice": "alice@org.example" } }, /bare principal id/],
        [
          "a list mixing rules and people",
          { accounts: ["alice@org.example", { person: "bob", accounts: "bob@org.example" }] },
          /either rules or \{ person, accounts \} entries/,
        ],
        [
          "a repeated person",
          {
            accounts: [
              { person: { namespace: "synthetic", id: "alice" }, accounts: "a@org.example" },
              { person: { namespace: "synthetic", id: "alice" }, accounts: "b@org.example" },
            ],
          },
          /repeats an earlier person/,
        ],
        [
          "a person map on a shared connection",
          { authScope: "shared", accounts: { alice: "alice@org.example" } },
          /shared connection is the one account/,
        ],
        [
          "accounts in delegation mode",
          {
            oauth: undefined,
            authScope: undefined,
            serviceAccount: account(),
            subject: "a@org.example",
            accounts: "a@org.example",
          },
          /accounts restricts which Google account an OAuth-mode connection may bind/,
        ],
      ])("%s", NODE, (_name, overrides, message) => {
        expect(() => restricted(overrides)).toThrow(message);
      });

      it("refuses bare person keys without exactly one interactive auth provider", NODE, () => {
        expect(() =>
          createTestConnecta({
            connectors: [personal({ accounts: { alice: "alice@org.example" } })],
            logger: silentLogger,
          }),
        ).toThrow(/names a person by bare principal id/);
      });
    });

    it(
      "refuses over the callback route naming only the expected account, then shows the label to the member",
      NODE,
      async () => {
        const users: InboundAuth = {
          kind: "test-users",
          interactiveOperator: true,
          uiAuth: { kind: "clerk", frontendApiUrl: "https://identity.test", publishableKey: "pk_test_fake" },
          activityActorNamespace: "https://identity.test",
          authorize(request) {
            const user = /^Bearer (alice|bob|impostor)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
            // A provider may admit a principal in another namespace: the same id, someone else.
            if (user === "impostor")
              return {
                ok: true,
                userId: "bob",
                subjectId: user,
                principal: { namespace: "https://elsewhere.test", id: "bob" },
              };
            return user
              ? { ok: true, userId: user, subjectId: user }
              : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) };
          },
        };
        const storage = memoryStorage();
        const warnings: string[] = [];
        const connecta = createTestConnecta({
          connectors: [personal({ accounts: { bob: "bob@org.example" } })],
          auth: users,
          maintainers: ["alice"],
          pools: {
            team: { tools: ["mail"], members: ["bob"] },
            elsewhere: { tools: ["mail"], members: [{ namespace: "https://elsewhere.test", id: "bob" }] },
          },
          storage,
          vault: encryptedCredentialVault(storage, btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))),
          publicUrl: BASE,
          logger: { ...silentLogger, warn: (message: string) => warnings.push(String(message)) },
        });
        const as = (path: string, init: RequestInit = {}, token = "bob") =>
          connecta.fetch(
            new Request(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } }),
          );
        const consent = async (token = "bob", iss: string | null = "https://accounts.google.com") => {
          const handoff = await readJsonRpc(
            await connecta.fetch(
              mcpRpc(
                "tools/call",
                { name: "authorize_connector", arguments: { connector: "mail", force: true } },
                { token, baseUrl: BASE },
              ),
            ),
          );
          const link = new URL(JSON.parse(handoff.result.content[0].text).authorizationUrl);
          const started = await as(link.pathname + link.search, {}, token);
          expect(started.status).toBe(302);
          const authorization = new URL(started.headers.get("Location")!).searchParams;
          const code = `4/code-${token}-${google.codes.size}`;
          google.codes.set(code, token);
          const params = googleCallback(code, authorization.get("state")!, authorization.get("scope")!, iss);
          return as(`/oauth/callback/mail?${params}`, {}, token);
        };
        try {
          // Bob's id in another namespace is not bob: no entry, so no rules and no disclosure.
          await signsInAs("impostor", "bob@org.example");
          const impostor = await consent("impostor");
          const impostorPage = await impostor.text();
          expect(impostor.status).toBe(403);
          expect(impostorPage).toContain('data-oauth-callback="account_not_listed"');
          expect(impostorPage).not.toContain("bob@org.example");

          await signsInAs("bob", "mallory@org.example");
          const refused = await consent();
          const page = await refused.text();
          expect(refused.status).toBe(403);
          expect(page).toContain('data-oauth-callback="account_not_allowed"');
          expect(page).toContain("bob@org.example");
          expect(page).not.toContain("mallory");
          expect(warnings.join("\n")).not.toContain("mallory");
          const config = async () =>
            (await (await as("/ui/api/config", { headers: { Origin: BASE } })).json()) as {
              connectors: Array<{
                id: string;
                connection: { state: string; account?: string } | null;
                manage: { kind: string; reconnectKeepsGrant?: true };
              }>;
            };
          const unbound = (await config()).connectors.find((c) => c.id === "mail")!.connection!;
          expect(unbound.state).toBe("auth_required");
          expect(unbound).not.toHaveProperty("account");
          // A reconnect keeps the working grant until a new account is admitted (#1385).
          expect((await config()).connectors.find((c) => c.id === "mail")!.manage).toEqual({
            kind: "oauth",
            actions: ["connect", "restart", "disconnect"],
            reconnectKeepsGrant: true,
          });
          const maintained = (await (await as("/ui/data", { headers: { Origin: BASE } }, "alice")).json()) as {
            connectors: Array<{ id: string; reconnectKeepsGrant?: true }>;
          };
          expect(maintained.connectors.find((c) => c.id === "mail")!.reconnectKeepsGrant).toBe(true);
          const row = (await (await as("/ui/connectors/mail", { headers: { Origin: BASE } }, "alice")).json()) as {
            reconnectKeepsGrant?: true;
          };
          expect(row.reconnectKeepsGrant).toBe(true);

          await signsInAs("bob", "bob@org.example");
          for (const [iss, reason] of [
            ["https://accounts.google.com.evil.example", "iss mismatch"],
            ["https://oauth2.googleapis.com/token", "iss mismatch"],
            [null, "missing iss"],
          ] as const) {
            const exchanges = google.tokenRequests.length;
            const wrongIssuer = await consent("bob", iss);
            expect(wrongIssuer.status).toBe(400);
            expect(await wrongIssuer.text()).toContain('data-oauth-callback="invalid_callback"');
            expect(google.tokenRequests).toHaveLength(exchanges);
            expect(warnings.at(-1)).toContain(`refused an OAuth callback for connector "mail" with 400: ${reason}`);
            expect(warnings.at(-1)).not.toContain(iss ?? "accounts.google.com");
          }
          const connected = await consent();
          expect(connected.status).toBe(200);
          expect((await config()).connectors.find((c) => c.id === "mail")!.connection).toEqual({
            state: "ok",
            account: "bob@org.example",
          });
        } finally {
          await connecta.close();
        }
      },
    );
  });

  describe("googleAccount: one consent and one grant for every product (#1416)", () => {
    const workAccount = (overrides: Record<string, unknown> = {}) =>
      googleAccount("work", {
        purpose: "Work",
        oauth: CLIENT,
        authScope: "personal",
        ...overrides,
      } as GoogleAccountOptions);

    it("returns the account, then one connector per product in a fixed order", NODE, () => {
      const connectors = workAccount();
      expect(connectors.map((connector) => connector.id)).toEqual([
        "work",
        ...GOOGLE_PRODUCTS.map((name) => `work_${name}`),
      ]);
      expect(connectors[0]!.staticTools).toEqual([]);
      expect(connectors[0]!.title).toBe("Google");
      expect(connectors.every((connector) => connector.authScope === "personal")).toBe(true);
      expect(workAccount({ products: ["calendar", "gmail"] }).map((connector) => connector.id)).toEqual([
        "work",
        "work_gmail",
        "work_calendar",
      ]);
      const delegated = googleAccount("work", {
        purpose: "Work",
        serviceAccount: account(),
        subject: "alice@org.example",
        products: ["gmail"],
      });
      expect(delegated.map((connector) => connector.id)).toEqual(["work_gmail"]);
    });

    it.each([
      ["no products", { products: [] }, /products must be a non-empty list/],
      ["a repeated product", { products: ["gmail", "gmail"] }, /distinct names/],
      ["an unknown product", { products: ["photos"] }, /products must be/],
      ["a per-product base URL", { baseUrl: "https://proxy.example" }, /baseUrl/],
      ["both modes", { serviceAccount: account() }, /googleAccount\(\) takes either .*never both/],
      ["no authScope", { authScope: undefined }, /googleAccount\(\) OAuth mode requires authScope/],
      ["no purpose", { purpose: " " }, /purpose/],
      [
        "an invalid sensitiveFields",
        { people: { sensitiveFields: "all" } },
        /sensitiveFields to be "drop" or "return"/,
      ],
      ["a null sensitiveFields", { people: { sensitiveFields: null } }, /sensitiveFields to be "drop" or "return"/],
      ["People options that are not an object", { people: "return" }, /people must be an object/],
      ["null People options", { people: null }, /people must be an object/],
      ["an unknown People option", { people: { readOnly: true } }, /Unknown option.*people\.readOnly/],
      ["sensitiveFields outside people", { sensitiveFields: "return" }, /Unknown option.*sensitiveFields/],
      [
        "People options without People",
        { products: ["gmail"], people: { sensitiveFields: "return" } },
        /products does not include "people"/,
      ],
    ])("refuses %s at construction", NODE, (_name, overrides, message) => {
      expect(() => workAccount(overrides)).toThrow(message);
    });

    describe("People's sensitiveFields (#1549)", () => {
      const OAUTH = { purpose: "Work", oauth: CLIENT, authScope: "personal" };
      const DELEGATED = { purpose: "Work", serviceAccount: account(), subject: "alice@org.example" };
      const CONTACT = {
        resourceName: "people/c1",
        etag: "e1",
        names: [{ displayName: "Ana" }],
        birthdays: [{ date: { year: 1990, month: 1, day: 2 } }],
      };
      const surface = ({ description, staticTools, usageGuide }: Connector) => ({
        description,
        tools: staticTools,
        usageGuide,
      });
      const product = (connectors: Connector[], name: string) =>
        connectors.find((connector) => connector.id === `work_${name}`)!;
      const READ = { path: "/people/c1", query: { personFields: "names,birthdays" } };

      it.each([
        ["OAuth", OAUTH],
        ["delegation", DELEGATED],
      ])("reaches only the People connector in %s mode", NODE, (_mode, mode) => {
        const build = (people?: GoogleAccountOptions["people"]) =>
          googleAccount("work", { ...mode, ...(people ? { people } : {}) } as GoogleAccountOptions);
        const alone = (sensitiveFields?: "drop" | "return") =>
          surface(people("work_people", { ...mode, ...(sensitiveFields ? { sensitiveFields } : {}) } as never));
        const [omitted, dropping, returning] = [
          build(),
          build({ sensitiveFields: "drop" }),
          build({ sensitiveFields: "return" }),
        ];
        expect(surface(product(omitted, "people"))).toEqual(alone());
        expect(surface(product(dropping, "people"))).toEqual(alone("drop"));
        expect(surface(product(returning, "people"))).toEqual(alone("return"));
        expect(alone("return")).not.toEqual(alone());
        expect(returning.map(({ id }) => id)).toEqual(omitted.map(({ id }) => id));
        for (const [index, connector] of returning.entries())
          if (connector.id !== "work_people") expect(surface(connector)).toEqual(surface(omitted[index]!));
      });

      it("reads People options only from the deployment's own object", NODE, () => {
        const prototype = Object.prototype as { people?: unknown };
        prototype.people = { sensitiveFields: "return" };
        try {
          expect(surface(product(googleAccount("work", { ...OAUTH } as GoogleAccountOptions), "people"))).toEqual(
            surface(people("work_people", { ...OAUTH } as never)),
          );
        } finally {
          delete prototype.people;
        }
      });

      it("INV-5: returns the fields on the account's grant only when the deployment chooses", NODE, async () => {
        const read = async (people?: GoogleAccountOptions["people"]) => {
          const connectors = workAccount({ products: ["gmail", "people"], ...(people ? { people } : {}) });
          const registry = makeRegistry(connectors);
          const principalKey = await identityStorageKey({ namespace: "synthetic", id: "alice" });
          const as = (id: string) => () => registry.scoped({ connectorIds: "all", principalKey }).contextFor(id, BASE);
          await connect(connectors[0]!, as("work"), "alice");
          google.replies.push(() => Response.json(CONTACT));
          const contacts = product(connectors, "people");
          const result = JSON.stringify(await contacts.callTool("people_api_read", READ, as("work_people")()));
          expect(google.api.at(-1)!.authorization).toBe(`Bearer ${google.codeAccess}`);
          expect(result).toContain("Ana");
          return result;
        };
        expect(await read()).not.toContain("1990");
        expect(await read({ sensitiveFields: "drop" })).not.toContain("1990");
        expect(await read({ sensitiveFields: "return" })).toContain("1990");
      });

      it("moves a separate People grant onto the account at its next full consent", NODE, async () => {
        const storage = memoryStorage();
        const principalKey = await identityStorageKey({ namespace: "synthetic", id: "alice" });
        const contexts = (connectors: Connector[]) => {
          const registry = makeRegistry(connectors, { storage });
          return (id: string) => () => registry.scoped({ connectorIds: "all", principalKey }).contextFor(id, BASE);
        };
        const separate = () => [
          ...workAccount({ products: ["gmail"] }),
          people("work_people", { ...OAUTH, sensitiveFields: "return" } as never),
        ];
        const before = separate();
        const asBefore = contexts(before);
        await connect(before[0]!, asBefore("work"), "alice");
        await connect(product(before, "people"), asBefore("work_people"), "alice");

        const after = workAccount({ products: ["gmail", "people"], people: { sensitiveFields: "return" } });
        const asAfter = contexts(after);
        const [owner, mail, contacts] = after as [Connector, Connector, Connector];
        expect(JSON.stringify(await labels(mail, asAfter("work_gmail")()))).toContain("alice label");
        await contacts.callTool("people_api_read", READ, asAfter("work_people")());
        const [mailCall, peopleCall] = google.api.slice(-2);
        expect(peopleCall!.authorization).toBe(mailCall!.authorization);

        expect((await owner.startAuth!(asAfter("work")())).state).toBe("ok");
        expect((await owner.startAuth!(asAfter("work")(), { force: true })).state).toBe("auth_required");
        const consent = await connect(owner, asAfter("work"), "alice");
        expect(consent.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/callback/work`);
        expect(consent.searchParams.get("scope")!.split(" ")).toEqual(
          expect.arrayContaining([...GMAIL_SCOPES, ...PEOPLE_SCOPES]),
        );
        expect((await owner.status!(asAfter("work")())).state).toBe("ok");

        await contacts.disconnectAuth!(asAfter("work_people")());
        expect((await owner.status!(asAfter("work")())).state).toBe("auth_required");
        const restored = separate();
        expect((await product(restored, "people").status!(contexts(restored)("work_people")())).state).toBe("ok");
      });
    });

    it("shares each product's guide between two labeled accounts (#1545)", NODE, () => {
      const home = (authScope: "personal" | "shared", id = "home") =>
        googleAccount(id, {
          purpose: `${id} mail`,
          oauth: CLIENT,
          authScope,
          ...(authScope === "shared" ? { accounts: `${id}@org.example` } : {}),
          label: id,
        });
      const connectors = [...workAccount({ label: "Work" }), ...home("personal")];
      const shared = sharedGuides(connectors);
      for (const name of GOOGLE_PRODUCTS)
        expect(shared.get(`work_${name}`)?.map(({ id }) => id)).toEqual([`home_${name}`, `work_${name}`]);
      expect(sharedGuides([...workAccount(), ...home("personal")]).size).toBe(0);
      expect(sharedGuides([...workAccount({ label: "Work" }), ...home("shared")]).size).toBe(0);
      const three = sharedGuides(["a", "b", "c"].flatMap((id) => home("shared", id)));
      for (const name of GOOGLE_PRODUCTS)
        expect(three.get(`c_${name}`)?.map(({ id }) => id)).toEqual([`a_${name}`, `b_${name}`, `c_${name}`]);
    });

    it("declares each product's account from label, with an address only from a fixed subject (#1545)", NODE, () => {
      const accounts = (overrides: Record<string, unknown>) =>
        workAccount({ products: ["gmail", "drive"], ...overrides }).map((connector) => connector.account);
      const labeled = (address?: string) =>
        ["Gmail", "Google Drive"].map((product) => ({ product, label: "Work", ...(address ? { address } : {}) }));
      expect(accounts({})).toEqual([undefined, undefined, undefined]);
      expect(accounts({ label: "Work" })).toEqual([undefined, ...labeled()]);
      expect(accounts({ label: "Work", accounts: "alice@org.example" })).toEqual([undefined, ...labeled()]);
      const sharedGrant = (allowed: unknown) => accounts({ label: "Work", authScope: "shared", accounts: allowed });
      expect(sharedGrant("alice@org.example")).toEqual([undefined, ...labeled()]);
      expect(sharedGrant(["alice@org.example"])).toEqual([undefined, ...labeled()]);
      const delegated = (subject: unknown) =>
        accounts({ label: "Work", oauth: undefined, authScope: undefined, serviceAccount: account(), subject });
      expect(delegated("alice@org.example")).toEqual(labeled("alice@org.example"));
      expect(delegated(() => "alice@org.example")).toEqual(labeled());
      expect(() => accounts({ label: " " })).toThrow(/account\.label/);
      expect(() => accounts({ account: { product: "Gmail", label: "Work" } })).toThrow(/Unknown option.*account/);
    });

    it(
      "keeps a labeled account's tool-less connector off the inventory beside its products only (#1545)",
      NODE,
      async () => {
        const namespace = "https://clerk.example.test";
        const inventory = async (connectors: Connector[], pool?: string[], unlisted?: string[]) => {
          const connecta = createTestConnecta({
            connectors,
            auth: ["alice", "bob"].map((user) => ({
              ...fakeClerkAuth({ token: user, userId: user, signInUrl: "https://accounts.example/sign-in" }),
              activityActorNamespace: namespace,
            })),
            maintainers: [{ namespace, id: "alice" }],
            ...(pool
              ? {
                  pools: {
                    team: { tools: pool, members: [{ namespace, id: "bob" }], ...(unlisted ? { unlisted } : {}) },
                  },
                }
              : {}),
            storage: memoryStorage(),
            publicUrl: BASE,
            logger: silentLogger,
          });
          const token = pool ? "bob" : "alice";
          const tools = (await readJsonRpc(await mcpRpc(connecta, "tools/list", {}, { token }))).result.tools;
          const initialized = await readJsonRpc(
            await mcpRpc(
              connecta,
              "initialize",
              { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
              { token },
            ),
          );
          const authorize = await readJsonRpc(
            await mcpRpc(
              connecta,
              "tools/call",
              { name: "authorize_connector", arguments: { connector: "work" } },
              { token },
            ),
          );
          await connecta.close();
          return {
            line: tools
              .find((tool: { name: string }) => tool.name === "execute_code")
              .description.match(/^Connectors: (.*)\. \*|^Connectors: (.*)\.$/m)
              .slice(1)
              .find(Boolean),
            listed: initialized.result.capabilities.extensions["dev.connecta/endpoint"].connectors
              .filter((connector: { unlisted?: true }) => !connector.unlisted)
              .map((connector: { id: string }) => connector.id),
            authorize: authorize.result.content[0].text as string,
          };
        };
        const home = () =>
          googleAccount("home", {
            purpose: "Home",
            oauth: CLIENT,
            authScope: "personal",
            label: "Family",
            products: ["gmail"],
          });
        const grouped = await inventory([...workAccount({ label: "Work", products: ["gmail", "drive"] }), ...home()]);
        expect(grouped.line).toMatch(/^Gmail: work_gmail\*, home_gmail\* \(Family\); work_drive\*? \(Google Drive; /);
        expect(grouped.listed).toEqual(["work_gmail", "work_drive", "home_gmail"]);
        expect(grouped.authorize).not.toContain("Unknown connector");

        const unlabeled = await inventory(workAccount({ products: ["gmail"] }));
        expect(unlabeled.line).toMatch(/^work \(/);
        expect(unlabeled.listed).toEqual(["work", "work_gmail"]);

        const ownerOnly = await inventory(workAccount({ label: "Work", products: ["gmail"] }), ["work"]);
        expect(ownerOnly.line).toMatch(/^work \(/);
        expect(ownerOnly.listed).toEqual(["work"]);

        const work = () => workAccount({ label: "Work", products: ["gmail", "drive"] });
        const hiddenProduct = await inventory(work(), ["work", "work_gmail"], ["work_gmail"]);
        expect(hiddenProduct.listed).toEqual(["work"]);
        const oneHidden = await inventory(work(), ["work", "work_gmail", "work_drive"], ["work_gmail"]);
        expect(oneHidden.listed).toEqual(["work_drive"]);
      },
    );

    it("describes which connector holds each product's grant", NODE, () => {
      const connecta = createTestConnecta({ connectors: workAccount({ products: ["gmail"] }), logger: silentLogger });
      const described = connecta.describeConfig().connectors.map((connector) => [connector.id, connector.grantOwner]);
      expect(described).toEqual([
        ["work", undefined],
        ["work_gmail", "work"],
      ]);
    });

    it("refuses a product connector whose account is not configured or holds another grant", NODE, () => {
      const [owner, mail] = workAccount({ products: ["gmail"] });
      expect(() => makeRegistry([mail!])).toThrow(/OAuth grant of connector "work", which is not configured/);
      const [, otherMail] = workAccount({ products: ["gmail"], oauth: { ...CLIENT, clientId: "other.apps.example" } });
      expect(() => makeRegistry([owner!, otherMail!])).toThrow(/built for another OAuth grant than connector "work"/);
      expect(() => makeRegistry([owner!, mail!])).not.toThrow();
    });

    it(
      "INV-5 INV-9: one consent serves every product, renews once for all, and disconnects together",
      NODE,
      async () => {
        installOwnedTransport();
        const connectors = workAccount({ products: ["gmail", "drive"] });
        const [owner, mail, files] = connectors as [Connector, Connector, Connector];
        const registry = makeRegistry(connectors);
        const [alice, bob] = await Promise.all(
          ["alice", "bob"].map((id) => identityStorageKey({ namespace: "synthetic", id })),
        );
        const as = (principalKey: string, id: string) => () =>
          registry.scoped({ connectorIds: "all", principalKey }).contextFor(id, BASE);

        expect((await mail.status!(as(alice!, "work_gmail")())).state).toBe("auth_required");
        const url = await connect(owner, as(alice!, "work"), "alice");
        expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual(
          [...new Set([...GMAIL_SCOPES, ...DRIVE_SCOPES])].sort(),
        );
        expect(url.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/callback/work`);
        for (const [connector, id] of [
          [mail, "work_gmail"],
          [files, "work_drive"],
        ] as const)
          expect((await connector.status!(as(alice!, id)())).state).toBe("ok");

        expect(JSON.stringify(await labels(mail, as(alice!, "work_gmail")()))).toContain("alice label");
        await files.callTool("create_file", { name: "Notes", content: "Hello" }, as(alice!, "work_drive")());
        expect(google.api.map((call) => call.authorization)).toEqual(["Bearer ya29.alice-1", "Bearer ya29.alice-1"]);

        google.replies.push(unauthorized);
        await labels(mail, as(alice!, "work_gmail")());
        await files.callTool("create_file", { name: "More", content: "Hi" }, as(alice!, "work_drive")());
        expect(google.api.at(-1)!.authorization).toBe("Bearer ya29.alice-2");
        expect(google.tokenRequests.map((form) => form.get("grant_type"))).toEqual([
          "authorization_code",
          "refresh_token",
        ]);

        const unconnected = await labels(mail, as(bob!, "work_gmail")()).catch((error: unknown) => error);
        expect(classifyCallError(unconnected).code).toBe("downstream_oauth_required");

        await files.disconnectAuth!(as(alice!, "work_drive")());
        for (const [connector, id] of [
          [owner, "work"],
          [mail, "work_gmail"],
          [files, "work_drive"],
        ] as const)
          expect((await connector.status!(as(alice!, id)())).state).toBe("auth_required");
      },
    );

    it("INV-4: a member connects the account through the one product their pool holds", NODE, async () => {
      installOwnedTransport();
      const storage = memoryStorage();
      const namespace = "https://clerk.example.test";
      const connecta = createTestConnecta({
        connectors: workAccount({ products: ["gmail", "drive"] }),
        auth: ["alice", "bob"].map((user) => ({
          ...fakeClerkAuth({ token: user, userId: user, signInUrl: "https://accounts.example/sign-in" }),
          activityActorNamespace: namespace,
        })),
        maintainers: [{ namespace, id: "alice" }],
        pools: { team: { tools: ["work_gmail"], members: [{ namespace, id: "bob" }] } },
        storage,
        publicUrl: BASE,
        logger: "silent",
        vault: encryptedCredentialVault(storage, CREDENTIAL_KEY),
      });
      const asBob = (url: string) => connecta.fetch(new Request(url, { headers: { Cookie: "__session=bob" } }));
      try {
        const rpc = async (name: string, args: Record<string, unknown>) =>
          readJsonRpc(await connecta.fetch(mcpRpc("tools/call", { name, arguments: args }, { token: "bob" })));
        const handoff = JSON.parse(
          (await rpc("authorize_connector", { connector: "work_gmail" })).result.content[0].text,
        );
        expect(new URL(handoff.authorizationUrl).pathname).toBe("/connect/work");

        const started = await asBob(handoff.authorizationUrl);
        expect(started.status).toBe(302);
        const consent = new URL(started.headers.get("Location")!);
        expect(consent.searchParams.get("redirect_uri")).toBe(`${BASE}/oauth/callback/work`);
        google.codes.set("4/code-bob", "bob");
        const params = googleCallback(
          "4/code-bob",
          consent.searchParams.get("state")!,
          consent.searchParams.get("scope")!,
        );
        const finished = await asBob(`${BASE}/oauth/callback/work?${params}`);
        expect(finished.status).toBe(200);
        await finished.arrayBuffer();

        const call = await rpc("call_tool", { address: "work_gmail.list_labels", args: {} });
        expect(JSON.stringify(call)).toContain("bob label");

        const page = await asBob(`${BASE}/ui/api/config`);
        expect(page.status).toBe(200);
        const contract = (await page.json()) as {
          connectors: { id: string; manage: { kind: string }; grantOwner?: string; connection: { state: string } }[];
        };
        expect(
          contract.connectors.map((connector) => [
            connector.id,
            connector.manage.kind,
            connector.grantOwner ?? null,
            connector.connection.state,
          ]),
        ).toEqual([
          ["work", "oauth", null, "ok"],
          ["work_gmail", "none", "work", "ok"],
        ]);

        const manage = (method: string, path: string) =>
          connecta.fetch(new Request(`${BASE}${path}`, { method, headers: { Cookie: "__session=bob", Origin: BASE } }));
        const relink = await manage("POST", "/ui/oauth/work?mode=continue");
        expect(relink.status).toBe(200);
        await relink.arrayBuffer();
        const disconnected = await manage("DELETE", "/ui/oauth/work");
        expect(disconnected.status).toBeLessThan(300);
        await disconnected.arrayBuffer();
        const after = await rpc("call_tool", { address: "work_gmail.list_labels", args: {} });
        expect(JSON.stringify(after)).toContain("downstream_oauth_required");
      } finally {
        await connecta.close();
      }
    });

    it("INV-4: managing a product connector also takes the account's members", NODE, async () => {
      const namespace = "https://clerk.example.test";
      const [owner, mail] = workAccount({ products: ["gmail"], members: [{ namespace, id: "bob" }] });
      const aliceOnly = Object.assign(Object.create(owner!) as Connector, { members: [{ namespace, id: "alice" }] });
      const storage = memoryStorage();
      const connecta = createTestConnecta({
        connectors: [aliceOnly, mail!],
        auth: ["alice", "bob"].map((user) => ({
          ...fakeClerkAuth({ token: user, userId: user, signInUrl: "https://accounts.example/sign-in" }),
          activityActorNamespace: namespace,
        })),
        maintainers: [{ namespace, id: "carol" }],
        pools: { team: { tools: ["work_gmail"], members: [{ namespace, id: "bob" }] } },
        storage,
        publicUrl: BASE,
        logger: "silent",
        vault: encryptedCredentialVault(storage, CREDENTIAL_KEY),
      });
      try {
        for (const [method, path] of [
          ["DELETE", "/ui/oauth/work_gmail"],
          ["POST", "/ui/oauth/work_gmail?mode=continue"],
          ["DELETE", "/ui/oauth/work"],
        ] as const) {
          const refused = await connecta.fetch(
            new Request(`${BASE}${path}`, { method, headers: { Cookie: "__session=bob", Origin: BASE } }),
          );
          expect(refused.status, `${method} ${path}`).toBeGreaterThanOrEqual(403);
          await refused.arrayBuffer();
        }
      } finally {
        await connecta.close();
      }
    });
  });
});
