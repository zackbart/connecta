import { cloudflare } from "./index.js";
type Options = Parameters<typeof cloudflare>[1];
const options: Options = { "purpose":"Audit fixture", "auth":{"type":"apiToken"} };
export const fixture = {
  name: "cloudflare",
  options,
  cases: [{"label":"padded-purpose","options":{"purpose":"  Audit fixture  "}},{"label":"default","options":{}},{"label":"pinned","options":{"accountId":"acct-fixture","pin":{"accountIds":["acct-fixture"]}}},{"label":"global-key","options":{"auth":{"type":"globalApiKey"},"pin":{"zoneIds":["zone-fixture"]}}}],
  create(id = "fixture", overrides: Partial<Options> = {}) {
    return cloudflare(id, { ...options, ...overrides } as Options);
  },
  conventions: {"verbs":["verify","list","graphql","cloudflare"],"nestedDescriptionExceptions":[],"auth":"credential"},
};

export const createAuthored = () => fixture.create();
