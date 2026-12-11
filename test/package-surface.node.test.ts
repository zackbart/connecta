// Node-only: walks the package tree with Node filesystem APIs.
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";

import * as d1 from "../src/d1.js";
import * as githubSkillsModule from "../src/github-skills.js";
import * as sqlite from "../src/sqlite.js";
import * as deadbolt from "../src/deadbolt.js";
import type { ConnectaConfig, RemoteMcpOptions } from "../src/index.js";
import { GUEST_API_DECLARATION, GUEST_FUNCTIONS } from "../src/guest-functions.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const discoveryModule = new URL("../scripts/providers.mjs", import.meta.url).href;
const { discoverProviders } = (await import(discoveryModule)) as {
  discoverProviders(root: string): Promise<{ name: string; index: string }[]>;
};
const providers = await discoverProviders(ROOT);
const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  exports?: Record<string, unknown>;
  files?: string[];
  engines?: Record<string, string>;
  private?: boolean;
  publishConfig?: { access?: string };
};

// Enough semver to answer "is this version inside this caret range", which is
// the only shape the manifest's peer ranges use. Pulling `semver` in to ask a
// one-line question would put a dependency in the gate that guards the
// dependency list.
function satisfiesCaretRange(version: string, range: string): boolean {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
    if (!match) throw new Error(`Unparseable semver: ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  };
  const compare = (left: readonly number[], right: readonly number[]) => {
    for (let index = 0; index < 3; index += 1) {
      if (left[index] !== right[index]) {
        return (left[index] ?? 0) < (right[index] ?? 0) ? -1 : 1;
      }
    }
    return 0;
  };
  const candidate = parse(version);
  return range.split("||").some((arm) => {
    const trimmed = arm.trim();
    if (!trimmed.startsWith("^")) {
      throw new Error(`Only caret ranges are supported here: ${trimmed}`);
    }
    const [major, minor, patch] = parse(trimmed.slice(1));
    // Caret on a 0.x line only widens the rightmost non-zero component.
    const ceiling = major > 0 ? [major + 1, 0, 0] : minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1];
    return compare(candidate, [major, minor, patch]) >= 0 && compare(candidate, ceiling) < 0;
  });
}

// pnpm-lock.yaml read with two patterns rather than a YAML dependency, for the
// reason above. pnpm 12 writes a leading document that pins pnpm itself; the
// project's lockfile is the last document.
function lockedVersions(name: string): { resolved: string | undefined; locked: string[] } {
  const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8").split(/^---$/m).at(-1) ?? "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const key = name.startsWith("@") ? `'${escaped}'` : escaped;
  // The root importer's entry: `name:` then its `specifier:` and `version:` lines.
  const resolved = new RegExp(`^      ${key}:\\n        specifier: .+\\n        version: ([^(\\s]+)`, "m").exec(
    lock,
  )?.[1];
  // Every package key (`name@version` or `'@scope/name@version(peers)'`).
  const locked = [...lock.matchAll(new RegExp(`^  '?${escaped}@([^(':]+)`, "gm"))].map((match) => match[1]!);
  return { resolved, locked: [...new Set(locked)] };
}

describe("public package boundary", () => {
  it("is configured as a public package that ships built output", () => {
    expectTypeOf<RemoteMcpOptions["headers"]>().toEqualTypeOf<Record<string, string> | undefined>();
    expectTypeOf<NonNullable<ConnectaConfig["classification"]>[string][string]>().toEqualTypeOf<
      "read" | "read-repeatable" | "write" | "hidden"
    >();
    expect(packageJson.private).not.toBe(true);
    expect(packageJson.publishConfig?.access).toBe("public");
    // node:sqlite, behind ./sqlite, is unflagged from Node 22.13.
    expect(packageJson.engines?.node).toBe(">=22.13.0");
    expect(packageJson.files).toEqual(
      expect.arrayContaining(["bin", "dist", "documentation", "guides", "templates", "README.md", "LICENSE"]),
    );
    // No code export resolves outside dist/ — the manifest data export
    // (`./package.json`, #374) is the one exception, and it ships anyway — so
    // src/ only ever fed the source and declaration maps, and both were
    // retired with it (#346).
    // assets/ is the README hero image, which npmjs.com renders straight from
    // the repository. Neither belongs in every install.
    expect(packageJson.files).not.toContain("src");
    expect(packageJson.files).not.toContain("assets");
  });

  it("keeps SQL storage subpaths while removing past-layout migration exports", () => {
    expect(Object.keys(d1).sort()).toEqual(["d1ActivityStore", "d1Storage"]);
    expect(Object.keys(sqlite).sort()).toEqual(["openSqlite", "sqliteActivityStore", "sqliteStorage"]);
    expect(packageJson.exports).toHaveProperty("./d1");
    expect(packageJson.exports).toHaveProperty("./sqlite");
    const help = spawnSync(process.execPath, [join(ROOT, "bin/connecta.mjs"), "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain("migrate-state");
    const retired = spawnSync(
      process.execPath,
      [join(ROOT, "bin/connecta.mjs"), "migrate-state", "state.json", "connecta.sqlite"],
      { encoding: "utf8" },
    );
    expect(retired.status).toBe(1);
    expect(retired.stdout).not.toContain("migrate-state");
  });

  it("publishes deadboltSource only from its own Node-only subpath", async () => {
    expect(Object.keys(deadbolt)).toEqual(["deadboltSource"]);
    expect(packageJson.exports).toHaveProperty("./deadbolt");
    expect(readFileSync(join(ROOT, "src", "deadbolt.ts"), "utf8")).toContain('from "node:child_process"');
    expect(Object.keys(await import("../src/index.js"))).not.toContain("deadboltSource");
    expect(Object.keys(await import("../src/credentials.js"))).not.toContain("deadboltSource");
  });

  it("resolves the deadbolt subpath only under the node condition, never in a Workers bundle", async () => {
    const { build } = await import("esbuild");
    const dir = mkdtempSync(join(tmpdir(), "connecta-deadbolt-exports-"));
    try {
      const installed = join(dir, "node_modules", "@zackbart", "connecta");
      mkdirSync(join(installed, "dist"), { recursive: true });
      writeFileSync(
        join(installed, "package.json"),
        JSON.stringify({
          name: "@zackbart/connecta",
          type: "module",
          exports: { "./deadbolt": packageJson.exports?.["./deadbolt"] },
        }),
      );
      writeFileSync(
        join(installed, "dist", "deadbolt.js"),
        'export { spawn as deadboltSource } from "node:child_process";\n',
      );
      writeFileSync(join(dir, "worker.mjs"), 'export { deadboltSource } from "@zackbart/connecta/deadbolt";\n');
      const bundle = (options: { platform: "browser" | "node"; conditions?: string[] }) =>
        build({
          entryPoints: [join(dir, "worker.mjs")],
          absWorkingDir: dir,
          bundle: true,
          write: false,
          format: "esm",
          logLevel: "silent",
          metafile: true,
          ...options,
        });
      await expect(bundle({ platform: "browser", conditions: ["workerd", "worker", "browser"] })).rejects.toThrow(
        /@zackbart\/connecta\/deadbolt/,
      );
      const node = await bundle({ platform: "node" });
      expect(Object.keys(node.metafile.inputs)).toContain("node_modules/@zackbart/connecta/dist/deadbolt.js");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes githubSkills only from its own subpath", async () => {
    expect(Object.keys(githubSkillsModule).sort()).toEqual(["MAX_GITHUB_SKILL_FILE_BYTES", "githubSkills"]);
    expect(packageJson.exports).toHaveProperty("./github-skills");
    expect(Object.keys(await import("../src/index.js"))).not.toContain("githubSkills");
  });

  it("keeps the stored-auth observation capability off the root entry", async () => {
    const root = Object.keys(await import("../src/index.js"));
    expect(root).not.toContain("withStoredAuth");
    expect(root).not.toContain("storedAuthObservation");
  });

  it("keeps the Registry class, the credential vault and the meta-tool factory off the root entry", async () => {
    const root = Object.keys(await import("../src/index.js"));
    for (const internal of ["Registry", "CredentialVault", "createMetaTools"]) expect(root).not.toContain(internal);
  });

  it("INV-3: exports no accessor for the admitted caller from any entry, so only Connecta's own code reads it", () => {
    const accessors = new Set(["callerOf", "attachCaller", "tagCallerIdentity", "usesCallerIdentity"]);
    const entries = Object.entries(packageJson.exports ?? {})
      .filter(([path]) => path !== "./package.json")
      .map(([path, target]) => [path, /"\.\/dist\/([^"]+)\.js"/.exec(JSON.stringify(target))?.[1]] as const);
    expect(entries.length).toBe(Object.keys(packageJson.exports ?? {}).length - 1);
    const files = entries.map(([path, source]) => {
      expect(source, path).toBeDefined();
      return join(ROOT, "src", `${source}.ts`);
    });
    const program = ts.createProgram(files, {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    });
    const checker = program.getTypeChecker();
    for (const [index, file] of files.entries()) {
      const module = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
      const exported = checker.getExportsOfModule(module).map((symbol) => symbol.name);
      expect(exported.length, entries[index]![0]).toBeGreaterThan(0);
      expect(
        exported.filter((name) => accessors.has(name)),
        entries[index]![0],
      ).toEqual([]);
    }
  }, 120_000);

  it("keeps repository agent instructions and the spec out of the package", () => {
    for (const file of ["AGENTS.md", "CLAUDE.md", "PRINCIPLES.md", "spec"]) {
      expect(packageJson.files).not.toContain(file);
    }
  });

  it("exports exactly the documented subpaths plus the manifest", () => {
    // The manifest is a courtesy the ecosystem expects — bundler plugins,
    // framework build steps, and version probes resolve `<pkg>/package.json`
    // to read a field, and an `exports` map without it answers
    // ERR_PACKAGE_PATH_NOT_EXPORTED instead (#374). It resolves to a data
    // file, so it widens nothing: no code path becomes importable, and the
    // root entry's purity boundary is untouched.
    const providerExports = providers.map(({ name }) => `./providers/${name}`);
    expect(Object.keys(packageJson.exports ?? {}).sort()).toEqual(
      [
        ".",
        "./ui",
        "./credentials",
        "./activity",
        "./auth/access-tokens",
        "./package.json",
        "./node",
        "./sqlite",
        "./deadbolt",
        "./d1",
        "./json-schema",
        "./google",
        "./google-account",
        "./github-skills",
        "./quickjs",
        "./worker",
        "./auth/clerk",
        "./auth/cloudflare-access",
        ...providerExports,
      ].sort(),
    );
    expect(packageJson.exports?.["./package.json"]).toBe("./package.json");
  });

  // The rule is about the exports map, not the tarball: `examples/worker`
  // ships because it is the Workers starting template a consumer copies, and
  // nothing under examples/ is importable from the package.
  it("keeps the shipped example adapters out of the importable surface", () => {
    expect(packageJson.files).toContain("examples/worker");
    // `./package.json` is the manifest itself — a data file, not a code path
    // (#374) — so it is the one export that legitimately sits outside dist/.
    const targets = Object.entries(packageJson.exports ?? {})
      .filter(([subpath]) => subpath !== "./package.json")
      .flatMap(([, entry]) => (typeof entry === "string" ? [entry] : Object.values(entry as Record<string, string>)));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(target, `${target} resolves outside dist/`).toMatch(/^\.\/dist\//);
    }
  });

  it("INV-13: keeps Clerk behind an optional adapter subpath", () => {
    expect(packageJson.dependencies).not.toHaveProperty("@clerk/backend");
    expect(packageJson.peerDependencies).toHaveProperty("@clerk/backend", "^3.12.0");
    expect(packageJson.peerDependenciesMeta?.["@clerk/backend"]).toEqual({
      optional: true,
    });
    expect(packageJson.exports).toHaveProperty("./auth/clerk");
  });

  it("INV-13: keeps the YAML parser behind the GitHub skill source subpath", () => {
    expect(packageJson.dependencies).not.toHaveProperty("yaml");
    expect(packageJson.peerDependencies).toHaveProperty("yaml", "^2.9.0");
    expect(packageJson.peerDependenciesMeta?.["yaml"]).toEqual({ optional: true });
    expect(readFileSync(join(ROOT, "src", "github-skills.ts"), "utf8")).toContain('from "yaml"');
  });

  it("INV-13: keeps QuickJS behind an optional executor subpath", () => {
    expect(packageJson.dependencies).not.toHaveProperty("quickjs-emscripten");
    expect(packageJson.peerDependencies).toHaveProperty("quickjs-emscripten", "^0.32.0");
    expect(packageJson.peerDependenciesMeta?.["quickjs-emscripten"]).toEqual({
      optional: true,
    });
    expect(packageJson.exports).toHaveProperty("./quickjs");
    expect(readFileSync(join(ROOT, "src", "executors", "quickjs.ts"), "utf8")).toContain('from "node:child_process"');
    expect(readdirSync(join(ROOT, "src", "executors")).sort()).toEqual([
      "quickjs-child.ts",
      "quickjs-protocol.ts",
      "quickjs-runtime.ts",
      "quickjs.ts",
    ]);
  });

  it("INV-13: keeps Eve outside the core package", () => {
    // The deployment supplies eve; declaring even an optional peer makes pnpm
    // resolve it into every install of this repository.
    for (const field of [packageJson.dependencies, packageJson.devDependencies, packageJson.peerDependencies]) {
      expect(field).not.toHaveProperty("eve");
    }
    expect(packageJson.exports).not.toHaveProperty("./eve");
    expect(packageJson.dependencies).not.toHaveProperty("@zackbart/connecta-eve");
  });

  it("INV-13: depends on the workspace edge-auth at its exact, dependency-free version", () => {
    const edgeAuth = JSON.parse(readFileSync(join(ROOT, "packages", "edge-auth", "package.json"), "utf8"));
    expect(packageJson.dependencies?.["@zackbart/edge-auth"]).toBe(edgeAuth.version);
    expect(edgeAuth.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      expect(edgeAuth).not.toHaveProperty(field);
    }
    expect(edgeAuth.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./package.json": "./package.json",
    });
    expect(edgeAuth.files).toEqual(["dist", "README.md", "LICENSE"]);
  });

  it("INV-13: keeps the Workers executor an optional peer with a published range", () => {
    // Every Cloudflare deployment installs `@cloudflare/codemode` by hand, and
    // until #376 the only range anywhere in the package was a devDependency
    // nobody who installs the package can read. A declared optional peer makes
    // npm answer the question — silence when the version is one this release
    // supports, an ERESOLVE the consumer can act on when it is not — while the
    // optional flag keeps it out of a default install exactly like the other
    // two heavyweight peers.
    expect(packageJson.dependencies).not.toHaveProperty("@cloudflare/codemode");
    expect(packageJson.peerDependenciesMeta?.["@cloudflare/codemode"]).toEqual({
      optional: true,
    });
    const published = packageJson.peerDependencies?.["@cloudflare/codemode"];
    expect(published).toBeTruthy();
    // A published range the repository does not develop against is a claim
    // nothing checks, so the dev pin must be one of the range's own arms: the
    // two cannot drift without this line failing.
    const arms = (published ?? "").split("||").map((arm) => arm.trim());
    expect(arms).toContain(packageJson.devDependencies?.["@cloudflare/codemode"]);
    // …and the version actually resolved has to sit inside it, which is the
    // half a range string cannot state on its own.
    const { resolved } = lockedVersions("@cloudflare/codemode");
    expect(resolved, "@cloudflare/codemode is not in the lockfile").toBeTruthy();
    expect(
      satisfiesCaretRange(resolved ?? "", published ?? ""),
      `locked @cloudflare/codemode ${resolved} is outside the published peer range ${published}`,
    ).toBe(true);
  });

  // Transforms and loads every provider module cold: CPU-bound, with no timing
  // behavior. On a loaded host that outran the 5s default, so the budget here
  // is only a hang guard.
  it("publishes every provider independently from the root entry", async () => {
    expect(providers.length).toBeGreaterThan(0);
    const core = await import("../src/index.js");
    for (const { name, index } of providers) {
      expect(packageJson.exports, `src/providers/${name}/index.ts needs a ./providers/${name} export`).toHaveProperty(
        `./providers/${name}`,
        {
          types: `./dist/providers/${name}/index.d.ts`,
          import: `./dist/providers/${name}/index.js`,
        },
      );
      // A runtime specifier: the provider is loaded, not statically linked, so
      // adding one never widens what the root entry pulls in.
      const provider = (await import(pathToFileURL(index).href)) as Record<string, unknown>;
      for (const symbol of Object.keys(provider)) {
        expect(core, `core entry re-exports ${symbol} from providers/${name}`).not.toHaveProperty(symbol);
      }
    }
  }, 30_000);
});

// Effect is the core's implementation and must never become its API: a
// published declaration that names an Effect type turns every Effect upgrade
// into a breaking change for deployments that never chose Effect. These run
// the same checker the build and the tarball smoke use.
describe("repository conventions", () => {
  it("keeps CLAUDE.md a symlink to AGENTS.md", () => {
    const claude = join(ROOT, "CLAUDE.md");
    expect(
      lstatSync(claude, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(claude),
      "CLAUDE.md must be a symlink to AGENTS.md; run ln -sf AGENTS.md CLAUDE.md",
    ).toBe("AGENTS.md");
  });

  it("names each TypeScript compiler by path in scripts", () => {
    const bare = Object.entries(packageJson.scripts ?? {})
      .filter(([, command]) => /(^|[\s&;(])tsc\b/.test(command))
      .map(
        ([name]) =>
          `script ${name} runs bare tsc; use node node_modules/typescript-native/bin/tsc (no-emit) or node node_modules/typescript/bin/tsc (emit and consumer checks)`,
      );
    expect(bare).toEqual([]);
  });

  it("pins @effect/ui and @effect/ui-kit to one pkg.pr.new commit", () => {
    const commit = (name: string) =>
      /^https:\/\/pkg\.pr\.new\/.+@([0-9a-f]{7,40})$/.exec(packageJson.devDependencies?.[name] ?? "")?.[1];
    const ui = commit("@effect/ui");
    expect(
      ui !== undefined && ui === commit("@effect/ui-kit"),
      "@effect/ui and @effect/ui-kit must share one pkg.pr.new commit; bump both together",
    ).toBe(true);
  });

  it("versions connecta-eve with core", () => {
    const eve = JSON.parse(readFileSync(join(ROOT, "packages", "connecta-eve", "package.json"), "utf8"));
    expect(
      eve.version,
      "packages/connecta-eve/package.json version must equal the root version; run pnpm --filter @zackbart/connecta-eve version <version> --no-git-tag-version --no-git-checks",
    ).toBe(packageJson.version);
  });
});

describe("Effect behind the published surface", () => {
  const checker = join(ROOT, "scripts", "check-declarations.mjs");
  const runChecker = (args: string[]) =>
    spawnSync(process.execPath, [checker, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });

  describe("a checker that can fail", () => {
    const fixture = (files: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), "connecta-declarations-"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "fixture",
          exports: {
            ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          },
        }),
      );
      mkdirSync(join(dir, "dist"));
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(dir, "dist", name), text);
      }
      return dir;
    };

    it("INV-13: fails on an Effect import in a reachable declaration and names it", () => {
      const dir = fixture({
        "index.d.ts":
          'export { thing } from "./thing.js";\n' +
          'import type { Effect } from "effect";\n' +
          "export declare const run: Effect.Effect<void>;\n",
        "thing.d.ts": "export declare const thing: number;\n",
      });
      try {
        const result = runChecker(["--dist", dir]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("dist/index.d.ts:2");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    it("fails on a declaration no exports target reaches", () => {
      const dir = fixture({
        "index.d.ts": "export declare const value: number;\n",
        "orphan.d.ts": "export declare const internal: string;\n",
      });
      try {
        const result = runChecker(["--dist", dir]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("dist/orphan.d.ts: orphan declaration");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  });

  it("pins Effect v4 to one exact version", () => {
    // An exact pin: within the 4.x long-term-support line the http, http-api,
    // schema, and sql area modules still carry `@stability unstable`, so every
    // Effect upgrade is its own deliberate pull request. A deployment that also
    // depends on Effect (Alchemy, for one) must pin this same version to
    // resolve a single copy.
    const pin = packageJson.dependencies?.effect;
    expect(pin, "effect is not a runtime dependency").toBeTruthy();
    expect(pin).toMatch(/^4\.\d+\.\d+$/);
    expect(packageJson.peerDependencies).not.toHaveProperty("effect");
    expect(packageJson.devDependencies).not.toHaveProperty("effect");
    const effect = lockedVersions("effect");
    expect(effect.resolved, "locked effect differs from the pin").toBe(pin);
    expect(effect.locked, "a second copy of effect is locked").toEqual([pin]);
  });
});

// The execute_code description shows the model compact guest shapes instead of
// the published GuestApi names. Compile them against GuestApi so they cannot
// drift: compact arguments and GuestApi arguments are assignable both ways (a
// compact argument the host would refuse fails, and so does a returned handle,
// result or block the compact shape cannot take back), every GuestApi result is
// assignable to its compact shape, and no compact field is absent from GuestApi.
// call's object overload is GuestApi-only; the compact form shows the first.
// result declares both forms: Parameters reads the paging form, and WholeForm
// extracts the first, { all: true }, for the same checks.
describe("advertised guest API declaration", () => {
  const file = join(ROOT, "test", "__advertised-guest-api__.ts");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts"],
    types: [],
    strict: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const methods = GUEST_FUNCTIONS.flatMap((fn) => (fn.budget === "once" ? [] : [fn.name]));
  let previous: ts.Program | undefined;
  const diagnostics = (declaration: string): string[] => {
    const source = `import type { GuestApi } from "../src/guest-types.js";
${declaration}
type Compact = typeof connecta;
declare const real: GuestApi;
declare function accepts<A extends unknown[], R>(compact: (...args: A) => R): (real: (...args: A) => R) => void;
type First<F> = F extends { (...args: infer A): unknown; (...args: infer _B): unknown } ? A : never;
${methods
  .map(
    (method) => `accepts(connecta.${method})(real.${method});
declare const ${method}Args: ${method === "result" ? `Parameters<GuestApi["result"]>` : `First<GuestApi["${method}"]>`};
export const ${method}: Parameters<Compact["${method}"]> = ${method}Args;`,
  )
  .join("\n")}
type WholeForm<F> = F extends { (...args: infer A): infer R; (...args: infer _B): unknown } ? (...args: A) => R : never;
declare const compactWhole: WholeForm<Compact["result"]>;
declare const realWhole: WholeForm<GuestApi["result"]>;
accepts(compactWhole)(realWhole);
export const resultWhole: Parameters<typeof compactWhole> = [] as unknown as Parameters<typeof realWhole>;
type Keys<T> = T extends unknown ? keyof T : never;
type At<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;
type Invented<C, R> = C extends readonly (infer CE)[]
  ? R extends readonly (infer RE)[] ? Invented<CE, RE> : never
  : C extends object ? { [K in keyof C]-?: K extends Keys<R> ? Invented<C[K], At<R, K>> : K }[keyof C] : never;
type Drift = {
  [M in keyof Compact]:
    | Invented<Parameters<Compact[M]>, Parameters<GuestApi[M]>>
    | Invented<Awaited<ReturnType<Compact[M]>>, Awaited<ReturnType<GuestApi[M]>>>;
}[keyof Compact];
export const invented: [Drift] extends [never] ? true : Drift = true;
type WholeDrift =
  | Invented<Parameters<typeof compactWhole>, Parameters<typeof realWhole>>
  | Invented<Awaited<ReturnType<typeof compactWhole>>, Awaited<ReturnType<typeof realWhole>>>;
export const inventedWhole: [WholeDrift] extends [never] ? true : WholeDrift = true;
export const missing: [Exclude<keyof GuestApi, keyof Compact>] extends [never] ? true : Exclude<keyof GuestApi, keyof Compact> = true;
`;
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, version, ...rest) =>
      name === file ? ts.createSourceFile(name, source, version) : getSourceFile(name, version, ...rest);
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (name) => name === file || fileExists(name);
    previous = ts.createProgram([file], options, host, previous);
    const checked = previous.getSourceFile(file)!;
    return [...previous.getSyntacticDiagnostics(checked), ...previous.getSemanticDiagnostics(checked)].map(
      (diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    );
  };

  it("INV-3: compact shapes match GuestApi", () => {
    expect(GUEST_API_DECLARATION).toMatch(/^declare const connecta: \{\n/);
    expect(diagnostics(GUEST_API_DECLARATION)).toEqual([]);
  }, 60_000);

  it.each([
    ["an invented result field", "nextOffset?: number }>;", "nextCursor?: number }>;"],
    ["an invented argument", "query?: string;", "q?: string;"],
    ["a wrong result type", "hasMore: boolean;", "hasMore: number;"],
    ["a refused argument", "addresses?: string[];", "addresses?: number[];"],
    ["a missing method", "\nskill(name: string, options?: { file?: string }): Promise<{ text: string }>;", ""],
    ["an optional authored field", "data: string; mimeType: string }", "data: string; mimeType?: string }"],
    ["an untyped authored block", '{ type: "text"; text: string }', "{ type: string; text: string }"],
    ["a native block it cannot take back", '| { type: "resource_link"; uri: string; name: string }', ""],
    ["a handle it cannot take back", "truncated: true; hint: string }", "truncated: true }"],
    ["an emit that refuses forwarded blocks", "emit(block: Block | Native |", "emit(block: Block |"],
    ["a result that refuses its handle", "result(id: string | Paged, options?:", "result(id: string, options?:"],
    [
      "a whole result that refuses its handle",
      "result(id: string | Paged, options: {",
      "result(id: string, options: {",
    ],
    ["a whole result read as a page", "{ all: true }): Promise<Data>;", "{ all: true }): Promise<{ text: string }>;"],
    ["a whole result with an invented option", "options: { all: true })", "options: { all: true; page?: number })"],
  ])(
    "rejects %s",
    (_name, from, to) => {
      expect(GUEST_API_DECLARATION).toContain(from);
      expect(diagnostics(GUEST_API_DECLARATION.replace(from, to))).not.toEqual([]);
    },
    60_000,
  );

  it("gives every guest function a one-line purpose", () => {
    const source = readFileSync(join(ROOT, "src", "guest-functions.ts"), "utf8");
    const documented = [...source.matchAll(/^ {2}\/\*\* .+ \*\/\n {2}\{\n {4}name: "(\w+)"/gm)].map((m) => m[1]);
    expect(documented).toEqual(GUEST_FUNCTIONS.map((fn) => fn.name));
  });

  it("refuses an authored block the host would reject", () => {
    const program = (block: string) => `${GUEST_API_DECLARATION}\nconnecta.emit(${block});`;
    expect(diagnostics(program('{ type: "image", data: "aGk=", mimeType: "image/png" }'))).toEqual([]);
    expect(diagnostics(program('{ type: "image", data: "aGk=" }'))).not.toEqual([]);
    expect(diagnostics(program('{ format: "json", data: { count: 1 } }'))).not.toEqual([]);
    expect(
      diagnostics(program('{ format: "paged", valueFormat: "text", totalBytes: 100, truncated: true, hint: "page" }')),
    ).not.toEqual([]);
    expect(diagnostics(program('{ type: "video", data: "aGk=", mimeType: "video/mp4" }'))).not.toEqual([]);
  }, 60_000);
});
