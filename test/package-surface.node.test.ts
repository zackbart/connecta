// Node-only: walks the package tree with Node filesystem APIs.
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it } from "vitest";
import { parse as parseYaml } from "yaml";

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
const distTagScript = join(ROOT, "scripts", "npm-dist-tag.mjs");
const { distTag } = (await import(pathToFileURL(distTagScript).href)) as { distTag(version: unknown): string };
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

interface Semver {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

function parseSemver(value: string): Semver {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    value.trim(),
  );
  if (!match) throw new Error(`Unparseable semver: ${value}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareSemver(left: Semver, right: Semver): number {
  for (let index = 0; index < 3; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index]! < right.core[index]! ? -1 : 1;
  }
  const [stableLeft, stableRight] = [left.prerelease.length === 0, right.prerelease.length === 0];
  if (stableLeft || stableRight) return stableLeft === stableRight ? 0 : stableLeft ? 1 : -1;
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const [a, b] = [left.prerelease[index], right.prerelease[index]];
    if (a === b) continue;
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const [numericA, numericB] = [/^\d+$/.test(a), /^\d+$/.test(b)];
    if (numericA && numericB) return Number(a) < Number(b) ? -1 : 1;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function satisfiesCaretRange(version: string, range: string): boolean {
  const candidate = parseSemver(version);
  return range.split("||").some((arm) => {
    const trimmed = arm.trim();
    if (!trimmed.startsWith("^")) {
      throw new Error(`Only caret ranges are supported here: ${trimmed}`);
    }
    const floor = parseSemver(trimmed.slice(1));
    const [major, minor, patch] = floor.core;
    const ceiling: Semver = {
      core: major > 0 ? [major + 1, 0, 0] : minor > 0 ? [0, minor + 1, 0] : [0, 0, patch + 1],
      prerelease: [],
    };
    const prereleaseAllowed =
      candidate.prerelease.length === 0 || candidate.core.every((part, index) => part === floor.core[index]);
    return prereleaseAllowed && compareSemver(candidate, floor) >= 0 && compareSemver(candidate, ceiling) < 0;
  });
}

function lockedVersions(name: string): { resolved: string | undefined; locked: string[] } {
  const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8").split(/^---$/m).at(-1) ?? "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const key = name.startsWith("@") ? `'${escaped}'` : escaped;
  const resolved = new RegExp(`^      ${key}:\\n        specifier: .+\\n        version: ([^(\\s]+)`, "m").exec(
    lock,
  )?.[1];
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
    // Upstream: https://nodejs.org/api/sqlite.html#sqlite node:sqlite, behind ./sqlite, is unflagged from v22.13.0
    expect(packageJson.engines?.node).toBe(">=22.13.0");
    expect(packageJson.files).toEqual(
      expect.arrayContaining(["bin", "dist", "documentation", "guides", "templates", "README.md", "LICENSE"]),
    );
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

  it.each([
    ["node16", { module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 }, true],
    ["nodenext", { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }, true],
    ["bundler", { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler }, true],
    [
      "bundler with workerd and worker",
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ["workerd", "worker"],
      },
      false,
    ],
    [
      "bundler with workerd",
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ["workerd"],
      },
      false,
    ],
    [
      "bundler with worker",
      { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, customConditions: ["worker"] },
      false,
    ],
    [
      "bundler with browser",
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ["browser"],
      },
      false,
    ],
  ] satisfies [string, ts.CompilerOptions, boolean][])(
    "gives the deadbolt subpath types under %s resolution only when Node can load it",
    (_, options, resolves) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "connecta-deadbolt-types-")));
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
        writeFileSync(join(installed, "dist", "deadbolt.d.ts"), "export declare function deadboltSource(): void;\n");
        writeFileSync(join(installed, "dist", "deadbolt.js"), "export function deadboltSource() {}\n");
        writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
        const resolved = ts.resolveModuleName(
          "@zackbart/connecta/deadbolt",
          join(dir, "index.ts"),
          { ...options, strict: true, noEmit: true, types: [] },
          ts.sys,
        ).resolvedModule?.resolvedFileName;
        if (resolves) expect(resolved).toBe(join(installed, "dist", "deadbolt.d.ts"));
        else expect(resolved).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("exports ConfigError from the root as the class every subpath throws for invalid options", async () => {
    expect(Object.keys(await import("../src/index.js"))).toContain("ConfigError");
    const { ConfigError, memoryStorage } = await import("../src/index.js");
    const { AccessTokenManager } = await import("../src/access-tokens.js");
    const { googleServiceAccountToken } = await import("../src/google.js");
    expect(new ConfigError("bad")).toBeInstanceOf(TypeError);
    const throwers: Array<[string, () => unknown]> = [
      ["deadbolt", () => deadbolt.deadboltSource(undefined as never)],
      ["sqlite", () => sqlite.sqliteActivityStore(sqlite.openSqlite(":memory:"), { retentionDays: 0 })],
      ["github-skills", () => githubSkillsModule.githubSkills("docs", undefined as never)],
      ["google", () => googleServiceAccountToken({ scopes: [] } as never)],
      ["auth/access-tokens", () => new AccessTokenManager(memoryStorage(), { agents: [{} as never] })],
    ];
    for (const [entry, run] of throwers) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught, entry).toBeInstanceOf(ConfigError);
      expect((caught as Error).name, entry).toBe("ConfigError");
    }
  });

  it("exports the option and helper types its public signatures use from the same entry", () => {
    const expected: Record<string, string[]> = {
      ".": ["RetryVerdict", "UnavailableDetails", "CredentialSnapshot", "ConnectorCallError", "CredentialVault"],
      "./credentials": ["CredentialSnapshot", "CredentialVault"],
      "./worker": ["WorkerExecutorOptions", "workerExecutor"],
      "./d1": ["D1StatementBinding", "D1DatabaseBinding"],
      "./auth/access-tokens": ["AccessTokensOptions", "accessTokens"],
    };
    const files = Object.keys(expected).map((entry) => {
      const target = /"\.\/dist\/([^"]+)\.js"/.exec(JSON.stringify(packageJson.exports?.[entry]))?.[1];
      expect(target, entry).toBeDefined();
      return join(ROOT, "src", `${target}.ts`);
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
    for (const [index, [entry, names]] of Object.entries(expected).entries()) {
      const module = checker.getSymbolAtLocation(program.getSourceFile(files[index]!)!)!;
      const exported = new Set(checker.getExportsOfModule(module).map((symbol) => symbol.name));
      expect(
        names.filter((name) => !exported.has(name)),
        entry,
      ).toEqual([]);
    }
  }, 120_000);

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

  it("keeps the shipped example adapters out of the importable surface", () => {
    expect(packageJson.files).toContain("examples/worker");
    const targets = Object.entries(packageJson.exports ?? {})
      .filter(([subpath]) => subpath !== "./package.json")
      .flatMap(([, entry]) =>
        typeof entry === "string" ? [entry] : Object.values(entry as Record<string, string | null>),
      )
      .filter((target) => target !== null);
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
    expect(packageJson.dependencies).not.toHaveProperty("@cloudflare/codemode");
    expect(packageJson.peerDependenciesMeta?.["@cloudflare/codemode"]).toEqual({
      optional: true,
    });
    const published = packageJson.peerDependencies?.["@cloudflare/codemode"];
    expect(published).toBeTruthy();
    expect(satisfiesCaretRange("0.5.5", published ?? "")).toBe(true);
    expect(satisfiesCaretRange("0.5.4", published ?? "")).toBe(false);
    expect(satisfiesCaretRange("0.4.4", published ?? "")).toBe(false);
    const arms = (published ?? "").split("||").map((arm) => arm.trim());
    expect(arms).toContain(packageJson.devDependencies?.["@cloudflare/codemode"]);
    const { resolved } = lockedVersions("@cloudflare/codemode");
    expect(resolved, "@cloudflare/codemode is not in the lockfile").toBeTruthy();
    expect(
      satisfiesCaretRange(resolved ?? "", published ?? ""),
      `locked @cloudflare/codemode ${resolved} is outside the published peer range ${published}`,
    ).toBe(true);
  });

  it("reads a caret range the way npm does, widening only the leftmost non-zero component", () => {
    expect(satisfiesCaretRange("1.9.9", "^1.2.0")).toBe(true);
    expect(satisfiesCaretRange("1.1.9", "^1.2.0")).toBe(false);
    expect(satisfiesCaretRange("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesCaretRange("0.5.9", "^0.5.0")).toBe(true);
    expect(satisfiesCaretRange("0.6.0", "^0.5.0")).toBe(false);
    expect(satisfiesCaretRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesCaretRange("0.0.4", "^0.0.3")).toBe(false);
    expect(satisfiesCaretRange("0.4.9", "^0.4.4 || ^0.5.0")).toBe(true);
    expect(satisfiesCaretRange("0.6.0", "^0.4.4 || ^0.5.0")).toBe(false);
  });

  it("admits a prerelease only through a caret arm whose floor is a prerelease of the same version", () => {
    expect(satisfiesCaretRange("1.0.0-rc.1", "^1.0.0")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-rc.1", "^0.63.0")).toBe(false);
    expect(satisfiesCaretRange("1.2.0-rc.1", "^1.0.0")).toBe(false);
    expect(satisfiesCaretRange("1.0.0", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("1.9.9", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("2.0.0", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-rc.1", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("1.0.0-rc.1+sha.1", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("1.0.0-rc.2", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("1.0.0-rc.10", "^1.0.0-rc.9")).toBe(true);
    expect(satisfiesCaretRange("1.0.0-rc.0", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-rc", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-rc.1.1", "^1.0.0-rc.1")).toBe(true);
    expect(satisfiesCaretRange("1.0.0-beta.9", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-9", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("1.0.0-rc.1", "^1.0.0-1")).toBe(true);
    expect(satisfiesCaretRange("1.0.1-rc.1", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("2.0.0-rc.1", "^1.0.0-rc.1")).toBe(false);
    expect(satisfiesCaretRange("0.5.5-rc.1", "^0.5.0 || ^0.5.5-rc.0")).toBe(true);
    expect(satisfiesCaretRange("0.5.5-rc.1", "^0.5.0 || ^0.5.4-rc.0")).toBe(false);
    expect(satisfiesCaretRange("0.0.3", "^0.0.3-beta")).toBe(true);
    expect(satisfiesCaretRange("0.0.4", "^0.0.3-beta")).toBe(false);
  });

  it("reads versions from the project's lockfile document, not the pnpm pin before it", () => {
    const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
    expect(lock).toMatch(/^ {4}packageManagerDependencies:\n {6}pnpm:\n {8}specifier: /m);
    expect(lockedVersions("pnpm")).toEqual({ resolved: undefined, locked: [] });
    expect(lockedVersions("@pnpm/exe.linux-x64")).toEqual({ resolved: undefined, locked: [] });
  });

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
      const provider = (await import(pathToFileURL(index).href)) as Record<string, unknown>;
      for (const symbol of Object.keys(provider)) {
        expect(core, `core entry re-exports ${symbol} from providers/${name}`).not.toHaveProperty(symbol);
      }
    }
  }, 30_000);
});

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

describe("npm dist-tags for a release", () => {
  it("publishes a stable version to latest and a prerelease under its first identifier", () => {
    expect(distTag("0.63.0")).toBe("latest");
    expect(distTag("1.0.0")).toBe("latest");
    expect(distTag("1.0.0+sha.1")).toBe("latest");
    expect(distTag("1.0.0-rc.1")).toBe("rc");
    expect(distTag("1.0.0-beta.2")).toBe("beta");
    expect(distTag("1.0.0-rc")).toBe("rc");
    expect(distTag("1.0.0-rc.1.2")).toBe("rc");
    expect(distTag("1.0.0-rc.1+sha")).toBe("rc");
    expect(distTag("1.0.0-rc.1+sha.2")).toBe("rc");
    expect(distTag("1.0.0-vex.1")).toBe("vex");
    expect(distTag("1.0.0-xv.1")).toBe("xv");
  });

  it("refuses a prerelease whose first identifier is not a plain lowercase word", () => {
    for (const version of [
      "1.0.0-0",
      "1.0.0-1.rc",
      "1.0.0-RC.1",
      "1.0.0-Rc.1",
      "1.0.0-rc1",
      "1.0.0-next-1",
      "1.0.0-x.1",
      "1.0.0-vx.1",
      "1.0.0-vvx",
    ]) {
      expect(() => distTag(version), version).toThrow(
        /must start its prerelease with a lowercase word that is not a semver range/,
      );
    }
  });

  it("never derives latest for a prerelease", () => {
    for (const version of ["1.0.0-latest", "1.0.0-latest.1", "1.0.0-latest+sha"]) {
      expect(() => distTag(version), version).toThrow(/a prerelease never moves latest/);
    }
  });

  it("refuses a version that is not semver", () => {
    for (const version of [
      "",
      "1.0",
      "v1.0.0",
      "01.0.0",
      "1.0.0-",
      "1.0.0-rc..1",
      "1.0.0-rc.01",
      "1.0.0+",
      " 1.0.0",
      undefined,
    ]) {
      expect(() => distTag(version), String(version)).toThrow(/is not a semver version/);
    }
  });

  it("prints one output per package and nothing when any package is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "connecta-dist-tag-"));
    const manifest = (name: string, version: string) => {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, "package.json"), JSON.stringify({ name: `@scope/${name}`, version }));
      return join(dir, name);
    };
    try {
      const stable = manifest("stable", "0.2.1");
      const candidate = manifest("candidate", "1.0.0-rc.1");
      const beta = manifest("beta", "1.0.0-beta.2");
      const numeric = manifest("numeric", "1.0.0-0");
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [distTagScript, ...args], { cwd: ROOT, encoding: "utf8" });

      const mixed = run(`edge-auth=${stable}`, `eve=${candidate}`, `core=${beta}`);
      expect(mixed.status).toBe(0);
      expect(mixed.stdout).toBe("edge-auth=latest\neve=rc\ncore=beta\n");

      const refused = run(`edge-auth=${stable}`, `eve=${candidate}`, `core=${numeric}`);
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toBe(
        "@scope/numeric: 1.0.0-0 must start its prerelease with a lowercase word that is not a semver range such as x or vx, like rc in 1.0.0-rc.1, which names its npm dist-tag\n",
      );

      for (const args of [[], [stable], [`=${stable}`], ["core="]]) {
        const usage = run(...args);
        expect(usage.status, args.join(" ")).toBe(1);
        expect(usage.stdout).toBe("");
        expect(usage.stderr).toContain("Usage: node scripts/npm-dist-tag.mjs");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes every package from publish.yml under the dist-tag derived from its own version", () => {
    const source = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
    const publishLines = source.split("\n").filter((line) => /\bnpm\s+publish\b/.test(line));
    expect(publishLines.length).toBeGreaterThan(0);
    for (const line of publishLines) {
      expect([
        "npm publish --ignore-scripts --provenance",
        'npm publish --ignore-scripts --provenance --tag "$DIST_TAG"',
      ]).toContain(line.trim());
    }
    const publishByDistTag = [
      'elif [ "$DIST_TAG" = latest ]; then',
      "  npm publish --ignore-scripts --provenance",
      "else",
      '  npm publish --ignore-scripts --provenance --tag "$DIST_TAG"',
      "fi",
    ].join("\n");

    const steps = (
      parseYaml(source) as {
        jobs: Record<
          string,
          {
            steps: {
              id?: string;
              uses?: string;
              run?: string;
              env?: Record<string, string>;
              "working-directory"?: string;
            }[];
          }
        >;
      }
    ).jobs.npm!.steps;
    const deriveIndex = steps.findIndex((step) => step.id === "dist-tags");
    const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkoutIndex).toBeGreaterThanOrEqual(0);
    expect(deriveIndex, "dist-tags are derived from the checked-out release tag").toBeGreaterThan(checkoutIndex);
    expect(Object.keys(steps[deriveIndex]!).sort(), "a failed derivation fails the job").toEqual(["id", "name", "run"]);
    const derive = /^node scripts\/npm-dist-tag\.mjs((?: [a-z][a-z-]*=\S+)+) >> "\$GITHUB_OUTPUT"$/.exec(
      steps[deriveIndex]!.run?.trim() ?? "",
    );
    expect(derive, "the dist-tags step runs scripts/npm-dist-tag.mjs into $GITHUB_OUTPUT").not.toBeNull();
    const derived = new Map(
      derive![1]!
        .trim()
        .split(" ")
        .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const),
    );

    const publishing = steps.flatMap((step, index) =>
      /\bnpm\s+publish\b/.test(step.run ?? "") ? [{ step, index }] : [],
    );
    expect(
      publishing.map(({ step }) => (step.run ?? "").match(/\bnpm\s+publish\b/g)!.length).reduce((a, b) => a + b),
    ).toBe(publishLines.length);
    const published = publishing.map(({ step, index }) => {
      expect(index, "dist-tags are derived before any package is published").toBeGreaterThan(deriveIndex);
      expect(step.run, "a stable version publishes without --tag so npm still refuses to move latest down").toContain(
        publishByDistTag,
      );
      expect(step.run!.match(/\bnpm\s+publish\b/g)).toHaveLength(2);
      const output = /^\$\{\{ steps\.dist-tags\.outputs\.([a-z][a-z-]*) \}\}$/.exec(step.env?.DIST_TAG ?? "")?.[1];
      expect(output, `${step.run} must take DIST_TAG from steps.dist-tags.outputs`).toBeDefined();
      expect(derived.get(output!), `dist-tags output ${output} must read the package this step publishes`).toBe(
        step["working-directory"] ?? ".",
      );
      return derived.get(output!);
    });
    expect([...published].sort()).toEqual([...derived.values()].sort());
    expect(published).toEqual(["packages/edge-auth", "packages/connecta-eve", "."]);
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
