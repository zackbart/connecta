import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generatedPath = resolve(root, "src/operator-ui/generated.ts");
const pageStylesPath = resolve(root, "src/page-styles.ts");
const checkOnly = process.argv.includes("--check");
const cachePath = resolve(root, "node_modules/.cache/connecta-operator-ui.json");
const fixedInputs = [
  "scripts/build-operator-ui.mjs",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "LICENSE",
  "src/operator-ui/tokens.css",
  "src/operator-ui/page.css",
];
const readInput = (path) => readFile(resolve(root, path)).catch(() => "\0missing");
async function stateKey(inputs, consumed = new Map()) {
  const hash = createHash("sha256");
  for (const path of [...fixedInputs, ...inputs, relative(root, generatedPath), relative(root, pageStylesPath)]) {
    hash.update(`${path}\0`);
    hash.update(consumed.get(path) ?? (await readInput(path)));
    hash.update("\0");
  }
  return hash.digest("hex");
}
const cached = await readFile(cachePath, "utf8").then(JSON.parse, () => undefined);
if (Array.isArray(cached?.inputs) && cached.key === (await stateKey(cached.inputs))) process.exit(0);
const { build, transform } = await import("esbuild");
const consumed = new Map(await Promise.all(fixedInputs.map(async (path) => [path, await readInput(path)])));
const fontPaths = {
  "@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2": fileURLToPath(
    import.meta.resolve("@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2"),
  ),
  "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2": fileURLToPath(
    import.meta.resolve("@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2"),
  ),
};
const result = await build({
  absWorkingDir: root,
  bundle: true,
  charset: "utf8",
  entryNames: "[name]-[hash]",
  assetNames: "[name]-[hash]",
  entryPoints: {
    script: "src/operator-ui/app/main.ts",
    scheme: "src/operator-ui/app/scheme-init.ts",
    styles: "src/operator-ui/browser.css",
  },
  plugins: [
    {
      name: "consumed-inputs",
      setup(context) {
        context.onLoad({ filter: /.*/, namespace: "file" }, async ({ path }) => {
          if (path.includes(`${sep}node_modules${sep}`)) return undefined;
          const contents = await readFile(path);
          consumed.set(relative(root, path), contents);
          return { contents, loader: "default" };
        });
      },
    },
    {
      name: "operator-fonts",
      setup(context) {
        context.onResolve({ filter: /^@fontsource-variable\/.+\.woff2$/ }, ({ path }) => ({
          path: fontPaths[path],
        }));
      },
    },
  ],
  format: "iife",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "eof",
  metafile: true,
  logLevel: "silent",
  minify: true,
  loader: { ".woff2": "file" },
  publicPath: "/ui/assets",
  outdir: "operator-ui-build",
  platform: "browser",
  conditions: ["production"],
  target: "es2022",
  treeShaking: true,
  write: false,
});
const assets = Object.fromEntries(
  result.outputFiles.map((file) => {
    const name = basename(file.path);
    const binary = name.endsWith(".woff2");
    const type = binary
      ? "font/woff2"
      : name.endsWith(".css")
        ? "text/css; charset=utf-8"
        : "text/javascript; charset=utf-8";
    return [
      `/ui/assets/${name}`,
      { type, body: binary ? Buffer.from(file.contents).toString("base64") : file.text, binary },
    ];
  }),
);
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(input);
  if (match) packages.set(match[2], resolve(root, match[1]));
}
packages.set(
  "@fontsource-variable/hanken-grotesk",
  resolve(root, "node_modules", "@fontsource-variable/hanken-grotesk"),
);
packages.set(
  "@fontsource-variable/jetbrains-mono",
  resolve(root, "node_modules", "@fontsource-variable/jetbrains-mono"),
);
const notices = [];
for (const [name, directory] of [...packages].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  const license = (await readdir(directory)).find((file) => /^licen[cs]e(?:\.|$)/i.test(file));
  if (license) {
    notices.push({ heading: name, text: await readFile(resolve(directory, license), "utf8") });
  } else {
    const metadata = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"));
    if (metadata.license !== "MIT") throw new Error(`Missing license text for ${name}`);
    const mit = consumed.get("LICENSE").toString("utf8").split("Permission is hereby granted")[1];
    notices.push({
      heading: `${name} ${metadata.version}\nAuthor: ${typeof metadata.author === "string" ? metadata.author : (metadata.author?.name ?? "see upstream")}\nLicense: MIT\nRepository: ${typeof metadata.repository === "string" ? metadata.repository : (metadata.repository?.url ?? "see package metadata")}`,
      text: `Permission is hereby granted${mit}`,
    });
  }
}
const byText = new Map();
for (const { heading, text } of notices) byText.set(text, [...(byText.get(text) ?? []), heading]);
const noticeBody = [...byText]
  .map(([text, headings]) => `${headings.join("\n")}\n\n${text}`)
  .join("\n\n----------------------------------------\n\n");
const noticeHash = createHash("sha256").update(noticeBody).digest("hex").slice(0, 16);
const noticePath = `/ui/assets/notices-${noticeHash}.txt`;
assets[noticePath] = { type: "text/plain; charset=utf-8", body: noticeBody, binary: false };
const scriptPath = Object.keys(assets).find((path) => /\/script-.*\.js$/.test(path));
const schemePath = Object.keys(assets).find((path) => /\/scheme-.*\.js$/.test(path));
const stylePath = Object.keys(assets).find((path) => /\/styles-.*\.css$/.test(path));
if (!scriptPath || !schemePath || !stylePath) throw new Error("Operator build is missing script, scheme or styles");
const generated = `// Generated by scripts/build-operator-ui.mjs. Untracked; build before importing ./ui.
export const OPERATOR_UI_SCRIPT_PATH: string = ${JSON.stringify(scriptPath)};
export const OPERATOR_UI_SCHEME_PATH: string = ${JSON.stringify(schemePath)};
export const OPERATOR_UI_NOTICES_PATH: string = ${JSON.stringify(noticePath)};
export const OPERATOR_UI_STYLE_PATH: string = ${JSON.stringify(stylePath)};
export const OPERATOR_UI_ASSETS: Readonly<Record<string, { type: string; body: string; binary: boolean }>> = ${JSON.stringify(assets)};
`;
async function minifiedCss(path) {
  const { code } = await transform(consumed.get(path).toString("utf8"), {
    charset: "utf8",
    legalComments: "none",
    loader: "css",
    minify: true,
  });
  if (/<\/style/i.test(code)) throw new Error(`${path} contains a closing style tag`);
  return code.trim();
}
const pageFonts = [
  ["Hanken Grotesk", "100 900", /\/hanken-grotesk-latin-wght-normal-[^/]+\.woff2$/],
  ["JetBrains Mono", "100 800", /\/jetbrains-mono-latin-wght-normal-[^/]+\.woff2$/],
].map(([family, weight, pattern]) => {
  const path = Object.keys(assets).find((asset) => pattern.test(asset));
  if (!path) throw new Error(`Operator build is missing the ${family} font`);
  return { family, weight, path };
});
const pageStyles = `// Generated by scripts/build-operator-ui.mjs. Do not edit.
// Source: src/operator-ui/tokens.css, src/operator-ui/page.css, and the hashed font assets.

/** Custom properties and both palettes; styles no element. */
export const TOKENS_CSS: string = ${JSON.stringify(await minifiedCss("src/operator-ui/tokens.css"))};
/** Base typography, the shell, masthead, buttons, badges, and messages. */
export const PAGE_CSS: string = ${JSON.stringify(await minifiedCss("src/operator-ui/page.css"))};
/** The operator fonts' hashed paths, which only a deployment with the UI serves. */
export const PAGE_FONTS: readonly { family: string; weight: string; path: string }[] = ${JSON.stringify(pageFonts)};
`;
for (const [path, contents] of [
  [generatedPath, generated],
  [pageStylesPath, pageStyles],
]) {
  let current;
  try {
    current = await readFile(path, "utf8");
  } catch {}
  if (checkOnly && (current !== undefined || path !== generatedPath)) {
    if (current !== contents) {
      console.error(`${relative(root, path)} is stale; run pnpm run build:operator-ui`);
      process.exitCode = 1;
    }
  } else if (current !== contents) await writeFile(path, contents);
}
if (!process.exitCode) {
  const inputs = Object.keys(result.metafile.inputs)
    .filter((input) => !input.includes("node_modules/"))
    .sort();
  await mkdir(dirname(cachePath), { recursive: true });
  consumed.set(relative(root, generatedPath), Buffer.from(generated));
  consumed.set(relative(root, pageStylesPath), Buffer.from(pageStyles));
  await writeFile(`${cachePath}.${process.pid}`, JSON.stringify({ inputs, key: await stateKey(inputs, consumed) }));
  await rename(`${cachePath}.${process.pid}`, cachePath);
}
