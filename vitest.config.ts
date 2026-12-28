import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { build, buildSync, type Plugin } from "esbuild";

const EDGE_AUTH_SOURCE = {
  find: /^@zackbart\/edge-auth$/,
  replacement: fileURLToPath(new URL("./packages/edge-auth/src/index.ts", import.meta.url)),
};

const EXCLUDE = ["**/node_modules/**", "**/dist/**", "**/.claude/**", "**/worktrees/**"];

const WORKERS_SUITES = [
  "test/storage-sql-d1.test.ts",
  "test/catalog-cache.test.ts",
  "test/usage-guide.test.ts",
  "test/executor-native.test.ts",
  "test/executor-requests.test.ts",
  "test/guest-api-contract.test.ts",
  "test/guest-api-contract-sealing.test.ts",
  "test/guest-api-contract-deadlines.test.ts",
  "test/codemode-compat.test.ts",
  "test/auth-admission-binding.test.ts",
  "test/auth-admission-live.test.ts",
  "test/auth-admission-workerd.test.ts",
  "test/clerk-organization-workerd.test.ts",
  "test/remote-mcp-principal-forwarding.test.ts",
  "test/result-download.test.ts",
  "test/unhandled-rejections.test.ts",
];
for (const suite of WORKERS_SUITES) {
  if (suite.endsWith(".node.test.ts")) {
    throw new Error(`WORKERS_SUITES lists ${suite}; a *.node.test.ts suite runs only on Node, so remove it`);
  }
  if (/[*?[\]{}()!]/.test(suite) || !existsSync(new URL(suite, import.meta.url))) {
    throw new Error(
      `WORKERS_SUITES lists ${suite}; list each suite by the literal path of an existing file, not a glob`,
    );
  }
}

function executorBundles() {
  const sources: Record<string, string> = {
    "virtual:connecta-minified-upstream": 'export { DynamicWorkerExecutor } from "@cloudflare/codemode";',
    "virtual:connecta-duplicate-worker": 'export { workerExecutor } from "./src/worker.ts";',
  };
  return {
    name: "connecta-executor-bundles",
    resolveId(id: string) {
      return id in sources ? `\0${id}` : undefined;
    },
    load(id: string) {
      const source = sources[id.slice(1)];
      if (!source) return;
      return buildSync({
        stdin: { contents: source, resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
        bundle: true,
        format: "esm",
        platform: "neutral",
        minify: true,
        conditions: ["workerd", "browser"],
        external: ["cloudflare:workers"],
        write: false,
      }).outputFiles[0]?.text;
    },
  };
}

// Upstream: https://github.com/cloudflare/workers-sdk/blob/miniflare%405.20261129.0-beta/packages/miniflare/src/config/v4-convert.ts#L593-L614 Miniflare 5 converts a Worker's outboundService only to a function, a node handler or a named Worker and throws for an external address, so outbound fetches reach the TCP address through this forwarding Worker's service binding
function externalOutbound(name: string, address: string) {
  return {
    name,
    modules: true,
    script: "export default { fetch: (request, env) => env.EXTERNAL.fetch(request) };",
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
    serviceBindings: { EXTERNAL: { external: { address, http: {} } } },
  };
}

let clerkOrganizationScript: Promise<string> | undefined;
async function clerkOrganizationWorker() {
  const transport: Plugin = {
    name: "clerk-organization-transport",
    setup(bundle) {
      bundle.onResolve({ filter: /\/clerk-transport\.js$/ }, () => ({
        path: fileURLToPath(new URL("./test/fixtures/clerk-organization-transport.ts", import.meta.url)),
      }));
    },
  };
  clerkOrganizationScript ??= build({
    entryPoints: [fileURLToPath(new URL("./test/fixtures/clerk-organization-worker.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*"],
    plugins: [transport],
    write: false,
  }).then(({ outputFiles }) => outputFiles[0]!.text);
  return {
    name: "clerk-organization",
    modules: true,
    script: await clerkOrganizationScript,
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
    outboundService: "clerk-organization-outbound",
  };
}

const fixtureBundles = new Map<string, Promise<string>>();
function fixtureBundle(entry: string, external?: string[]): Promise<string> {
  let text = fixtureBundles.get(entry);
  if (!text) {
    text = build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "neutral",
      conditions: ["workerd", "worker", "browser"],
      ...(external ? { external } : {}),
      write: false,
    }).then(({ outputFiles }) => outputFiles[0]!.text);
    fixtureBundles.set(entry, text);
  }
  return text;
}

async function authAdmissionWorker(backend?: string) {
  return {
    name: backend ? "auth-admission-sdk" : "auth-admission",
    ...(backend ? { outboundService: "auth-admission-sdk-outbound" } : {}),
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat", "enable_request_signal", "enable_weak_ref"],
    modules: true,
    script: await fixtureBundle(
      backend ? "./test/fixtures/auth-admission/clerk.ts" : "./test/fixtures/auth-admission/index.ts",
    ),
  };
}

async function authAdmissionEntryWorker(name: string, origin: string) {
  return {
    name,
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat", "enable_request_signal", "service_binding_extra_handlers", "enable_weak_ref"],
    bindings: { ORIGIN: origin },
    serviceBindings: { SELF: name },
    modules: true,
    script: await fixtureBundle("./test/fixtures/auth-admission/entry.ts"),
  };
}

const v8Flags = new Set(process.env.MINIFLARE_WORKERD_V8_FLAGS?.split(" ").filter(Boolean));
process.env.MINIFLARE_WORKERD_V8_FLAGS = [...v8Flags.add("--expose-gc")].join(" ");

const AUTH_ADMISSION_ENTRY_ISOLATES = ["middleware", "ended"];
const bindingName = (key: string) => `AUTH_ADMISSION_${key.toUpperCase().replaceAll("-", "_")}`;

async function executorRequestsWorker(origin: string) {
  return {
    name: "executor-requests",
    modules: true,
    script: await fixtureBundle("./test/fixtures/executor-requests.ts", ["cloudflare:workers", "node:*"]),
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
    bindings: { ORIGIN: origin },
    workerLoaders: { LOADER: {} },
  };
}

export default defineConfig({
  plugins: [
    {
      name: "connecta-operator-ui-sources",
      configureVitest() {
        execFileSync(process.execPath, [fileURLToPath(new URL("./scripts/build-operator-ui.mjs", import.meta.url))], {
          stdio: "inherit",
        });
      },
    },
  ],
  test: {
    fsModuleCache: false,
    projects: [
      {
        resolve: {
          alias: [
            {
              find: "@zackbart/connecta/quickjs",
              replacement: fileURLToPath(new URL("./src/executors/quickjs.ts", import.meta.url)),
            },
            {
              find: "@zackbart/connecta/auth/access-tokens",
              replacement: fileURLToPath(new URL("./src/access-tokens.ts", import.meta.url)),
            },
            {
              find: /^@zackbart\/connecta\/providers\/(.+)$/,
              replacement: `${fileURLToPath(new URL("./src/providers/", import.meta.url))}$1/index.ts`,
            },
            {
              find: /^@zackbart\/connecta\/(.+)$/,
              replacement: `${fileURLToPath(new URL("./src/", import.meta.url))}$1.ts`,
            },
            {
              find: /^@zackbart\/connecta$/,
              replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
            },
            EDGE_AUTH_SOURCE,
          ],
        },
        test: {
          name: "node",
          allowOnly: false,
          tags: [{ name: "node" }, { name: "workers" }],
          globalSetup: [
            "./test/fixtures/transport-evidence-server.ts",
            "./test/fixtures/remote-mcp-attempt-server.ts",
            "./test/fixtures/auth-admission-server.ts",
          ],
          include: ["test/**/*.test.ts", "src/providers/**/*.test.ts", "packages/edge-auth/test/**/*.test.ts"],
          exclude: EXCLUDE,
        },
      },
      {
        resolve: { alias: [EDGE_AUTH_SOURCE] },
        plugins: [
          executorBundles(),
          cloudflareTest(async ({ inject }) => ({
            miniflare: {
              compatibilityDate: "2025-01-01",
              compatibilityFlags: [
                "nodejs_compat",
                "unhandled_rejection_after_microtask_checkpoint",
                "enable_weak_ref",
              ],
              workerLoaders: { LOADER: {} },
              d1Databases: ["STORAGE_DB"],
              serviceBindings: {
                CLERK_ORGANIZATION: "clerk-organization",
                SQL_LIFETIMES: "sql-lifetimes",
                NOTES_MCP: { name: "notes-mcp", entrypoint: "connecta" },
                NOTES_PUBLIC: "notes-mcp",
                NOTES_RPC: { name: "notes-mcp", entrypoint: "NotesRpc" },
                AUTH_ADMISSION: "auth-admission",
                ACCESS_FORWARDING: "access-forwarding",
                AUTH_ADMISSION_SDK: "auth-admission-sdk",
                EXECUTOR_REQUESTS: "executor-requests",
                ...Object.fromEntries(
                  AUTH_ADMISSION_ENTRY_ISOLATES.map((key) => `entry-${key}`).flatMap((key) => [
                    [bindingName(key), `auth-admission-${key}`],
                    [`${bindingName(key)}_CONTROL`, { name: `auth-admission-${key}`, entrypoint: "control" }],
                    [`${bindingName(key)}_MIDDLEWARE`, { name: `auth-admission-${key}`, entrypoint: "middleware" }],
                  ]),
                ),
              },
              workers: await Promise.all([
                {
                  name: "notes-mcp",
                  modules: true,
                  script: await fixtureBundle("./test/fixtures/notes-binding-worker.ts", ["cloudflare:workers"]),
                  compatibilityDate: "2025-01-01",
                  compatibilityFlags: ["nodejs_compat"],
                },
                {
                  name: "sql-lifetimes",
                  modules: true,
                  script: await fixtureBundle("./test/fixtures/d1-native-worker.ts"),
                  compatibilityDate: "2025-01-01",
                  compatibilityFlags: ["nodejs_compat"],
                  d1Databases: { DB: "sql-lifetimes" },
                },
                {
                  name: "access-forwarding",
                  modules: true,
                  script: await fixtureBundle("./test/fixtures/access-forwarding-worker.ts"),
                  compatibilityDate: "2025-01-01",
                  compatibilityFlags: ["nodejs_compat", "enable_request_signal", "enable_weak_ref"],
                },
                clerkOrganizationWorker(),
                externalOutbound("clerk-organization-outbound", inject("clerkBackendServer")),
                authAdmissionWorker(),
                authAdmissionWorker(new URL(inject("authAdmissionServer")).host),
                externalOutbound("auth-admission-sdk-outbound", new URL(inject("authAdmissionServer")).host),
                executorRequestsWorker(inject("authAdmissionServer")),
                ...AUTH_ADMISSION_ENTRY_ISOLATES.map((key) =>
                  authAdmissionEntryWorker(`auth-admission-entry-${key}`, inject("authAdmissionServer")),
                ),
              ]),
            },
          })),
        ],
        test: {
          name: "workers",
          allowOnly: false,
          tags: [
            { name: "node", skip: true, priority: 2 },
            { name: "workers", skip: false, priority: 1 },
          ],
          globalSetup: ["./test/fixtures/clerk-backend-server.ts", "./test/fixtures/auth-admission-server.ts"],
          include: WORKERS_SUITES,
          exclude: EXCLUDE,
        },
      },
    ],
  },
});
