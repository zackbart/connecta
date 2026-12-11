import { readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdk = resolve(root, "node_modules/@clerk/backend");
const manifest = JSON.parse(await readFile(resolve(sdk, "package.json"), "utf8"));
if (manifest.version !== "3.12.0") throw new Error("Clerk adapter requires the reviewed 3.12.0 build");
const generatedPath = resolve(root, "src/auth/clerk-sdk/generated.ts");
const expectedHash = "0db6b152cc2961cef2e9729e9e0a30ec897073a163c7e9bb8587fc9a650a6e44";

function replace(source, from, to, count = 1) {
  if (source.split(from).length - 1 !== count) throw new Error(`Clerk patch no longer matches: ${from}`);
  return source.replaceAll(from, to);
}

function replaceFunction(source, name, to) {
  const parsed = ts.createSourceFile("keys.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = parsed.statements.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (found.length !== 1) throw new Error(`Clerk patch no longer matches: function ${name}`);
  return source.slice(0, found[0].getStart(parsed)) + to + source.slice(found[0].end);
}

const untrustedKey = `throw new TokenVerificationError({
      action: TokenVerificationErrorAction.ContactSupport,
      message: "No trusted Clerk signing key matches the token.",
      reason: TokenVerificationErrorReason.JWKKidMismatch
    });`;

const signingKeyLoader = `async function loadClerkJWKFromRemote(params) {
  const jwk = typeof params.signingKey === "function" ? await params.signingKey(params.kid) : void 0;
  if (!jwk) {
    ${untrustedKey}
  }
  return jwk;
}`;

const pemKeyRefusal = `function loadClerkJwkFromPem() {
  ${untrustedKey}
}`;

const result = await build({
  absWorkingDir: root,
  stdin: {
    contents: 'export { createClerkClient } from "@clerk/backend";',
    resolveDir: root,
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  conditions: ["worker"],
  target: "es2022",
  minify: true,
  legalComments: "inline",
  write: false,
  plugins: [
    {
      name: "connecta-clerk-transport",
      setup(builder) {
        builder.onResolve({ filter: /^connecta:clerk-failure$/ }, () => ({
          path: "../clerk-transport.js",
          external: true,
        }));
        builder.onLoad({ filter: /@clerk\/backend\/dist\/chunk-XPQZDI25\.mjs$/ }, async ({ path }) => {
          let source = await readFile(path, "utf8");
          if (createHash("sha256").update(source).digest("hex") !== expectedHash)
            throw new Error("Clerk upstream bundle changed");
          // Upstream: https://github.com/clerk/javascript/blob/@clerk%2Fbackend@3.12.0/packages/backend/src/tokens/keys.ts#L131-L173 the remote loader merges refetched keys into one process-wide map keyed by kid, renews its expiry on every write and refetches for any unknown kid, so each verification resolves its key through the caller's signingKey instead
          source = replaceFunction(source, "loadClerkJWKFromRemote", signingKeyLoader);
          source = replaceFunction(source, "fetchJWKSFromBAPI", "");
          // Upstream: https://github.com/clerk/javascript/blob/@clerk%2Fbackend@3.12.0/packages/backend/src/tokens/keys.ts#L52-L86 a jwtKey PEM is written into the same process-wide map with no expiry, so a jwtKey that reaches the SDK is refused instead
          source = replaceFunction(source, "loadClerkJwkFromPem", pemKeyRefusal);
          source = replace(source, "runtime.fetch(finalUrl.href,", "options.fetch(finalUrl.href,", 2);
          source = replace(
            source,
            "jwtKey: options.jwtKey\n",
            "jwtKey: options.jwtKey, fetch: options.fetch, signingKey: options.signingKey\n",
          );
          source = replace(
            source,
            "jwksCacheTtlInMs, skipJwksCache });",
            "jwksCacheTtlInMs, skipJwksCache, fetch: options.fetch, signingKey: options.signingKey });",
          );
          source = replace(
            source,
            "var defaultOptions = {\n",
            "var defaultOptions = {\n  fetch: void 0,\n  signingKey: void 0,\n",
          );
          if (source.includes("runtime.fetch(")) throw new Error("Unwrapped Clerk fetch remains");
          const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
          const edits = [];
          function visit(node) {
            if (
              ts.isCallExpression(node) &&
              ts.isPropertyAccessExpression(node.expression) &&
              node.expression.expression.getText(parsed) === "console"
            ) {
              const args = node.arguments;
              const failure = args.find(
                (arg) => ts.isIdentifier(arg) && ["error", "e", "developmentError"].includes(arg.text),
              );
              edits.push({
                start: node.getStart(parsed),
                end: node.end,
                text: `clerkSdkFailure(${failure?.getText(parsed) ?? ""})`,
              });
              return;
            }
            ts.forEachChild(node, visit);
          }
          visit(parsed);
          if (edits.length !== 7) throw new Error("Clerk diagnostics changed");
          for (const edit of edits.reverse()) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
          return { contents: 'import { clerkSdkFailure } from "connecta:clerk-failure";\n' + source, loader: "js" };
        });
      },
    },
  ],
});
const license = await readFile(resolve(sdk, "LICENSE"), "utf8");
const sharedLicense = await readFile(resolve(await realpath(sdk), "../shared/LICENSE"), "utf8");
const exportPattern = /export\{(\w+) as createClerkClient\};\n$/;
const bundled = result.outputFiles[0].text;
if (!exportPattern.test(bundled)) throw new Error("Clerk bundle export changed");
const typedBundle = bundled.replace(
  exportPattern,
  "const createClerkClient: (options: object) => any = $1;\nexport { createClerkClient };\n",
);
const generated = `// @ts-nocheck\n// Generated by scripts/build-clerk-sdk.mjs from @clerk/backend 3.12.0. Do not edit.\n// Runtime-neutral SDK copy with instance fetch, caller-resolved signing keys and checked diagnostic hooks.\n/*!\nClerk Backend SDK 3.12.0:\n${license}\nClerk Shared:\n${sharedLicense}*/\n${typedBundle}`;
if (process.argv.includes("--check")) {
  if ((await readFile(generatedPath, "utf8")) !== generated)
    throw new Error("Clerk adapter is stale; run node scripts/build-clerk-sdk.mjs");
} else {
  await writeFile(generatedPath, generated);
}
