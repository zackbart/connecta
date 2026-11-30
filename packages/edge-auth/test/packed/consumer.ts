import {
  type AccessFailureReason,
  type AccessIdentity,
  type AccessResult,
  accessTokenFromRequest,
  type ClerkOAuthResult,
  type ClerkSessionResult,
  createAccessVerifier,
  verifyClerkOAuthToken,
  verifyClerkSessionToken,
} from "@zackbart/edge-auth";

const access = createAccessVerifier({
  teamDomain: "https://seraphim-studio.cloudflareaccess.com",
  audience: ["aud-1", "aud-2"],
  allowServiceTokens: true,
});

export const handle = async (request: Request): Promise<Response> => {
  const result: AccessResult = await access.verify(accessTokenFromRequest(request, { cookie: true }));
  if (!result.ok) {
    const reason: AccessFailureReason = result.reason;
    return new Response(result.message, { status: reason === "keys_unavailable" ? 503 : 401 });
  }
  const identity: AccessIdentity = result.identity;
  return new Response(
    identity.kind === "user" ? `${identity.email} ${identity.sub} ${identity.name ?? ""}` : identity.commonName,
  );
};

export const session = (token: string): Promise<ClerkSessionResult> =>
  verifyClerkSessionToken(token, {
    issuer: "https://clerk.seraphim.studio",
    jwksUrl: "https://clerk.seraphim.studio/.well-known/jwks.json",
    authorizedParties: [],
  });

export const oauth = async (token: string): Promise<string | undefined> => {
  const result: ClerkOAuthResult = await verifyClerkOAuthToken(token, {
    issuer: "https://clerk.seraphim.studio",
    jwksUrl: "https://clerk.seraphim.studio/.well-known/jwks.json",
    resource: "https://api.seraphim.studio/cms/mcp",
  });
  return result.ok ? result.userId : undefined;
};

// @ts-expect-error the audience is required
export const missingAudience = createAccessVerifier({ teamDomain: "seraphim-studio.cloudflareaccess.com" });
