// Node-only: walks the source import graph with Node filesystem APIs.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { GUEST_FUNCTIONS } from "../src/guest-functions.js";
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
const FORBIDDEN_NODE_SIDE_EFFECT_IMPORT = /\bimport\s+["']node:/;
const NODE_BUILTIN_FORMS = [
  FORBIDDEN_NODE_IMPORT,
  FORBIDDEN_NODE_REQUIRE,
  FORBIDDEN_NODE_DYNAMIC_IMPORT,
  FORBIDDEN_NODE_SIDE_EFFECT_IMPORT,
];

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

  it("INV-12: the root, D1 and GitHub skill entries name no node: builtin in any import form, side-effect imports included", () => {
    for (const entry of ["index.ts", "d1.ts", "github-skills.ts"])
      for (const file of importGraph(join(SRC, entry)))
        for (const form of NODE_BUILTIN_FORMS)
          expect(form.test(readFileSync(file, "utf8")), `${file} via ${entry} matches ${form}`).toBe(false);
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
    expect(graph.has(join(SRC, "storage", "sql-driver.ts"))).toBe(false);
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
      "routes/operator.ts",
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

  it("never reaches a prebuilt provider connection", async () => {
    const providers = await discoverProviders(resolve(SRC, ".."));
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      expect(graph.has(provider.index), `${provider.name} is reachable from index.ts`).toBe(false);
    }
  });

  it("builds Vercel workload credentials on Web APIs, with no vendor SDK or platform module", () => {
    const own = allSpecifiers(readFileSync(join(SRC, "auth", "vercel-agent.ts"), "utf8"));
    expect(own.filter((spec) => !spec.startsWith("."))).toEqual(["@zackbart/edge-auth"]);
    for (const file of importGraph(join(SRC, "auth", "vercel-agent.ts"))) {
      for (const spec of allSpecifiers(readFileSync(file, "utf8"))) {
        expect(spec, file).not.toMatch(/^(?:cloudflare:|@vercel\/|node:)/);
      }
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

  it("keeps agent identity free of credential, auth, runtime and storage modules, so core reads it without them", () => {
    const reached = importGraph(join(SRC, "agent-identity.ts"));
    expect(reached.has(join(SRC, "config-schema.ts"))).toBe(true);
    for (const file of reached) {
      for (const dir of ["auth", "connectors", "runtime", "storage"])
        expect(file.startsWith(join(SRC, dir)), file).toBe(false);
      expect(basename(file), file).not.toMatch(/^(?:access-tokens|credential|inbound-credential|secret)/);
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\b(?:from|import)\s*\(?\s*["']effect["'/]/);
    }
  });

  it("keeps the catalog policy free of the MCP client the catalog cache adapter imports", () => {
    const reached = importGraph(join(SRC, "catalog-policy.ts"));
    expect(reached.has(join(SRC, "catalog-cache.ts"))).toBe(false);
    for (const file of reached) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\bfrom\s+["']@modelcontextprotocol\/client/);
    }
  });

  it("keeps the operator contract type-only, so the browser bundle and connecta/ui share it with no runtime code", () => {
    expect(codeOnly(join(SRC, "operator-ui", "contract.ts")).trim()).toBe("export {};");
  });

  it("keeps api-connector free of the grant machinery api() supplies to it", () => {
    expect(importGraph(join(SRC, "connectors", "api-connector.ts")).has(join(SRC, "auth", "static-oauth.ts"))).toBe(
      false,
    );
  });

  it("keeps every provider's eval deploy module loadable in workerd", async () => {
    const providers = await discoverProviders(resolve(SRC, ".."));
    const deploys = providers
      .map((provider) => join(dirname(provider.index), "eval", "deploy.ts"))
      .filter((file) => existsSync(file));
    expect(deploys.length).toBeGreaterThan(0);
    for (const deploy of deploys) {
      const entries = [deploy];
      for (const [, name] of readFileSync(deploy, "utf8").matchAll(/["']@zackbart\/connecta\/providers\/([\w-]+)["']/g))
        entries.push(join(SRC, "providers", required(name), "index.ts"));
      for (const file of entries.flatMap((entry) => [...importGraph(entry)])) {
        const source = readFileSync(file, "utf8");
        for (const pattern of [FORBIDDEN_NODE_IMPORT, FORBIDDEN_NODE_DYNAMIC_IMPORT, /\bimport\s+["']node:/])
          expect(pattern.test(source), `${file} via ${deploy}`).toBe(false);
      }
    }
  });

  it("keeps the guest function list import-free data with no implementation", () => {
    const file = join(SRC, "guest-functions.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ESNext, true);
    const modules: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        modules.push(node.getText(source));
      else if (
        ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) ||
        (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")))
      )
        modules.push(node.getText(source));
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(modules).toEqual([]);
    expect(JSON.parse(JSON.stringify(GUEST_FUNCTIONS))).toStrictEqual(GUEST_FUNCTIONS);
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
const ROOT_EFFECT_ALLOWED = new Map([
  [
    "effect",
    "Effect's core module; area modules such as effect/http-api stay behind subpaths, where their bytes and any @stability unstable API are opt-in",
  ],
]);
// Only the edge runner may start a fiber. Anything else that does escapes the
// caller's signal, the microtask scheduler, and the error mapping, and on
// Workers a daemon fiber outlives the request that owns it.
const FIBER_STARTERS = [/\brunFork\b/, /\bforkDaemon\b/];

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

  it("still uses every root Effect allowance, so an allowance outlives no import", () => {
    const named = new Set([...importGraph(ENTRY)].flatMap((file) => allSpecifiers(sourceOf(file))));
    for (const [spec, reason] of ROOT_EFFECT_ALLOWED) expect(named.has(spec), `${spec}: ${reason}`).toBe(true);
  });

  it("lets only the downstream OAuth adapters open request and call Context views", () => {
    const nativeCall = join(SRC, "auth", "native-call.ts");
    const importers = everySource.filter((file) =>
      allSpecifiers(sourceOf(file)).some(
        (spec) => spec.startsWith(".") && resolve(dirname(file), spec).replace(/\.js$/, ".ts") === nativeCall,
      ),
    );
    expect(importers.length).toBeGreaterThan(0);
    for (const file of importers)
      expect(
        file === join(SRC, "auth", "static-oauth.ts") || file.startsWith(join(SRC, "connectors", "remote-mcp")),
        file,
      ).toBe(true);
  });

  it("keeps the provider kit out of the root graph", () => {
    // Its Schema, Stream, and HTTP modules cost about 116 KB gzip, far past
    // the root cap's headroom; a deployment pays it through a provider entry.
    const kit = join(SRC, "http") + "/";
    for (const file of importGraph(ENTRY)) expect(file.startsWith(kit), `index.ts reaches ${file}`).toBe(false);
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

describe("history-only activity values", () => {
  it("spells batch_call, resume_execution, paused and approved only where a stored row is typed, checked or shown", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !/^providers\/|generated\.ts$/.test(file),
    );
    const spelled: Record<string, Record<string, number>> = {};
    for (const literal of ["batch_call", "resume_execution", "paused", "approved"])
      for (const file of files) {
        const count = readFileSync(join(SRC, file), "utf8").split(`"${literal}"`).length - 1;
        if (count) (spelled[literal] ??= {})[`src/${file}`] = count;
      }
    expect(spelled).toEqual({
      batch_call: { "src/activity.ts": 1, "src/operator-record.ts": 1 },
      resume_execution: { "src/activity.ts": 1, "src/operator-record.ts": 1 },
      paused: { "src/activity.ts": 1, "src/operator-ui/view.ts": 1, "src/routes/ui-config.ts": 1 },
      approved: {
        "src/activity.ts": 1,
        "src/operator-ui/app/pages/activity.ts": 1,
        "src/operator-ui/view.ts": 1,
        "src/routes/ui-config.ts": 1,
      },
    });
  });
});

describe("request read memo consumers", { timeout: 30_000 }, () => {
  const MEMO_HANDLES: Readonly<Record<string, readonly string[]>> = {
    "runtime/request-reads.ts": ["RequestReads"],
    "runtime/request-scope.ts": ["ownerReads", "requestReads"],
    "runtime/call.ts": ["viewReads"],
    "credential-reads.ts": ["credentialReads", "readStoredCredential", "registerCredentialReads"],
  };
  const REVIEWED_CONSUMERS: Readonly<Record<string, readonly string[]>> = {
    "catalog-cache.ts": ["RequestReads", "ownerReads"],
    "catalog-service.ts": ["requestReads"],
    "connector-status.ts": ["requestReads"],
    "connectors/negotiation-cache.ts": ["viewReads"],
    "credential-reads.ts": ["RequestReads"],
    "credentials.ts": ["RequestReads", "registerCredentialReads"],
    "registry.ts": ["readStoredCredential", "requestReads"],
    "routes/ui-data.ts": ["credentialReads", "requestReads"],
    "runtime/call.ts": ["RequestReads", "requestReads"],
    "runtime/request-scope.ts": ["RequestReads", "retained.reads"],
  };
  const fromSrc = (file: string) => file.slice(SRC.length + 1);
  const NAMES_A_HOME = /["'][^"']*\b(?:request-reads|request-scope|call|credential-reads)\.js["']/;
  const RETAINED_READS = /\bretained\s*\??\.\s*reads\b/;

  const leftmost = (name: ts.EntityName): string => (ts.isIdentifier(name) ? name.text : leftmost(name.left));

  function memoHandlesTaken(file: string): string[] {
    const taken: string[] = [];
    if (RETAINED_READS.test(sourceOf(file)) && RETAINED_READS.test(codeOnly(file))) taken.push("retained.reads");
    if (!NAMES_A_HOME.test(sourceOf(file))) return taken;
    const handlesOf = (spec: string) =>
      spec.startsWith(".") ? MEMO_HANDLES[fromSrc(resolve(dirname(file), spec).replace(/\.js$/, ".ts"))] : undefined;
    const take = (handles: readonly string[], names: readonly string[] | "every") => {
      for (const name of names === "every" ? handles : names) if (handles.includes(name)) taken.push(name);
    };
    const parsed = ts.createSourceFile(file, sourceOf(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const handles = ts.isStringLiteral(node.moduleSpecifier) ? handlesOf(node.moduleSpecifier.text) : undefined;
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (handles)
          take(
            handles,
            bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
              ? bindings.elements.map((element) => (element.propertyName ?? element.name).text)
              : "every",
          );
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        const handles = handlesOf(node.argument.literal.text);
        if (handles) take(handles, node.qualifier ? [leftmost(node.qualifier)] : "every");
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [specifier] = node.arguments;
        const handles = specifier && ts.isStringLiteral(specifier) ? handlesOf(specifier.text) : undefined;
        if (handles) take(handles, "every");
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    return [...new Set(taken)].sort();
  }

  it("names every module that reaches a request's read memo, so a new memoized read that gates authority or decides a write is a reviewed change", () => {
    const consumers: Record<string, string[]> = {};
    for (const file of sourceFiles(SRC)) {
      const taken = memoHandlesTaken(file);
      if (taken.length) consumers[fromSrc(file)] = taken;
    }
    expect(consumers).toEqual(
      Object.fromEntries(Object.entries(REVIEWED_CONSUMERS).map(([file, names]) => [file, [...names].sort()])),
    );
  });
});

describe("the walks these checks rely on", () => {
  function fixtureTree(files: Record<string, string>): { root: string; [Symbol.dispose](): void } {
    const root = mkdtempSync(join(tmpdir(), "connecta-purity-"));
    for (const [name, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), source);
    }
    return { root, [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("follows a value import and not a type-only one, so a module reached only by type stays outside an import boundary", () => {
    const boundary = "export type Shape = { id: string };\nexport const shape = { id: 'x' };\n";
    using tree = fixtureTree({
      "value-entry.ts": 'import { shape } from "./boundary/value.js";\nexport const out = shape;\n',
      "type-entry.ts": [
        'import type { Shape } from "./boundary/typed.js";',
        'import { shape } from "./boundary/used-as-type.js";',
        'export type { Shape as Again } from "./boundary/re-exported.js";',
        "export let out: Shape | typeof shape | undefined;",
      ].join("\n"),
      "boundary/value.ts": boundary,
      "boundary/typed.ts": boundary,
      "boundary/used-as-type.ts": boundary,
      "boundary/re-exported.ts": boundary,
    });
    const at = (name: string) => join(tree.root, name);
    expect([...walkImports(at("value-entry.ts"))].sort()).toEqual([at("boundary/value.ts"), at("value-entry.ts")]);
    expect([...walkImports(at("type-entry.ts"))]).toEqual([at("type-entry.ts")]);
    expect([...testGraph(at("type-entry.ts"))].sort()).toEqual(
      ["boundary/re-exported.ts", "boundary/typed.ts", "boundary/used-as-type.ts", "type-entry.ts"].map(at),
    );
    expect(allSpecifiers('import type { Shape } from "./boundary/typed.js";')).toEqual(["./boundary/typed.js"]);
  });

  it("takes an edge from every relative import and export form, and none from module text inside a string", () => {
    const source = [
      'import { a } from "./a.js";',
      'export { b } from "../b.js";',
      'export * from "./c/index.js";',
      'import "./side.js";',
      'const lazy = () => import("./lazy.js");',
      'import { pipe } from "effect";',
      'const runner = `import { run } from "./embedded-runner.js";\nexport default run;`;',
      "const guest = 'export * from \"./embedded-guest.js\"';",
      "export { lazy, runner, guest, pipe };",
    ].join("\n");
    expect(relativeSpecifiers(source)).toEqual(["./a.js", "../b.js", "./c/index.js", "./side.js", "./lazy.js"]);
  });

  it("resolves a specifier to the TypeScript source it names and refuses one that names no file", () => {
    using tree = fixtureTree({ "a.ts": "", "dir/index.ts": "" });
    const from = join(tree.root, "entry.ts");
    expect(resolveToTs(from, "./a.js")).toBe(join(tree.root, "a.ts"));
    expect(resolveToTs(from, "./a")).toBe(join(tree.root, "a.ts"));
    expect(resolveToTs(from, "./dir")).toBe(join(tree.root, "dir", "index.ts"));
    expect(() => resolveToTs(from, "./missing.js")).toThrow(`Cannot resolve "./missing.js" imported from ${from}`);
  });

  it("names a node: builtin in each import form by that form's own pattern alone", () => {
    const samples: [RegExp, string][] = [
      [FORBIDDEN_NODE_IMPORT, 'import { readFile } from "node:fs";'],
      [FORBIDDEN_NODE_IMPORT, "export * from 'node:path';"],
      [FORBIDDEN_NODE_REQUIRE, 'const fs = require( "node:fs");'],
      [FORBIDDEN_NODE_DYNAMIC_IMPORT, 'const fs = await import("node:fs");'],
      [FORBIDDEN_NODE_DYNAMIC_IMPORT, "const fs = await import( 'node:fs');"],
      [FORBIDDEN_NODE_SIDE_EFFECT_IMPORT, 'import "node:fs";'],
      [FORBIDDEN_NODE_SIDE_EFFECT_IMPORT, "import 'node:fs';"],
    ];
    for (const [form, sample] of samples)
      expect(
        NODE_BUILTIN_FORMS.filter((pattern) => pattern.test(sample)),
        sample,
      ).toEqual([form]);
    const clean = 'import { readFile } from "fs-extra";\nconst scheme = "node:fs";\nconst load = import("./node.js");';
    expect(NODE_BUILTIN_FORMS.filter((pattern) => pattern.test(clean))).toEqual([]);
  });

  it("reads a fiber starter in code and never in a comment that names one", () => {
    using tree = fixtureTree({
      "prose.ts":
        "/** Effect.runFork belongs to the edge runner. */\n// Effect.forkDaemon(program)\nexport const runForkless = 1;\n",
      "fork.ts":
        'import { Effect } from "effect";\nexport const start = (program: Effect.Effect<void>) => Effect.runFork(program);\n',
      "daemon.ts":
        'import { Effect } from "effect";\nexport const start = (program: Effect.Effect<void>) => Effect.forkDaemon(program);\n',
    });
    const starters = (name: string) =>
      FIBER_STARTERS.filter((pattern) => pattern.test(codeOnly(join(tree.root, name)))).map(String);
    expect(FIBER_STARTERS.filter((pattern) => pattern.test(sourceOf(join(tree.root, "prose.ts"))))).toHaveLength(2);
    expect(starters("prose.ts")).toEqual([]);
    expect(starters("fork.ts")).toEqual([String(/\brunFork\b/)]);
    expect(starters("daemon.ts")).toEqual([String(/\bforkDaemon\b/)]);
  });

  it("walks each entry once, and reads each file once for the whole suite", () => {
    expect(importGraph(ENTRY)).toBe(importGraph(ENTRY));
    using tree = fixtureTree({ "memo.ts": "export const first = 1;\n" });
    const file = join(tree.root, "memo.ts");
    const read = sourceOf(file);
    const code = codeOnly(file);
    writeFileSync(file, "export const second = 2;\n");
    expect(sourceOf(file)).toBe(read);
    expect(codeOnly(file)).toBe(code);
    expect(code).toContain("first");
  });
});

describe("Workers project membership", { timeout: 30_000 }, () => {
  const ROOT = resolve(SRC, "..");
  const WORKERS_ONLY_MODULE = /["'](?:cloudflare:(?:test|workers)|virtual:connecta-[\w-]+)["']/;
  const WORKERD_RUNTIME_SUITES: ReadonlyMap<string, string> = new Map([
    [
      "test/unhandled-rejections.test.ts",
      "checks workerd's own unhandled-rejection reporting, which needs its isolate and no binding",
    ],
  ]);
  const suitesUnder = (dir: string) =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".test.ts") && !file.endsWith(".node.test.ts") && !file.includes("node_modules"))
      .map((file) => `${dir}/${file}`);
  const reachesWorkersOnlyModule = (suite: string) =>
    [...testGraph(join(ROOT, suite))].some((file) => WORKERS_ONLY_MODULE.test(codeOnly(file)));

  function membershipProblems(
    suites: readonly string[],
    listed: ReadonlySet<string>,
    reaches: (suite: string) => boolean,
    reasons: ReadonlyMap<string, string>,
  ): string[] {
    const problems: string[] = [];
    for (const suite of suites)
      if (reaches(suite) && !listed.has(suite))
        problems.push(`${suite} reaches a Workers-only module but is not listed`);
    for (const suite of listed) {
      if (!suites.includes(suite)) problems.push(`${suite} is listed but is no suite`);
      else if (!reaches(suite) && !reasons.has(suite)) problems.push(`${suite} is listed with no reason`);
    }
    for (const [suite, reason] of reasons) {
      if (!listed.has(suite)) problems.push(`${suite} has a reason but is not listed: ${reason}`);
      else if (reaches(suite))
        problems.push(`${suite} reaches a Workers-only module, so its reason is no longer needed`);
    }
    return problems;
  }

  it("names each suite workerd should run and does not, and each it runs without a binding or a reason", () => {
    const reaching = new Set(["binding.test.ts", "reasoned-but-reaching.test.ts", "unlisted.test.ts"]);
    expect(
      membershipProblems(
        [
          "binding.test.ts",
          "reasoned.test.ts",
          "reasoned-but-reaching.test.ts",
          "unreasoned.test.ts",
          "unlisted.test.ts",
        ],
        new Set([
          "binding.test.ts",
          "reasoned.test.ts",
          "reasoned-but-reaching.test.ts",
          "unreasoned.test.ts",
          "missing.test.ts",
        ]),
        (suite) => reaching.has(suite),
        new Map([
          ["reasoned.test.ts", "needs the isolate"],
          ["reasoned-but-reaching.test.ts", "needs the isolate"],
          ["unlisted-reason.test.ts", "needs the isolate"],
        ]),
      ),
    ).toEqual([
      "unlisted.test.ts reaches a Workers-only module but is not listed",
      "unreasoned.test.ts is listed with no reason",
      "missing.test.ts is listed but is no suite",
      "reasoned-but-reaching.test.ts reaches a Workers-only module, so its reason is no longer needed",
      "unlisted-reason.test.ts has a reason but is not listed: needs the isolate",
    ]);
  });

  it("runs on workerd exactly the suites that reach a Workers binding or bundle, and each that needs workerd's own runtime for a named reason", async () => {
    const v8Flags = process.env.MINIFLARE_WORKERD_V8_FLAGS;
    const configModule = new URL("../vitest.config.ts", import.meta.url).href;
    const { default: config } = (await import(configModule).finally(() => {
      if (v8Flags === undefined) delete process.env.MINIFLARE_WORKERD_V8_FLAGS;
      else process.env.MINIFLARE_WORKERD_V8_FLAGS = v8Flags;
    })) as { default: { test: { projects: { test: { name: string; include: string[] } }[] } } };
    const include = (name: string) => config.test.projects.find((project) => project.test.name === name)?.test.include;
    const listed = new Set(include("workers"));
    const roots = include("node")?.map((glob) => glob.replace(/\/\*\*\/\*\.test\.ts$/, "")) ?? [];
    expect(roots).toContain("test");
    for (const root of roots) expect(existsSync(join(ROOT, root)), root).toBe(true);
    expect(listed.size).toBeGreaterThan(0);
    expect(
      membershipProblems(roots.flatMap(suitesUnder), listed, reachesWorkersOnlyModule, WORKERD_RUNTIME_SUITES),
    ).toEqual([]);
  });
});
