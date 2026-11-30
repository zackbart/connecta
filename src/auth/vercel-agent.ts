import { decodeJwt, type JwtResult, type KeyResolver, maxJwtLength, verifyRs256Jwt } from "@zackbart/edge-auth";
import { decodeBase64url } from "../bytes.js";
import { authCall, authFlow, authMethod } from "./native.js";
import { jwksKeys, keyResolver, validJwtTime } from "./jwks-keys.js";
// Built-in workload credentials: Web APIs only; no SDK or platform import.
import type { ResolvedAgent } from "../agent-config.js";
import { AGENT_NAMESPACE, agentSubjectId, trustAgentProvider } from "../agent-identity.js";
import { withAuthenticationDeadline } from "../auth-admission.js";
import { authorizationCredential } from "../inbound-credential.js";
import type { AuthResult, InboundAuth } from "../types.js";

const ISSUER = "https://oidc.vercel.com";
const JWKS = `${ISSUER}/.well-known/jwks`;

function bearer(request: Request): string | undefined {
  const credential = authorizationCredential(request);
  return credential.kind === "bearer" ? credential.token : undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function jsonObject(part: string): Record<string, unknown> | undefined {
  if (!/^[A-Za-z0-9_-]+(?![\s\S])/.test(part)) return undefined;
  try {
    const value: unknown = JSON.parse(utf8.decode(decodeBase64url(part, true)));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function unverifiedClaims(request: Request): Record<string, unknown> | undefined {
  const token = bearer(request);
  if (token === undefined || token.length > maxJwtLength) return undefined;
  const pieces = token.split(".");
  if (pieces.length !== 3 || jsonObject(pieces[0]!) === undefined) return undefined;
  return jsonObject(pieces[1]!);
}

/** Recognition reserves Vercel's issuer namespace whatever the signature; verification still checks exact values. */
export function isVercelAgentCredential(request: Request): boolean {
  const iss = unverifiedClaims(request)?.iss;
  return typeof iss === "string" && (iss === ISSUER || iss.startsWith(`${ISSUER}/`));
}

function denied(): AuthResult {
  return {
    ok: false,
    response: Response.json(
      { error: "unauthorized" },
      {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
      },
    ),
  };
}

/** One bounded public-key cache per deployment; never retains request I/O or promises. */
export function vercelAgentAuth(agents: readonly ResolvedAgent[]): InboundAuth | undefined {
  const bindings = agents.filter((agent) => agent.vercel);
  if (bindings.length === 0) return undefined;
  const keys = jwksKeys(JWKS);

  return trustAgentProvider({
    kind: "vercel_oidc",
    activityActorNamespace: AGENT_NAMESPACE,
    recognizesCredential: isVercelAgentCredential,
    authorize: authMethod(function (request: Request) {
      return authFlow<AuthResult>(function* () {
        try {
          return (yield authCall(withAuthenticationDeadline, [
            request,
            authMethod((signal: AbortSignal) => {
              return authFlow<AuthResult>(function* () {
                const token = bearer(request);
                const jwt = token === undefined ? undefined : decodeJwt(token);
                if (
                  token === undefined ||
                  !jwt ||
                  jwt.header.alg !== "RS256" ||
                  jwt.header.crit !== undefined ||
                  jwt.header.b64 !== undefined
                )
                  return denied();
                const c = jwt.claims;
                const segment = (value: unknown, project: boolean = false): value is string =>
                  typeof value === "string" &&
                  (project ? /^[A-Za-z0-9._-]{1,128}(?![\s\S])/ : /^[A-Za-z0-9_-]{1,128}(?![\s\S])/).test(value);
                if (
                  !segment(c.owner) ||
                  !segment(c.project, true) ||
                  !segment(c.owner_id) ||
                  !segment(c.project_id) ||
                  !segment(c.environment) ||
                  c.external_sub !== undefined ||
                  (c.iss !== ISSUER && c.iss !== `${ISSUER}/${c.owner}`) ||
                  c.aud !== `https://vercel.com/${c.owner}` ||
                  c.sub !== `owner:${c.owner}:project:${c.project}:environment:${c.environment}`
                )
                  return denied();
                const agent = bindings.find(
                  ({ vercel: v }: ResolvedAgent) =>
                    v &&
                    v.team === c.owner_id &&
                    v.project === (v.project.startsWith("prj_") ? c.project_id : c.project) &&
                    v.environments.some((environment) => environment === c.environment),
                );
                if (!agent) return denied();
                if (!validJwtTime(c)) return denied();
                const resolver = (yield keyResolver(keys, signal)) as KeyResolver;
                const verified = (yield authCall(verifyRs256Jwt, [token, { keys: resolver }])) as JwtResult;
                if (!verified.ok || !validJwtTime(c)) return denied();
                return { ok: true, agent: agent.name, subjectId: agentSubjectId(agent.name) };
              });
            }),
          ])) as AuthResult;
        } catch {
          return denied();
        }
      });
    }),
  });
}
