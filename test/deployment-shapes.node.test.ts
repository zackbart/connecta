// Node-only: walks the template and example trees and runs the Node template's
import { required, TEST_VAULT_KEY } from "./helpers.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import workerConfig from "../examples/worker/src/connecta.config.js";
import { AccessTokenManager } from "../src/access-tokens.js";
import { createConnecta, customExecutor } from "../src/index.js";
import nodeConfig from "../templates/node/src/connecta.config.js";

vi.mock("@cloudflare/vitest-plugin", () => ({
  cloudflareTest: (options: unknown) => ({ name: "@cloudflare/vitest-plugin", options }),
}));

vi.mock("esbuild", async (importOriginal) => {
  const esbuild = await importOriginal<typeof import("esbuild")>();
  return { ...esbuild, build: vi.fn(esbuild.build), buildSync: vi.fn(esbuild.buildSync) };
});

vi.mock("../src/worker.js", () => ({
  workerExecutor: () => customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" }),
}));

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(ROOT, "templates", "node");

const WORKER = join(ROOT, "examples", "worker");

const read = (...segments: string[]) => readFileSync(join(TEMPLATE, ...segments), "utf8");
const readWorker = (...segments: string[]) => readFileSync(join(WORKER, ...segments), "utf8");

const PUBLISHABLE_KEY = "pk_test_" + Buffer.from("example.clerk.accounts.dev$", "utf8").toString("base64");

describe("deployment shapes", () => {
  it("deploys the Worker with an Alchemy stack that keeps its state and declares its secrets, since each deploy deletes bindings set elsewhere", () => {
    const stack = readWorker("alchemy.run.ts");
    const code = stack
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(code).toMatch(/D1\.Database\("ConnectaDB", \{[^}]*\}\)\.pipe\(\s*Alchemy\.RemovalPolicy\.retain\(\)/);
    for (const binding of [
      "CONNECTA_DB: database",
      "LOADER: Cloudflare.WorkerLoader()",
      "PUBLIC_URL: Cloudflare.Worker.URL",
      "CONNECTA_MAINTAINERS:",
      'CREDENTIAL_ENCRYPTION_KEY: Config.Redacted("CREDENTIAL_ENCRYPTION_KEY")',
    ]) {
      expect(code).toContain(binding);
    }
    const flags = [
      "nodejs_compat",
      "enable_request_signal",
      "enable_weak_ref",
      "unhandled_rejection_after_microtask_checkpoint",
    ];
    expect(code).toContain('date: "2025-01-01"');
    for (const flag of flags) {
      expect(code.match(/flags:\s*\[([^\]]*)\]/)?.[1]).toContain(`"${flag}"`);
      expect(readWorker("wrangler.jsonc").match(/"compatibility_flags":\s*\[([^\]]*)\]/)?.[1]).toContain(`"${flag}"`);
    }
    expect(readWorker("wrangler.jsonc")).toContain('"compatibility_date": "2025-01-01"');
    expect(code).toMatch(/Cloudflare\.Worker\("Connecta", \{[\s\S]*\n\s+access,\n/);
    expect(code).toContain("/agent/*`");
    expect(code.match(/decision: "bypass"/g)).toHaveLength(1);
    expect(code).toContain("Alchemy.localState()");
    expect(readFileSync(join(ROOT, ".gitignore"), "utf8")).toContain(".alchemy/");

    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const effect = manifest.dependencies["effect"];
    expect(effect).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.devDependencies["@effect/platform-node"]).toBe(effect);
    const readme = readWorker("README.md");
    for (const pin of [
      `alchemy@${manifest.devDependencies["alchemy"]}`,
      `effect@${effect}`,
      `@effect/platform-node@${effect}`,
    ]) {
      expect(readme).toContain(pin);
    }
  });

  it("switches every Node template module on from the environment, reading Compose's empty pass-through as unset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connecta-template-"));
    let files = 0;
    const base = () => ({ CONNECTA_DATABASE: join(dir, `state-${++files}.sqlite`) });
    try {
      expect(() => nodeConfig({ ...base(), CLERK_SECRET_KEY: "sk_test_only" })).toThrow(
        "needs both CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY",
      );
      expect(() => nodeConfig({ ...base(), CLERK_PUBLISHABLE_KEY: PUBLISHABLE_KEY })).toThrow(
        "needs both CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY",
      );
      const off = createConnecta({ ...nodeConfig({ ...base(), CONNECTA_CREDENTIAL_KEY: "" }), logger: "silent" });
      const quiet = off.describeConfig();
      expect(quiet.auth.map((provider) => provider.kind)).toEqual(["access_token"]);
      expect(quiet.modules).toMatchObject({
        ui: { enabled: true },
        accessTokens: { enabled: true },
        vault: { enabled: false },
        activity: { enabled: false },
      });
      expect(quiet.storage).toEqual({ configured: true, kind: "sqlite" });
      expect(quiet.limits.discovery).toMatchObject({ catalogZeroTtlSeconds: { source: "config", value: 300 } });
      await off.close();

      const on = createConnecta({
        ...nodeConfig({
          ...base(),
          PUBLIC_URL: "https://connecta.example",
          CLERK_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
          CLERK_SECRET_KEY: "sk_test_template",
          CONNECTA_MAINTAINERS: "user_one, user_two",
          CONNECTA_CREDENTIAL_KEY: TEST_VAULT_KEY,
          CONNECTA_ACTIVITY: "on",
        }),
        logger: "silent",
      });
      const full = on.describeConfig();
      expect(full.auth.map((provider) => provider.kind)).toEqual(["access_token", "clerk"]);
      expect(full.modules).toMatchObject({
        vault: { enabled: true, sealsOAuth: true },
        activity: {
          enabled: true,
          readable: true,
          deploymentId: "production",
          store: { kind: "sqlite", retentionDays: 90 },
        },
      });
      expect(full.connectors.map((connector) => connector.id)).toEqual(["time"]);
      expect(full.maintainers.map(({ id }) => id)).toEqual(["user_one", "user_two"]);
      expect(full.pools.map(({ name, members }) => ({ name, members }))).toEqual([
        { name: "local-machine", members: [{ kind: "agent", name: "local-machine" }] },
      ]);
      await on.close();
      expect(() =>
        createConnecta({
          ...nodeConfig({ ...base(), CLERK_PUBLISHABLE_KEY: PUBLISHABLE_KEY, CLERK_SECRET_KEY: "sk_test_template" }),
          logger: "silent",
        }),
      ).toThrow("ConnectaConfig.maintainers is required with inbound auth");
      const organizationId = `org_${"A".repeat(27)}`;
      expect(() => nodeConfig({ ...base(), CLERK_ORGANIZATION_ID: organizationId })).toThrow(
        "CLERK_ORGANIZATION_ID needs CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY",
      );
      const organization = (CLERK_ORGANIZATION_ID: string) =>
        nodeConfig({
          ...base(),
          CLERK_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
          CLERK_SECRET_KEY: "sk_test_template",
          CLERK_ORGANIZATION_ID,
          CONNECTA_MAINTAINERS: "user_one",
        });
      expect(() => organization("org_typo")).toThrow("`organizationId` is not a Clerk organization ID");
      await createConnecta({ ...organization(organizationId), logger: "silent" }).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const env = read(".env.example");
    for (const variable of [
      "CLERK_PUBLISHABLE_KEY",
      "CLERK_SECRET_KEY",
      "CLERK_ORGANIZATION_ID",
      "CONNECTA_MAINTAINERS",
      "CONNECTA_CREDENTIAL_KEY",
      "CONNECTA_DATABASE",
      "CONNECTA_ACTIVITY",
    ]) {
      expect(env).toContain(variable);
      expect(read("docker-compose.yml")).toContain(variable);
    }
  });

  it("switches every Worker example module on from its environment", async () => {
    const d1 = { prepare: () => ({ bind: () => ({}) }), batch: async () => [] };
    const base = {
      CONNECTA_DB: d1,
      PUBLIC_URL: "https://worker.example",
      CONNECTA_MAINTAINERS: "operator@example.com",
      LOADER: { get: () => ({}) },
    };
    const env = (extra: Record<string, unknown>) =>
      ({ ...base, ...extra }) as unknown as Parameters<typeof workerConfig>[0];
    const config = workerConfig(env({}));
    expect(config).not.toHaveProperty("identity");
    const off = createConnecta({ ...config, logger: "silent" });
    const quiet = off.describeConfig();
    expect(quiet.maintainers).toEqual([{ namespace: "cloudflare-access", id: "operator@example.com" }]);
    expect(quiet.auth).toEqual([
      { kind: "access_token", interactive: false },
      { kind: "cloudflare-access", interactive: true, ui: "cloudflare-access" },
    ]);
    expect(quiet.modules).toMatchObject({
      ui: { enabled: true },
      accessTokens: { enabled: true },
      vault: { enabled: false },
      activity: { enabled: false },
    });
    expect(quiet.storage).toEqual({ configured: true, kind: "d1" });
    expect(quiet.connectors.find((connector) => connector.id === "notion")).toMatchObject({
      authScope: "shared",
      endpoint: { origin: "https://mcp.notion.com", path: "/mcp" },
      auth: { mode: "oauth" },
      transport: { requireHttps: true },
    });
    expect(quiet.limits.discovery).toMatchObject({ catalogZeroTtlSeconds: { source: "config", value: 300 } });
    await off.close();
    const on = createConnecta({
      ...workerConfig(env({ CREDENTIAL_ENCRYPTION_KEY: TEST_VAULT_KEY, CONNECTA_ACTIVITY: "on" })),
      logger: "silent",
    });
    expect(on.describeConfig().modules).toMatchObject({
      accessTokens: { enabled: true },
      vault: { enabled: true },
      activity: { enabled: true, deploymentId: "production", store: { kind: "d1", retentionDays: 90 } },
    });
    await on.close();
    const wrangler = readWorker("wrangler.jsonc")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(wrangler).not.toContain("kv_namespaces");
    expect(wrangler.match(/"binding":/g)).toHaveLength(2);
    expect(wrangler).toContain('"binding": "CONNECTA_DB"');
    expect(wrangler).toContain('"binding": "LOADER"');
  });

  it("serves the Worker example's local wrangler dev origin without redirecting it away", async () => {
    const publicUrl = readWorker("wrangler.jsonc").match(/"PUBLIC_URL":\s*"([^"]+)"/)?.[1];
    expect(publicUrl).toBe("http://localhost:8787");
    const app = createConnecta({
      ...workerConfig({
        CONNECTA_DB: { prepare: () => ({ bind: () => ({}) }), batch: async () => [] },
        PUBLIC_URL: publicUrl,
        CONNECTA_MAINTAINERS: "operator@example.com",
        LOADER: { get: () => ({}) },
      } as unknown as Parameters<typeof workerConfig>[0]),
      logger: "silent",
    });
    try {
      for (const path of ["/mcp", "/"]) {
        const response = await app.fetch(new Request(`${publicUrl}${path}`));
        await response.body?.cancel();
        expect(response.status, path).not.toBe(308);
        expect(response.headers.get("location"), path).toBeNull();
      }
    } finally {
      await app.close();
    }
  });

  it("keeps empty storage fail-closed and admits only issued agent tokens (INV-4)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connecta-template-auth-"));
    const staticToken = `cta_${"A".repeat(43)}`;
    const env = { CONNECTA_DATABASE: join(dir, "state.sqlite"), CONNECTA_TOKEN: staticToken };
    const config = nodeConfig(env);
    const app = createConnecta({ ...config, logger: "silent" });
    const initialize = async (token?: string, path = "/agent/local-machine") => {
      const response = await app.fetch(
        new Request(`http://localhost:8787${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "template-test", version: "1" },
            },
          }),
        }),
      );
      await response.body?.cancel();
      return response;
    };
    try {
      expect(app.describeConfig().auth.map((provider) => provider.kind)).toEqual(["access_token"]);
      expect((await app.fetch(new Request("http://localhost:8787/health"))).status).toBe(200);
      expect((await initialize()).status).toBe(401);
      expect((await initialize(staticToken)).status).toBe(401);
      expect(config.agents).toEqual(["local-machine"]);
      const manager = new AccessTokenManager(config.storage!, { agents: config.agents ?? [] });
      const { token } = await manager.rotate("local-machine", "local-provisioning");
      expect(token).toMatch(/^cta_[A-Za-z0-9_-]{43}$/);
      expect((await initialize(token)).status).toBe(200);
      expect((await initialize(token, "/mcp")).status).toBe(401);
      const { token: rotated } = await manager.rotate("local-machine", "local-provisioning");
      expect((await initialize(token)).status).toBe(401);
      expect((await initialize(rotated)).status).toBe(200);
      await manager.revoke("local-machine");
      expect((await initialize(rotated)).status).toBe(401);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(read(".env.example")).toMatch(/^CONNECTA_TOKEN=\s*$/m);
    expect(read("docker-compose.yml")).not.toMatch(/^\s+CONNECTA_TOKEN:/m);
    expect(read("src", "connecta.config.ts")).not.toContain("CONNECTA_TOKEN");
  });
});

interface MiniflareWorker {
  name: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  serviceBindings?: Record<string, string | { name: string; entrypoint?: string }>;
}
interface WorkersProjectOptions {
  miniflare: Omit<MiniflareWorker, "name"> & { workers: MiniflareWorker[] };
}
type ResolveWorkersOptions = (context: { inject(key: string): string }) => Promise<WorkersProjectOptions>;
interface VitestProject {
  test: { name: string };
  resolve?: { alias?: unknown };
  plugins?: { name?: string; options?: ResolveWorkersOptions }[];
}

interface WorkersHarness {
  config: { test: { fsModuleCache?: boolean; projects: VitestProject[] } };
  v8Flags: string[];
  resolveOptions: () => Promise<WorkersProjectOptions>;
}
async function loadWorkersHarness(): Promise<WorkersHarness> {
  const before = process.env.MINIFLARE_WORKERD_V8_FLAGS;
  let v8Flags: string[] = [];
  const configModule = new URL("../vitest.config.ts", import.meta.url).href;
  const { default: config } = (await import(/* @vite-ignore */ configModule).finally(() => {
    v8Flags = process.env.MINIFLARE_WORKERD_V8_FLAGS?.split(" ") ?? [];
    if (before === undefined) delete process.env.MINIFLARE_WORKERD_V8_FLAGS;
    else process.env.MINIFLARE_WORKERD_V8_FLAGS = before;
  })) as { default: WorkersHarness["config"] };
  const plugin = config.test.projects
    .find((project) => project.test.name === "workers")
    ?.plugins?.find((candidate) => candidate.name === "@cloudflare/vitest-plugin");
  if (!plugin?.options) throw new Error("The Workers project has no Cloudflare test plugin options");
  const resolveWorkersOptions = plugin.options;
  const inject = (key: string) =>
    ({ clerkBackendServer: "127.0.0.1:9", authAdmissionServer: "http://127.0.0.1:9" })[key] ?? "";
  return { config, v8Flags, resolveOptions: () => resolveWorkersOptions({ inject }) };
}
let harness: Promise<WorkersHarness> | undefined;
const workersHarness = () => (harness ??= loadWorkersHarness());

function exampleCompatibility(): { date: string; flags: string[] } {
  const wrangler = readWorker("wrangler.jsonc");
  return {
    date: required(wrangler.match(/"compatibility_date":\s*"([^"]+)"/)?.[1]),
    flags: [...required(wrangler.match(/"compatibility_flags":\s*\[([^\]]*)\]/)?.[1]).matchAll(/"([^"]+)"/g)].map(
      ([, flag]) => required(flag),
    ),
  };
}

describe("the Workers test project", { timeout: 60_000 }, () => {
  const workerNamed = (options: WorkersProjectOptions, name: string) =>
    required(options.miniflare.workers.find((worker) => worker.name === name));

  it("bundles each fixture Worker once per run, with esbuild's asynchronous build and never its event-loop-blocking buildSync", async () => {
    vi.resetModules();
    const { resolveOptions } = await loadWorkersHarness();
    const { build, buildSync } = await import("esbuild");
    const first = await resolveOptions();
    const entries = vi.mocked(build).mock.calls.map(([options]) => options.entryPoints);
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map(String)).size).toBe(entries.length);
    const second = await resolveOptions();
    expect(vi.mocked(build)).toHaveBeenCalledTimes(entries.length);
    expect(vi.mocked(buildSync)).not.toHaveBeenCalled();
    expect(second.miniflare.workers.map((worker) => worker.name)).toEqual(
      first.miniflare.workers.map((worker) => worker.name),
    );
  });

  it("runs the Workers project under the Worker example's compatibility date, rejection reporting and weak references", async () => {
    const example = exampleCompatibility();
    const { miniflare } = await (await workersHarness()).resolveOptions();
    expect(miniflare.compatibilityDate).toBe(example.date);
    for (const flag of ["unhandled_rejection_after_microtask_checkpoint", "enable_weak_ref"])
      expect(miniflare.compatibilityFlags.includes(flag), flag).toBe(example.flags.includes(flag));
  });

  it("runs the organization-mode clerkAuth Worker on the Worker example's compatibility date and flags", async () => {
    const example = exampleCompatibility();
    const clerk = workerNamed(await (await workersHarness()).resolveOptions(), "clerk-organization");
    expect(clerk.compatibilityDate).toBe(example.date);
    for (const flag of clerk.compatibilityFlags) expect(example.flags, flag).toContain(flag);
  });

  it("gives the native admission Workers the Worker example's weak references, so a charge whose work workerd cancelled can be collected", async () => {
    const example = exampleCompatibility();
    const options = await (await workersHarness()).resolveOptions();
    for (const name of ["auth-admission", "auth-admission-sdk"])
      expect(workerNamed(options, name).compatibilityFlags.includes("enable_weak_ref"), name).toBe(
        example.flags.includes("enable_weak_ref"),
      );
  });

  it("runs the executor request Worker on a compatibility date from 2025-06-16, where workerd binds async context to its request", async () => {
    const { compatibilityDate } = workerNamed(await (await workersHarness()).resolveOptions(), "executor-requests");
    expect(compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(compatibilityDate >= "2025-06-16", compatibilityDate).toBe(true);
  });

  it("starts workerd with --expose-gc, so a collection scenario can force a full collection", async () => {
    expect((await workersHarness()).v8Flags).toContain("--expose-gc");
  });

  it("transforms every module afresh in each run, with no persistent module cache", async () => {
    expect((await workersHarness()).config.test.fsModuleCache).toBe(false);
  });

  it("resolves every published subpath to the source module its dist entry is built from", async () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      exports: Record<string, string | { import?: string; node?: string }>;
    };
    const subpaths = Object.entries(manifest.exports).filter(([subpath]) => subpath !== "./package.json");
    expect(subpaths.length).toBeGreaterThan(30);
    for (const [subpath, target] of subpaths) {
      const dist = required(typeof target === "string" ? target : (target.import ?? target.node));
      const source = join(ROOT, dist.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts"));
      const specifier = `@zackbart/connecta${subpath.slice(1)}`;
      const resolved = await import(/* @vite-ignore */ specifier).catch((error: unknown) => error);
      expect(resolved, specifier).toBe(await import(/* @vite-ignore */ source));
    }
  });
});
