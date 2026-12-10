// Node-only: walks the source import graph with Node filesystem APIs.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { required } from "./helpers.js";

// Guardrail: the main entry (src/index.ts) must stay Workers-clean and free of
// optional adapters. Node-only code and provider-specific auth integrations live
// behind explicit package subpaths and must NOT be reachable from index.ts.
//
// Kept dependency-free on purpose: it statically walks the relative-import graph
// with the TypeScript syntax tree, so imports in embedded Worker source strings
// are not mistaken for real module edges. node:fs / node:path here in the test
// are fine — the rule applies to src/, not to this file.

const discoveryModule = new URL("../scripts/providers.mjs", import.meta.url).href;
const { discoverProviders } = (await import(discoveryModule)) as {
  discoverProviders(root: string): Promise<{ name: string; index: string }[]>;
};
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..", "src");
const ENTRY = join(SRC, "index.ts");

const FORBIDDEN_NODE_IMPORT = /\bfrom\s+["']node:/;
const FORBIDDEN_NODE_REQUIRE = /\brequire\(\s*["']node:/;
// A dynamic import is the one way a node: builtin can reach the Workers-clean
// entry without matching either pattern above.
const FORBIDDEN_NODE_DYNAMIC_IMPORT = /\bimport\(\s*["']node:/;

/** Extract relative import/export specifiers (the `"./x.js"` in `from "./x.js"`). */
function relativeSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const parsed = ts.createSourceFile("imports.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node: ts.Node) => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? node.arguments[0]
          : undefined;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith(".")) specs.push(specifier.text);
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return specs;
}

/** Resolve an ESM specifier (`./x.js`) to its on-disk TypeScript source. */
function resolveToTs(fromFile: string, spec: string): string {
  const base = resolve(dirname(fromFile), spec);
  const candidates = base.endsWith(".js") ? [base.slice(0, -3) + ".ts"] : [base + ".ts", join(base, "index.ts"), base];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Cannot resolve "${spec}" imported from ${fromFile}`);
}

const graphs = new Map<string, Set<string>>();

/** BFS over the relative-import graph starting at `entry`, walked once per entry. */
function importGraph(entry: string): Set<string> {
  let graph = graphs.get(entry);
  if (!graph) {
    graph = walkImports(entry);
    graphs.set(entry, graph);
  }
  return graph;
}

function walkImports(entry: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    const source = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText;
    for (const spec of relativeSpecifiers(source)) {
      const target = resolveToTs(file, spec);
      if (!visited.has(target)) queue.push(target);
    }
  }
  return visited;
}

describe("src/index.ts import purity (Workers-clean entry)", { timeout: 30_000 }, () => {
  const graph = importGraph(ENTRY);

  it("INV-12: contains no `node:` builtin imports or requires", () => {
    for (const file of graph) {
      const source = readFileSync(file, "utf8");
      expect(FORBIDDEN_NODE_IMPORT.test(source), `${file} imports a node: builtin`).toBe(false);
      expect(FORBIDDEN_NODE_REQUIRE.test(source), `${file} requires a node: builtin`).toBe(false);
      expect(FORBIDDEN_NODE_DYNAMIC_IMPORT.test(source), `${file} dynamically imports a node: builtin`).toBe(false);
    }
  });

  it("INV-12: never reaches node-only modules or optional auth adapters", () => {
    const nodeAdapter = join(SRC, "node.ts");
    const sqliteStorage = join(SRC, "sqlite.ts");
    const deadboltSource = join(SRC, "deadbolt.ts");
    const d1Storage = join(SRC, "d1.ts");
    const sqlStorage = join(SRC, "storage", "sql.ts");
    const quickJsExecutor = join(SRC, "executors", "quickjs.ts");
    const quickJsChild = join(SRC, "executors", "quickjs-child.ts");
    const workerExecutor = join(SRC, "worker.ts");
    const clerkAdapter = join(SRC, "auth", "clerk.ts");
    expect(graph.has(nodeAdapter)).toBe(false);
    for (const file of graph)
      expect(readFileSync(file, "utf8")).not.toMatch(
        /(?:from|import\()\s*["'](?:eve(?:\/|["'])|@zackbart\/connecta-eve)/,
      );
    const nodeTransport = join(SRC, "http", "node-transport.ts");
    expect(graph.has(nodeTransport)).toBe(false);
    expect(importGraph(join(SRC, "worker.ts")).has(nodeTransport)).toBe(false);
    // Storage adapters are subpaths: SQLite is Node-only, and neither the D1
    // adapter nor the SQL core it shares rides the root entry.
    expect(graph.has(sqliteStorage)).toBe(false);
    expect(graph.has(deadboltSource)).toBe(false);
    expect(graph.has(d1Storage)).toBe(false);
    expect(graph.has(sqlStorage)).toBe(false);
    // The D1 subpath must stay loadable on Workers.
    for (const file of importGraph(d1Storage)) {
      expect(/from\s+["']node:/.test(readFileSync(file, "utf8")), `${file} via /d1`).toBe(false);
    }
    expect(graph.has(quickJsExecutor)).toBe(false);
    expect(graph.has(quickJsChild)).toBe(false);
    expect(graph.has(workerExecutor)).toBe(false);
    expect(graph.has(clerkAdapter)).toBe(false);
    for (const file of [
      "ui.ts",
      "google.ts",
      "providers/_shared/google/service-account.ts",
      "operator-ui/generated.ts",
      "credentials.ts",
      "activity.ts",
      "access-tokens.ts",
      "routes/access-tokens.ts",
      "github-skills.ts",
    ])
      expect(graph.has(join(SRC, file)), file).toBe(false);
    // The GitHub skill source must stay loadable on Workers.
    for (const file of importGraph(join(SRC, "github-skills.ts")))
      expect(FORBIDDEN_NODE_IMPORT.test(readFileSync(file, "utf8")), `${file} via /github-skills`).toBe(false);
    const withUi = importGraph(join(SRC, "ui.ts"));
    for (const file of [
      "credentials.ts",
      "activity.ts",
      "routes/activity.ts",
      "access-tokens.ts",
      "routes/access-tokens.ts",
    ])
      expect(withUi.has(join(SRC, file)), `UI imports ${file}`).toBe(false);
  });

  it("never imports this package by its own name", () => {
    // tsconfig.json maps `@zackbart/connecta` to src/index.ts so a suite can
    // typecheck template code that imports the package the way a deployment
    // does. Inside src/ that specifier would be a cycle through the public
    // entry, invisible to the relative-import walk above and resolvable only
    // because of that mapping — so it is banned here rather than left to
    // taste.
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) return walk(full);
        return entry.name.endsWith(".ts") ? [full] : [];
      });
    // Import positions only: the name also appears in doc comments and in
    // error messages that tell a deployment which subpath to reach for.
    const selfImports = [/^\s*(?:import|export)[^;]*?["']@zackbart\/connecta/m, /\bimport\(\s*["']@zackbart\/connecta/];
    // Provider-local eval wiring is eval harness code that never ships; like
    // eval/, it deploys connecta by its published names.
    const harness = (path: string) => {
      const [top, , folder] = relative(SRC, path).split(sep);
      return top === "providers" && folder === "eval";
    };
    for (const file of walk(SRC).filter((path) => !harness(path))) {
      const source = readFileSync(file, "utf8");
      for (const pattern of selfImports) {
        expect(pattern.test(source), `${file} imports @zackbart/connecta instead of a relative path`).toBe(false);
      }
    }
  });

  it("never reaches a prebuilt provider connection", async () => {
    const providers = await discoverProviders(resolve(SRC, ".."));
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(graph.has(provider.index), `${provider.name} is reachable from index.ts`).toBe(false);
    }
  });

  it("keeps defineProvider free of both transports, so api() providers carry no MCP graph", () => {
    // Type-only imports count: the walk is deliberately coarser than the
    // emitted JavaScript, so a type import cannot become a value import later
    // without this test noticing.
    const reached = importGraph(join(SRC, "provider.ts"));
    expect(reached.has(join(SRC, "config-schema.ts"))).toBe(true);
    for (const file of reached) {
      expect(file.startsWith(join(SRC, "connectors")), file).toBe(false);
      expect(file.startsWith(join(SRC, "runtime")), file).toBe(false);
      expect(file.startsWith(join(SRC, "auth")), file).toBe(false);
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/\bfrom\s+["'](?:effect|@modelcontextprotocol\/)/);
    }
  });
});

// Effect is the core's implementation, never its API, and never a license to
// run fibers from anywhere. These walks hold the lines the Promise edge
// (src/runtime/run.ts) depends on; see PRINCIPLES.md INV-13.

const RUNNER = join(SRC, "runtime", "run.ts");
const BROWSER_RUNNER = join(SRC, "operator-ui", "app", "run.ts");
const BROWSER_ASSETS = join(SRC, "operator-ui", "generated.ts");
// The root entry may import Effect's core module and nothing else: the
// area modules such as `effect/http-api` are allowed behind subpaths, where
// their bytes and any `@stability unstable` API changes are opt-in.
const ROOT_EFFECT_ALLOWED = new Set(["effect"]);
// Test clocks, test layers, and platform runtimes belong to a test run or a
// specific host, never to a runtime graph that ships to both Node and Workers.
const FORBIDDEN_EFFECT_PACKAGES = [
  /^effect\/testing(?:\/|$)/,
  /^@effect\/vitest(?:\/|$)/,
  /^@effect\/platform-(?:node|bun|node-shared)(?:\/|$)/,
];
// Only the edge runner may start a fiber. Anything else that does escapes the
// caller's signal, the microtask scheduler, and the error mapping, and on
// Workers a daemon fiber outlives the request that owns it.
const FIBER_STARTERS = [
  /\bEffect\.run(?:Promise|Sync|Fork|Callback)/,
  /\brunFork\b/,
  /\bforkDaemon\b/,
  /\bManagedRuntime\.make/,
];

/** Every module specifier a source file names, type-only imports included. */
function allSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const re of [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  ]) {
    for (const match of source.matchAll(re)) specs.push(required(match[1]));
  }
  return specs;
}

const isEffectSpecifier = (spec: string) => /^effect(?:\/|$)/.test(spec) || spec.startsWith("@effect/");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

// One read and one transpile per file for the whole suite: several walks below
// cover the same files, and on a loaded host the repeats were the difference
// between a walk that fits its budget and one that does not.
const sources = new Map<string, string>();
function sourceOf(file: string): string {
  let source = sources.get(file);
  if (source === undefined) {
    source = readFileSync(file, "utf8");
    sources.set(file, source);
  }
  return source;
}

const stripped = new Map<string, string>();
/** The source with comments removed, so prose about a rule never trips it. */
function codeOnly(file: string): string {
  let code = stripped.get(file);
  if (code === undefined) {
    code = ts.transpileModule(sourceOf(file), {
      fileName: file,
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        removeComments: true,
      },
    }).outputText;
    stripped.set(file, code);
  }
  return code;
}

/** Relative-import closure over test and source files, type imports included. */
function testGraph(entry: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const spec of allSpecifiers(sourceOf(file))) {
      if (!spec.startsWith(".")) continue;
      const base = resolve(dirname(file), spec);
      const stem = base.replace(/\.js$/, "");
      const target = [`${stem}.ts`, join(base, "index.ts"), base].find(
        (candidate) => candidate.endsWith(".ts") && existsSync(candidate),
      );
      if (target && !visited.has(target)) queue.push(target);
    }
  }
  return visited;
}

// These are whole-tree static walks, CPU-bound and free of timing behavior: on
// a loaded host the transpiles alone outran vitest's 5s default. The budget
// is a hang guard, not a speed assertion.
describe("Effect boundaries", { timeout: 30_000 }, () => {
  const everySource = sourceFiles(SRC);

  it("INV-12: keeps test and platform-runtime Effect packages out of src/", () => {
    for (const file of everySource) {
      for (const spec of allSpecifiers(sourceOf(file))) {
        for (const pattern of FORBIDDEN_EFFECT_PACKAGES) {
          expect(pattern.test(spec), `${file} imports ${spec}`).toBe(false);
        }
      }
    }
  });

  it("confines root Effect HTTP imports to the private dispatcher", () => {
    const graph = importGraph(ENTRY);
    for (const file of graph) {
      for (const spec of allSpecifiers(sourceOf(file))) {
        if (!isEffectSpecifier(spec)) continue;
        expect(
          ROOT_EFFECT_ALLOWED.has(spec) ||
            (file === join(SRC, "routes", "dispatch.ts") &&
              ["HttpRouter", "HttpServerError", "HttpServerRequest", "HttpServerResponse"].some(
                (name) => spec === `effect/http/${name}`,
              )),
          `${file} is reachable from index.ts and imports ${spec}`,
        ).toBe(true);
      }
    }
  });

  it("keeps the provider kit out of the root graph", () => {
    // Its Schema, Stream, and HTTP modules cost about 116 KB gzip, far past
    // the root cap's headroom; a deployment pays it through a provider entry
    // (decisions/0010-effect-provider-kit.md).
    const kit = join(SRC, "http") + "/";
    for (const file of importGraph(ENTRY)) expect(file.startsWith(kit), `index.ts reaches ${file}`).toBe(false);
  });

  it("confines Effect's unstable area modules to transport, vendor, and SQL execution modules", () => {
    // Unstable HTTP and SQL APIs are confined to their implementation modules;
    // upgrading the exact Effect pin requires deliberately checking these seams.
    const allowed = new Set([
      ...["client.ts", "oauth.ts", "vendor.ts"].map((name) => join(SRC, "http", name)),
      join(SRC, "storage", "sql-driver.ts"),
      join(SRC, "routes", "dispatch.ts"),
    ]);
    for (const file of everySource) {
      for (const spec of allSpecifiers(sourceOf(file))) {
        if (!spec.startsWith("effect/")) continue;
        expect(allowed.has(file), `${file} imports ${spec}`).toBe(true);
      }
    }
  });

  it("starts fibers only in the edge runners", () => {
    expect(existsSync(RUNNER)).toBe(true);
    expect(existsSync(BROWSER_RUNNER)).toBe(true);
    expect(importGraph(ENTRY).has(BROWSER_RUNNER)).toBe(false);
    for (const file of everySource) {
      if (file === RUNNER || file === BROWSER_RUNNER || file === BROWSER_ASSETS) continue;
      const code = codeOnly(file);
      for (const pattern of FIBER_STARTERS) {
        expect(pattern.test(code), `${file} matches ${pattern}`).toBe(false);
      }
    }
  });

  it("never logs through Effect's logger", () => {
    // Logging goes through the configured Logger, which is what honors
    // `logger: "silent"` and keeps the line format a deployment greps for.
    for (const file of everySource) {
      expect(/\bEffect\.log/.test(codeOnly(file)), `${file} calls Effect.log*`).toBe(false);
    }
  });

  it("keeps effect/testing out of every suite the Workers project runs", () => {
    for (const suite of readdirSync(HERE, { recursive: true }).filter(
      (file): file is string =>
        typeof file === "string" && file.endsWith(".test.ts") && !file.endsWith(".node.test.ts"),
    )) {
      for (const file of testGraph(join(HERE, suite))) {
        for (const spec of allSpecifiers(sourceOf(file))) {
          expect(/^effect\/testing(?:\/|$)/.test(spec), `${file} (reached from ${suite}) imports ${spec}`).toBe(false);
        }
      }
    }
  });
});

// The child runs no server orchestration: only IPC, error identity and the guest.
describe("QuickJS child import purity", () => {
  it("keeps Effect and server orchestration out of the emitted child graph", () => {
    const graph = importGraph(join(SRC, "executors", "quickjs-child.ts"));
    for (const file of graph) {
      expect(allSpecifiers(codeOnly(file)).some(isEffectSpecifier), file).toBe(false);
      expect(
        allSpecifiers(codeOnly(file)).some((s) => s.startsWith("@modelcontextprotocol/")),
        file,
      ).toBe(false);
      for (const forbidden of ["invocation.ts", "agent-routes.ts", "server.ts", "registry.ts", "catalog-service.ts"])
        expect(graph.has(join(SRC, forbidden)), forbidden).toBe(false);
    }
  });
});
