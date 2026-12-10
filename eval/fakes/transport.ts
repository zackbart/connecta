import { configureGuardedTransport, type GuardedTransport } from "../../src/guarded-transport.js";

import { stampServed } from "../support/serve.js";

export interface FakeRoute {
  readonly hosts: readonly string[];
  owns(credential: string): boolean;
  readonly target: string | ((request: Request) => Response | Promise<Response>);
  readonly stampVendorOrigin?: boolean;
}

class EvalTransportRefusal extends Error {
  override name = "EvalTransportRefusal";
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const VENDOR_HOSTS = new Set([
  "api.stripe.com",
  "files.stripe.com",
  "meter-events.stripe.com",
  "api.cloudflare.com",
  "api.vercel.com",
  "api.github.com",
  "api.ccbchurch.com",
  "api.planningcenteronline.com",
  "public-api.granola.ai",
  "sandbox-quickbooks.api.intuit.com",
  "quickbooks.api.intuit.com",
  "oauth.platform.intuit.com",
  "developer.api.intuit.com",
  "gmail.googleapis.com",
  "www.googleapis.com",
  "docs.googleapis.com",
  "sheets.googleapis.com",
  "slides.googleapis.com",
  "forms.googleapis.com",
  "meet.googleapis.com",
  "oauth2.googleapis.com",
]);

const routes = new Set<FakeRoute>();
const routedSender: GuardedTransport = { send: (url, init) => globalThis.fetch(url, init) };
let references = 0;
let original: typeof fetch | undefined;
let patch: typeof fetch | undefined;
let holds = 0;
let vendorHops = 0;
let previousTransport: GuardedTransport | undefined;

const vendorHost = (host: string) =>
  VENDOR_HOSTS.has(host) || host.endsWith(".breezechms.com") || [...routes].some((r) => r.hosts.includes(host));

function jwtIssuer(value: string): string | undefined {
  const parts = value.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const iss = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()).iss;
    return iss === undefined ? undefined : `iss:${iss}`;
  } catch {
    return undefined;
  }
}

async function credentials(request: Request): Promise<string[]> {
  const found: (string | undefined)[] = [];
  const authorization = request.headers.get("authorization") ?? "";
  if (/^bearer /i.test(authorization)) {
    const bearer = authorization.slice(7).trim();
    found.push(bearer, jwtIssuer(bearer));
  } else if (/^basic /i.test(authorization)) {
    const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString();
    found.push(decoded.split(":")[0]);
  } else if (authorization) found.push(authorization);
  for (const header of ["api-key", "x-api-key", "x-auth-key"]) found.push(request.headers.get(header) ?? undefined);
  if (request.method === "POST" && request.headers.get("content-type")?.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(await request.clone().text());
    const assertion = form.get("assertion");
    found.push(form.get("client_id") ?? undefined, form.get("refresh_token") ?? undefined);
    if (assertion) found.push(jwtIssuer(assertion));
  }
  return [...new Set(found.filter((value): value is string => !!value))];
}

async function hop(forward: typeof fetch, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (LOOPBACK.has(url.hostname)) return forward(stampServed(new Request(request, { redirect: "manual" })));
  vendorHops += 1;
  if (!vendorHost(url.hostname))
    throw new EvalTransportRefusal(
      `Eval refused non-loopback transport to ${url.hostname}: fake worlds are hermetic and no fake owns this host.`,
    );
  if (url.protocol !== "https:" || url.port)
    throw new EvalTransportRefusal(`Eval refused non-fake vendor transport: unexpected origin ${url.origin}.`);
  const presented = await credentials(request);
  const owners = [...routes].filter(
    (candidate) => candidate.hosts.includes(url.hostname) && presented.some((value) => candidate.owns(value)),
  );
  if (owners.length !== 1)
    throw new EvalTransportRefusal(
      owners.length
        ? `Eval refused non-fake vendor transport to ${url.hostname}: ${owners.length} live fakes claim one credential.`
        : `Eval refused non-fake vendor transport to ${url.hostname}: no live fake owns the presented credential.`,
    );
  const owner = owners[0]!;
  if (typeof owner.target === "function") return owner.target(request);
  const rewritten = new Request(`${owner.target}${url.pathname}${url.search}`, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    redirect: "manual",
    duplex: "half",
  } as RequestInit);
  if (owner.stampVendorOrigin) rewritten.headers.set("x-eval-vendor-origin", url.origin);
  return forward(stampServed(rewritten));
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function route(forward: typeof fetch, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let request = new Request(input, init);
  const mode = request.redirect;
  for (let hops = 0; ; hops++) {
    const replay = mode === "follow" && request.body ? request.clone() : undefined;
    const response = await hop(forward, request);
    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || mode === "manual" || location === null) return response;
    await response.body?.cancel();
    if (mode === "error") throw new TypeError("fetch failed: redirect mode is error");
    if (hops >= 20) throw new TypeError("fetch failed: redirect count exceeded");
    const next = new URL(location, request.url);
    const headers = new Headers(request.headers);
    if (next.origin !== new URL(request.url).origin)
      for (const name of ["authorization", "cookie", "proxy-authorization"]) headers.delete(name);
    const rewrite =
      (response.status === 303 && request.method !== "HEAD") ||
      ([301, 302].includes(response.status) && request.method === "POST");
    if (rewrite) for (const name of ["content-type", "content-length", "content-encoding"]) headers.delete(name);
    request = new Request(next, {
      method: rewrite ? "GET" : request.method,
      headers,
      signal: request.signal,
      ...(rewrite || !replay ? {} : { body: replay.body, duplex: "half" }),
    } as RequestInit);
  }
}

function acquire(): () => void {
  if (references++ === 0) {
    const forward = globalThis.fetch;
    original = forward;
    patch = ((input, init) => route(forward, input, init)) as typeof fetch;
    globalThis.fetch = patch;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--references > 0) return;
    if (globalThis.fetch === patch) globalThis.fetch = original!;
    original = patch = undefined;
  };
}

export function routeFakeVendor(fake: FakeRoute): () => void {
  const release = acquire();
  routes.add(fake);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    routes.delete(fake);
    release();
  };
}

export function holdFakeKitTransport(): () => void {
  const release = acquire();
  const previous = configureGuardedTransport(routedSender);
  if (holds++ === 0) previousTransport = previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--holds === 0) {
      configureGuardedTransport(previousTransport);
      previousTransport = undefined;
    }
    release();
  };
}

export function holdFakeRouting(): () => void {
  return acquire();
}

export function fakeTransportState() {
  return { routes: routes.size, references, holds, installed: patch !== undefined, vendorHops };
}
