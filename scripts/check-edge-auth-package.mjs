import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = join(root, "packages", "edge-auth");
const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
const core = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.equal(core.dependencies["@zackbart/edge-auth"], manifest.version, "Core must pin edge-auth's exact version");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const work = await mkdtemp(join(tmpdir(), "connecta-edge-auth-package-"));
const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 180_000 });

try {
  run(npm, ["run", "build:edge-auth"], root);
  const packed = JSON.parse(run(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", work], pkg))[0];
  assert.equal(packed.filename, `zackbart-edge-auth-${manifest.version}.tgz`);
  for (const file of packed.files) {
    assert.match(
      file.path,
      /^(dist\/[a-z0-9]+\.(js|d\.ts)|package\.json|README\.md|LICENSE)$/,
      `Unexpected file: ${file.path}`,
    );
  }
  for (const required of ["dist/index.js", "dist/index.d.ts", "README.md", "LICENSE"]) {
    assert.ok(
      packed.files.some((file) => file.path === required),
      `Packed edge-auth is missing ${required}`,
    );
  }

  await writeFile(
    join(work, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@zackbart/edge-auth": `file:./${packed.filename}` },
    }),
  );
  run(npm, ["install", "--ignore-scripts"], work);
  const lock = JSON.parse(await readFile(join(work, "package-lock.json"), "utf8"));
  assert.deepEqual(
    Object.keys(lock.packages).filter((path) => path !== ""),
    ["node_modules/@zackbart/edge-auth"],
    "edge-auth must install with no dependencies",
  );

  await copyFile(join(pkg, "test", "packed", "consumer.ts"), join(work, "consumer.ts"));
  const strict = { strict: true, noEmit: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true };
  const programs = {
    "tsconfig.node.json": { module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022", "DOM"], types: [] },
    "tsconfig.workers.json": {
      module: "ES2022",
      moduleResolution: "Bundler",
      lib: ["ES2022"],
      typeRoots: [join(root, "node_modules", "@cloudflare")],
      types: ["workers-types"],
    },
  };
  for (const [name, options] of Object.entries(programs)) {
    await writeFile(
      join(work, name),
      JSON.stringify({ compilerOptions: { target: "ES2022", ...strict, ...options }, files: ["consumer.ts"] }),
    );
    run(process.execPath, [tsc, "-p", name], work);
  }

  await writeFile(
    join(work, "smoke.mjs"),
    `
import assert from "node:assert/strict";
import * as edge from "@zackbart/edge-auth";
const expected = ["accessCertsUrl", "accessTokenFromRequest", "clearJwksCache", "createAccessVerifier", "decodeJwt",
  "fetchJwks", "importJwks", "normalizeEmail", "verifyClerkOAuthToken", "verifyClerkSessionToken", "verifyRs256Jwt"];
for (const name of expected) assert.equal(typeof edge[name], "function", name);
const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const input = b64(JSON.stringify({ alg: "RS256", kid: "k" })) + "." + b64(JSON.stringify({
  iss: "https://team.cloudflareaccess.com", aud: ["aud"], type: "app", sub: "s", email: "alice@example.com", exp: now + 60 }));
const token = input + "." + b64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(input))));
const fetch = async (url) => {
  assert.equal(url, "https://team.cloudflareaccess.com/cdn-cgi/access/certs");
  return Response.json({ keys: [{ kty: "RSA", n: jwk.n, e: jwk.e, kid: "k", alg: "RS256", use: "sig" }] });
};
const verifier = edge.createAccessVerifier({ teamDomain: "team.cloudflareaccess.com", audience: "aud", fetch });
const result = await verifier.verify(token);
assert.ok(result.ok && result.identity.kind === "user" && result.identity.email === "alice@example.com");
const generic = await edge.verifyRs256Jwt(token, { jwksUrl: "https://team.cloudflareaccess.com/cdn-cgi/access/certs", fetch });
assert.ok(generic.ok && generic.claims.sub === "s");
const refused = await edge.createAccessVerifier({ teamDomain: "team.cloudflareaccess.com", audience: "aud,,x".split(","), fetch }).verify(token);
assert.equal(refused.ok ? "ok" : refused.reason, "not_configured");
console.log("edge-auth runtime smoke passed");
`,
  );
  process.stdout.write(run(process.execPath, ["smoke.mjs"], work));

  await writeFile(
    join(work, "worker.mjs"),
    `export { createAccessVerifier, verifyRs256Jwt } from "@zackbart/edge-auth";\n`,
  );
  const { build } = await import(join(root, "node_modules", "esbuild", "lib", "main.js"));
  const bundled = await build({
    entryPoints: [join(work, "worker.mjs")],
    absWorkingDir: work,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    metafile: true,
  });
  const imports = Object.values(bundled.metafile.inputs).flatMap((input) => input.imports.map(({ path }) => path));
  assert.deepEqual(
    imports.filter((path) => !path.startsWith(work) && !path.includes("@zackbart/edge-auth")),
    [],
    "A Workers bundle of edge-auth must import nothing outside the package",
  );
  console.log(`edge-auth package smoke passed (${packed.entryCount} files, ${packed.size} bytes)`);
} finally {
  await rm(work, { recursive: true, force: true });
}
