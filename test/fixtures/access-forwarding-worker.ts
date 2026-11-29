import { cloudflareAccessAuth } from "../../src/auth/cloudflare-access.js";
import { createConnecta, customExecutor, type Connector } from "../../src/index.js";

const TEAM = "https://team.cloudflareaccess.com";
const CERTS = `${TEAM}/cdn-cgi/access/certs`;
const AUD = "a".repeat(64);
const JWKS_MS = 1_500;

let material: { assertion: string; jwk: JsonWebKey } | undefined;
let fetches = 0;

const b64 = (value: Uint8Array) =>
  btoa(String.fromCharCode(...value))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
const json = (value: unknown) => b64(new TextEncoder().encode(JSON.stringify(value)));

async function makeMaterial() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const now = Math.floor(Date.now() / 1000);
  const claims = { aud: [AUD], exp: now + 3600, iat: now, iss: TEAM, type: "app", sub: "operator-1" };
  const input = `${json({ alg: "RS256", kid: "current", typ: "JWT" })}.${json(claims)}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input));
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { assertion: `${input}.${b64(new Uint8Array(signature))}`, jwk: { ...jwk, kid: "current", alg: "RS256" } };
}

const platformFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (new Request(input, init).url !== CERTS) return platformFetch(input, init);
  fetches++;
  await new Promise((resolve) => setTimeout(resolve, JWKS_MS));
  return Response.json({ keys: [material!.jwk] });
};

const tool = {
  name: "whoami",
  description: "Report whether the person's own credential arrived",
  inputSchema: { type: "object" as const, properties: {} },
  annotations: { readOnlyHint: true },
};
const notes: Connector = {
  id: "notes",
  forwardCaller: { kind: "cloudflare-access" },
  staticTools: [tool],
  listTools: async () => [tool],
  callTool: async (_name, _args, ctx) => ({
    content: [{ type: "text", text: ctx.forwardedCredential ? "forwarded" : "none" }],
  }),
};

const app = createConnecta({
  readOnly: true,
  logger: "silent",
  connectors: [notes],
  maintainers: [{ namespace: "cloudflare-access", id: "operator-1" }],
  executor: customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" }),
  auth: cloudflareAccessAuth({ assertion: { teamDomain: "team.cloudflareaccess.com", audience: AUD } }),
});

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    material ??= await makeMaterial();
    if (new URL(request.url).pathname === "/status") return Response.json({ fetches });
    const asserted = new Request(request);
    asserted.headers.set("Cf-Access-Jwt-Assertion", material.assertion);
    return app.fetch(asserted, env, {
      waitUntil: (pending: Promise<unknown>) => ctx.waitUntil(pending),
      access: { aud: AUD, getIdentity: async () => ({ user_uuid: "operator-1", email: "alice@example.com" }) },
    });
  },
} satisfies ExportedHandler;
