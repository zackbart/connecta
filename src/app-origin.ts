import { authorizationCredential } from "./inbound-credential.js";
import type { InboundAuth } from "./types.js";

const APP_ROUTE = /^\/ui\/(?:api\/connections|oauth\/[a-z0-9_-]+|credentials\/[a-z0-9_-]+(?:\/test)?)$/;
const MAX_RETURN_URL_LENGTH = 1024;

export function isAppOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.hostname.includes("*")) return false;
    return url.origin === value && (url.protocol === "https:" || (url.protocol === "http:" && loopback));
  } catch {
    return false;
  }
}

export function configuredAppOrigins(auth: readonly InboundAuth[]): readonly string[] {
  return auth.flatMap((provider) => provider.appOrigins ?? []);
}

export function appReaches(
  appOrigin: string | undefined,
  auth: readonly InboundAuth[],
  connector: { authScope?: "shared" | "personal" },
): boolean {
  return (
    appOrigin === undefined ||
    connector.authScope === "personal" ||
    auth.some((provider) => provider.sharedAppOrigins?.includes(appOrigin))
  );
}

/** The configured app origin a browser names on a connection route, before anyone is authenticated. */
export function namedAppOrigin(request: Request, origins: readonly string[]): string | undefined {
  const origin = request.headers.get("origin");
  return origin !== null && origins.includes(origin) && APP_ROUTE.test(new URL(request.url).pathname)
    ? origin
    : undefined;
}

/**
 * The app origin a request acts from: one of `origins`, on a connection route,
 * with an explicit Bearer, so no cookie authorizes one. A custom `InboundAuth`
 * accepts another app's session only while this names its origin.
 */
export function appRequestOrigin(request: Request, origins: readonly string[]): string | undefined {
  return authorizationCredential(request).kind === "bearer" ? namedAppOrigin(request, origins) : undefined;
}

/** The normalized return URL, or undefined unless it is a page on one of `origins`. */
export function returnUrl(value: unknown, origins: readonly string[]): string | undefined {
  if (typeof value !== "string" || value.length > MAX_RETURN_URL_LENGTH) return undefined;
  try {
    const url = new URL(value);
    const page = url.protocol === "https:" || url.protocol === "http:";
    if (!page || url.username || url.password || url.hash || !origins.includes(url.origin)) return undefined;
    return url.href.length > MAX_RETURN_URL_LENGTH ? undefined : url.href;
  } catch {
    return undefined;
  }
}

export function returnToApp(returnTo: string, connectorId: string, result: string): Response {
  const target = new URL(returnTo);
  target.searchParams.set("connection", connectorId);
  target.searchParams.set("connection_result", result);
  return new Response(null, {
    status: 303,
    headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

export function appPreflight(origin: string): Response {
  return withAppCors(
    new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "600",
      },
    }),
    origin,
  );
}

export function withAppCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.append("Vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
