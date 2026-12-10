import { builtinModules } from "node:module";
import { defineConfig } from "oxlint";

type Pattern = { regex: string; message: string };
type Path = { name: string; importNames?: string[]; message: string };
type Property = { object: string; property: string; message: string };

const NODE_ENTRIES = [
  "src/node.ts",
  "src/sqlite.ts",
  "src/deadbolt.ts",
  "src/executors/quickjs.ts",
  "src/http/node-transport.ts",
];
const AREA_FILES = [
  "src/http/client.ts",
  "src/http/oauth.ts",
  "src/http/vendor.ts",
  "src/storage/sql-driver.ts",
  "src/routes/dispatch.ts",
];
const RUNNERS = ["src/runtime/run.ts", "src/operator-ui/app/run.ts"];
const CONSOLE_FILES = ["src/config.ts", "src/node.ts", "src/executors/quickjs.ts"];
const GENERATED = ["src/auth/clerk-sdk/generated.ts", "src/page-styles.ts"];
const NO_COMMENTS = ["packages/**", "scripts/**"];

const builtins = builtinModules.filter((name) => /^[a-z]/.test(name) && !name.includes("/"));
const builtin = (message: string): Pattern => ({ regex: `^(node:|(${builtins.join("|")})(/|$))`, message });

const self: Path = {
  name: "@zackbart/connecta",
  message: "Import the module by its relative path: inside src/ the package name is a cycle through the public entry.",
};
const effectNamespace: Path = {
  name: "effect",
  importNames: ["ManagedRuntime"],
  message:
    'Import named modules (import { Effect } from "effect"): a namespace import hides fiber starters and Effect.log from lint, and only src/runtime/run.ts owns a ManagedRuntime.',
};
const createRequire: Path = {
  name: "node:module",
  importNames: ["createRequire"],
  message: "src/ is ESM: use import or import().",
};
const selfSubpath: Pattern = { regex: "^@zackbart/connecta/", message: self.message };
const testPackages: Pattern = {
  regex: "^(effect/testing|@effect/vitest|@effect/platform(-[a-z-]+)?)(/|$)",
  message: "Test and platform-runtime Effect packages never ship in src/ (INV-12): keep them in test/.",
};
const areaModules: Pattern = {
  regex: "^effect/",
  message: `Effect's unstable area modules are confined to ${AREA_FILES.join(", ")}: import from "effect" or route through one of those modules.`,
};
const nodeInSrc = builtin(
  `src/ runs on Workers: only ${NODE_ENTRIES.join(", ")} import Node builtins. Use a Web API, or move the code behind one of those subpaths.`,
);
const nodeInTest = builtin(
  "Only a suite named *.node.test.ts imports Node builtins: rename it and start it with `// Node-only: <reason>`.",
);

const restrict = (paths: Path[], patterns: Pattern[]) => ["error", { paths, patterns }] as const;
const without = <T>(list: T[], ...dropped: T[]) => list.filter((item) => !dropped.includes(item));
const srcPaths = [self, effectNamespace, createRequire];
const srcPatterns = [selfSubpath, testPackages, areaModules, nodeInSrc];

const properties = (object: string, names: string[], message: string): Property[] =>
  names.map((property) => ({ object, property, message }));
const fiberStarters = [
  ...properties(
    "Effect",
    ["runPromise", "runPromiseExit", "runSync", "runSyncExit", "runFork", "runCallback"].flatMap((name) => [
      name,
      `${name}With`,
    ]),
    "Only src/runtime/run.ts and src/operator-ui/app/run.ts start fibers: call runEdge or detach from src/runtime/run.ts.",
  ),
  ...properties(
    "Effect",
    ["forkDaemon"],
    "A daemon fiber outlives its request (INV-7): use forkRequest or forkOwned from src/runtime/run.ts.",
  ),
  ...properties(
    "ManagedRuntime",
    ["make"],
    "Only src/runtime/run.ts and src/operator-ui/app/run.ts own a runtime: call runEdge or detach from src/runtime/run.ts.",
  ),
];
const effectLogs = properties(
  "Effect",
  ["log", "logTrace", "logDebug", "logInfo", "logWarning", "logError", "logFatal", "logWithLevel"],
  'Log through the configured Logger so logger: "silent" holds.',
);
const consoleCalls = properties(
  "console",
  ["log", "info", "warn", "error", "debug", "trace", "dir", "table"],
  'Log through the configured Logger: console ignores logger: "silent".',
);
const forbid = (...lists: Property[][]) => ["error", ...lists.flat()] as const;
const edgeAuthEffect = "@zackbart/edge-auth has no dependencies: use WebCrypto and plain TypeScript, not Effect.";

export default defineConfig({
  plugins: ["typescript", "unicorn", "oxc", "promise", "node", "vitest"],
  categories: { correctness: "error" },
  rules: {
    "promise/no-callback-in-promise": "off",
    "promise/valid-params": "off",
    "vitest/expect-expect": "off",
    "vitest/no-conditional-expect": "off",
    "vitest/no-standalone-expect": "off",
    "vitest/require-mock-type-parameters": "off",
    "vitest/require-to-throw-message": "off",
    "vitest/valid-expect": "off",
    "vitest/no-identical-title": "error",
    "vitest/valid-title": ["error", { allowArguments: true }],
    "typescript/ban-ts-comment": [
      "error",
      { "ts-expect-error": "allow-with-description", "ts-ignore": true, "ts-nocheck": true },
    ],
    "typescript/no-inferrable-types": ["error", { ignoreParameters: true }],
    "typescript/no-unsafe-function-type": "error",
    eqeqeq: ["error", "always", { null: "ignore" }],
    "no-empty": ["error", { allowEmptyCatch: true }],
    "no-useless-concat": "error",
    "no-useless-return": "error",
    "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
    "preserve-caught-error": "error",
    "oxc/no-accumulating-spread": "error",
    "unicorn/no-thenable": "error",
    "unicorn/no-useless-spread": "error",
    "unicorn/prefer-set-has": "error",
  },
  overrides: [
    { files: ["test/**/*.test.ts"], rules: { "no-restricted-imports": restrict([], [nodeInTest]) } },
    { files: ["**/*.node.test.ts"], rules: { "no-restricted-imports": "off" } },
    {
      files: ["src/**"],
      rules: {
        "no-restricted-imports": restrict(srcPaths, srcPatterns),
        "no-restricted-properties": forbid(fiberStarters, effectLogs, consoleCalls),
        "no-restricted-globals": ["error", { name: "require", message: createRequire.message }],
        "node/no-process-env": "error",
      },
    },
    {
      files: ["src/**/*.test.ts"],
      rules: { "no-restricted-imports": restrict(srcPaths, [...without(srcPatterns, nodeInSrc), nodeInTest]) },
    },
    {
      files: ["src/**/*.node.test.ts"],
      rules: { "no-restricted-imports": restrict(srcPaths, without(srcPatterns, nodeInSrc)) },
    },
    { files: AREA_FILES, rules: { "no-restricted-imports": restrict(srcPaths, without(srcPatterns, areaModules)) } },
    { files: NODE_ENTRIES, rules: { "no-restricted-imports": restrict(srcPaths, without(srcPatterns, nodeInSrc)) } },
    {
      files: ["src/providers/*/eval/**"],
      rules: {
        "no-restricted-imports": restrict(without(srcPaths, self), without(srcPatterns, selfSubpath, nodeInSrc)),
      },
    },
    {
      files: RUNNERS,
      rules: {
        "no-restricted-imports": restrict(without(srcPaths, effectNamespace), srcPatterns),
        "no-restricted-properties": forbid(effectLogs, consoleCalls),
      },
    },
    { files: ["src/providers/tithely/provider.test.ts"], rules: { "node/no-process-env": "off" } },
    { files: CONSOLE_FILES, rules: { "no-restricted-properties": forbid(fiberStarters, effectLogs) } },
    {
      files: GENERATED,
      rules: {
        "no-restricted-properties": forbid(fiberStarters, effectLogs),
        ...Object.fromEntries(
          [
            "node/no-process-env",
            "prefer-const",
            "no-unused-expressions",
            "eqeqeq",
            "no-unused-vars",
            "constructor-super",
            "typescript/no-inferrable-types",
            "preserve-caught-error",
            "unicorn/no-useless-fallback-in-spread",
            "unicorn/prefer-set-has",
            "typescript/ban-ts-comment",
            "oxc/no-accumulating-spread",
            "no-unreachable",
            "no-cond-assign",
          ].map((rule) => [rule, "off"]),
        ),
      },
    },
    { files: NO_COMMENTS, jsPlugins: ["./scripts/oxlint-plugin.mjs"], rules: { "connecta/no-comments": "error" } },
    {
      files: ["packages/edge-auth/src/**"],
      rules: {
        "no-restricted-imports": restrict(
          [{ name: "effect", message: edgeAuthEffect }],
          [{ regex: "^(effect/|@effect/)", message: edgeAuthEffect }],
        ),
      },
    },
  ],
});
