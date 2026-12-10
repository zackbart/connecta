import type { AuthResult, IdentityReference, InboundAuth } from "../../src/types.js";

export const TEST_MACHINE_NAMESPACE = "connecta:test-machine";

const testMaintainers = new WeakMap<InboundAuth, IdentityReference>();

export function testMaintainerOf(provider: InboundAuth): IdentityReference | undefined {
  return testMaintainers.get(provider);
}

export function registerTestMaintainer<T extends InboundAuth>(provider: T, principal: IdentityReference): T {
  testMaintainers.set(provider, principal);
  return provider;
}

export function machineAuth(
  secret: string,
  { subjectId, principal = true }: { subjectId?: string; principal?: boolean } = {},
): InboundAuth {
  const matches = (request: Request): boolean => request.headers.get("authorization") === `Bearer ${secret}`;
  const reference = { namespace: TEST_MACHINE_NAMESPACE, id: subjectId ?? "machine" };
  const auth = {
    kind: "access_token",
    recognizesCredential: matches,
    authorize(request: Request): AuthResult {
      if (matches(request)) {
        return {
          ok: true,
          ...(subjectId === undefined ? {} : { subjectId }),
          ...(principal ? { principal: reference } : {}),
        };
      }
      return {
        ok: false,
        response: Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            headers: { "WWW-Authenticate": "Bearer" },
          },
        ),
      };
    },
  };
  return principal ? registerTestMaintainer(auth, reference) : auth;
}
