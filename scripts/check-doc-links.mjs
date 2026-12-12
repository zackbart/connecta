import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { activeLines, markdownLinks, unescapeTarget } from "./markdown-links.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ignoredDirectories = new Set([".claude", ".git", ".wrangler", "coverage", "dist", "node_modules"]);
const historicalLinkAllowlist = new Set(["CHANGELOG.md"]);

function usage(message) {
  if (message) console.error(message);
  console.error("usage: node scripts/check-doc-links.mjs [--root <path>] [--skip-structure] [--packed --files <path>]");
  process.exit(2);
}

function parseArguments(argv) {
  let root = repositoryRoot;
  let checkStructure = true;
  let packed = false;
  let files;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root") {
      const value = argv[index + 1];
      if (!value) usage("--root requires a path");
      root = resolve(value);
      index += 1;
    } else if (argument === "--skip-structure") {
      checkStructure = false;
    } else if (argument === "--packed") {
      packed = true;
    } else if (argument === "--files") {
      const value = argv[index + 1];
      if (!value) usage("--files requires a path");
      files = resolve(value);
      index += 1;
    } else {
      usage(`unknown argument: ${argument}`);
    }
  }
  if (packed && !files) usage("--packed requires --files");
  if (!packed && files) usage("--files requires --packed");
  return { root, checkStructure, packed, files };
}

function displayPath(root, path) {
  const shown = relative(root, path) || ".";
  return shown.split(sep).join("/");
}

async function walkFiles(root, directory = root, only = undefined) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(directory, entry.name);
    if (only && entry.name !== only) continue;
    if (entry.isDirectory()) {
      if (entry.name === ".claude" && directory === root) {
        paths.push(...(await walkFiles(root, path, "skills")));
      } else if (!ignoredDirectories.has(entry.name)) {
        paths.push(...(await walkFiles(root, path)));
      }
    } else if (entry.isFile()) {
      paths.push(path);
    }
  }
  return paths;
}

function headingSlug(text) {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*~]/g, "")
    .toLocaleLowerCase("en-US")
    .trim()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/\s/g, "-");
}

function headingsFor(source) {
  const emittedSlugs = new Set();
  return activeLines(source).flatMap(({ number, text }) => {
    const match = text.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!match) return [];
    const baseSlug = headingSlug(match[2]);
    let slug = baseSlug;
    let suffix = 1;
    while (emittedSlugs.has(slug)) {
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }
    emittedSlugs.add(slug);
    return [
      {
        level: match[1].length,
        text: match[2],
        line: number,
        baseSlug,
        slug,
      },
    ];
  });
}

function decodeTargetPart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function repositoryPathFor(url) {
  if (url.hostname === "github.com") {
    return url.pathname.match(/^\/zackbart\/connecta\/(?:blob|tree|raw)\/main\/(.+)$/)?.[1];
  }
  if (url.hostname === "raw.githubusercontent.com") {
    return url.pathname.match(/^\/zackbart\/connecta\/main\/(.+)$/)?.[1];
  }
  return undefined;
}

function linkBase(root, sourcePath) {
  return dirname(sourcePath) === resolve(root, ".changes") ? root : dirname(sourcePath);
}

function resolveLocalTarget(root, sourcePath, rawTarget) {
  const target = unescapeTarget(rawTarget);
  if (target.startsWith("mailto:") || target.startsWith("data:") || target.startsWith("//")) {
    return { external: true };
  }

  if (/^https?:/i.test(target)) {
    let url;
    try {
      url = new URL(target);
    } catch {
      return { malformed: true };
    }
    const repositoryPath = repositoryPathFor(url);
    if (repositoryPath === undefined) return { external: true };
    const decodedPath = decodeTargetPart(repositoryPath);
    const decodedFragment = decodeTargetPart(url.hash.slice(1));
    if (decodedPath === undefined || decodedFragment === undefined) {
      return { malformed: true };
    }
    return {
      path: resolve(root, decodedPath),
      fragment: decodedFragment || undefined,
    };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) {
    return { external: true };
  }

  const hash = target.indexOf("#");
  const rawPath = hash < 0 ? target : target.slice(0, hash);
  const rawFragment = hash < 0 ? "" : target.slice(hash + 1);
  const query = rawPath.indexOf("?");
  const pathPart = query < 0 ? rawPath : rawPath.slice(0, query);
  const decodedPath = decodeTargetPart(pathPart);
  const decodedFragment = decodeTargetPart(rawFragment);
  if (decodedPath === undefined || decodedFragment === undefined) {
    return { malformed: true };
  }
  return {
    path: decodedPath ? resolve(linkBase(root, sourcePath), decodedPath) : sourcePath,
    fragment: decodedFragment || undefined,
  };
}

async function localTargetError(root, sourcePath, target, markdownCache) {
  const resolved = resolveLocalTarget(root, sourcePath, target);
  if (resolved.external) return undefined;
  if (resolved.malformed) return `malformed local target "${target}"`;

  let targetStats;
  try {
    targetStats = await stat(resolved.path);
  } catch {
    return `missing local target "${target}"`;
  }
  if (resolved.fragment) {
    if (!targetStats.isFile() || extname(resolved.path).toLowerCase() !== ".md") {
      return `fragment "#${resolved.fragment}" targets a non-Markdown path "${target}"`;
    }
    let document = markdownCache.get(resolved.path);
    if (!document) {
      document = await readFile(resolved.path, "utf8");
      markdownCache.set(resolved.path, document);
    }
    const anchors = new Set(headingsFor(document).map((heading) => heading.slug));
    if (!anchors.has(resolved.fragment)) {
      return `missing fragment "#${resolved.fragment}" in "${displayPath(root, resolved.path)}" (target "${target}")`;
    }
  }
  return undefined;
}

function addError(errors, root, path, line, message) {
  errors.push({
    path: displayPath(root, path),
    line,
    message,
  });
}

async function checkLinks(root, markdownPaths, markdownCache, errors) {
  for (const path of markdownPaths) {
    if (historicalLinkAllowlist.has(displayPath(root, path))) continue;
    let source = markdownCache.get(path);
    if (!source) {
      source = await readFile(path, "utf8");
      markdownCache.set(path, source);
    }
    for (const { line, target } of markdownLinks(source)) {
      const message = await localTargetError(root, path, target, markdownCache);
      if (message) addError(errors, root, path, line, message);
    }
  }
}

async function checkPackedLinks(root, packedPaths, errors) {
  const packed = new Set(packedPaths);
  for (const packedPath of [...packed].sort()) {
    if (!packedPath.endsWith(".md") || historicalLinkAllowlist.has(packedPath)) continue;
    const path = resolve(root, packedPath);
    const source = await readFile(path, "utf8");
    for (const { line, target } of markdownLinks(source)) {
      const unescaped = unescapeTarget(target);
      if (/^[a-z][a-z0-9+.-]*:/i.test(unescaped) || unescaped.startsWith("/")) {
        continue;
      }
      const [withoutFragment] = unescaped.split("#");
      const [relativePath] = withoutFragment.split("?");
      if (!relativePath) continue;
      const resolved = resolveLocalTarget(root, path, relativePath);
      const resolvedPath = displayPath(root, resolved.path);
      const directoryTarget = relativePath.endsWith("/");
      const carried = directoryTarget
        ? [...packed].some((candidate) => candidate.startsWith(`${resolvedPath}/`))
        : packed.has(resolvedPath);
      if (carried) continue;
      addError(
        errors,
        root,
        path,
        line,
        `relative link "${target}" resolves to ${resolvedPath}${
          directoryTarget ? "/" : ""
        }, which the tarball does not carry; ship the target or cite it as ` +
          `https://github.com/zackbart/connecta/blob/main/${resolvedPath}`,
      );
    }
  }
}

async function checkStructure(root, markdownCache, errors) {
  for (const required of ["README.md", "PRINCIPLES.md"]) {
    const path = resolve(root, required);
    try {
      const source = await readFile(path, "utf8");
      markdownCache.set(path, source);
    } catch {
      addError(errors, root, path, 1, `missing ${required}`);
    }
  }

  const guidesDirectory = resolve(root, "documentation");
  let guideEntries;
  try {
    guideEntries = await readdir(guidesDirectory, { withFileTypes: true });
  } catch {
    addError(errors, root, guidesDirectory, 1, 'missing "documentation/" directory');
    return;
  }

  const guides = [];
  for (const entry of guideEntries) {
    const path = resolve(guidesDirectory, entry.name);
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".md") {
      addError(errors, root, path, 1, 'non-Markdown entry in "documentation/"; guides are Markdown files only');
      continue;
    }
    guides.push(path);
  }
  if (guides.length === 0) {
    addError(errors, root, guidesDirectory, 1, '"documentation/" contains no guides');
  }

  for (const path of guides) {
    let source = markdownCache.get(path);
    if (!source) {
      source = await readFile(path, "utf8");
      markdownCache.set(path, source);
    }
    const headings = headingsFor(source);
    const lines = activeLines(source);
    lines.forEach(({ number, text }, index) => {
      const next = lines[index + 1];
      const heading =
        /^ {0,3}#{1,6}\s/.test(text) ||
        (next?.number === number + 1 && text.trim() !== "" && /^ {0,3}(=+|-+)\s*$/.test(next.text));
      if (heading && /contributor/i.test(text)) {
        addError(
          errors,
          root,
          path,
          number,
          `contributor heading "${text.trim()}" in a shipped guide; move contributor material to ARCHITECTURE.md or beside its tests`,
        );
      }
    });
    const duplicate = headings.find((heading) =>
      headings.some((candidate) => candidate.line < heading.line && candidate.baseSlug === heading.baseSlug),
    );
    if (duplicate) {
      addError(errors, root, path, duplicate.line, `duplicate guide heading anchor "#${duplicate.baseSlug}"`);
    }
  }
}

async function checkBudget(root, markdownPaths, errors) {
  const budgetPath = resolve(root, "scripts/doc-budget.json");
  let budget;
  try {
    budget = JSON.parse(await readFile(budgetPath, "utf8"));
  } catch {
    addError(errors, root, budgetPath, 1, "missing or unreadable doc budget");
    return;
  }
  const { defaultCeiling, exempt, ceilings } = budget;
  const shown = new Set(markdownPaths.map((path) => displayPath(root, path)));
  for (const entry of [...exempt, ...Object.keys(ceilings)]) {
    if (!shown.has(entry)) {
      addError(errors, root, budgetPath, 1, `entry "${entry}" names no Markdown file; delete it`);
    }
  }
  for (const path of markdownPaths) {
    const file = displayPath(root, path);
    if (exempt.includes(file)) continue;
    const ceiling = ceilings[file] ?? defaultCeiling;
    const { size } = await stat(path);
    if (size <= ceiling) continue;
    const which = file in ceilings ? "its" : "the default";
    addError(
      errors,
      root,
      path,
      1,
      `${size} B is over ${which} ${ceiling} B ceiling in scripts/doc-budget.json by ${size - ceiling} B. ` +
        "Cut or move text: state a rule once and link to it; put declarations in types, JSDoc or check messages. " +
        "Raise a ceiling only in a PR whose description says what operator or contributor need the new text serves.",
    );
  }
}

const { root, checkStructure: shouldCheckStructure, packed, files } = parseArguments(process.argv.slice(2));
const errors = [];
let successMessage;

if (packed) {
  const packedPaths = (await readFile(files, "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  await checkPackedLinks(root, packedPaths, errors);
  successMessage = `packed link check passed (${packedPaths.length} packed paths)`;
} else {
  const paths = await walkFiles(root);
  const markdownPaths = paths.filter((path) => extname(path).toLowerCase() === ".md");
  const markdownCache = new Map();
  await checkLinks(root, markdownPaths, markdownCache, errors);
  await checkBudget(root, markdownPaths, errors);
  if (shouldCheckStructure) {
    await checkStructure(root, markdownCache, errors);
  }
  successMessage = `documentation check passed (${markdownPaths.length} Markdown files${
    shouldCheckStructure ? ", structure verified" : ""
  }, within budget)`;
}

errors.sort(
  (left, right) =>
    left.path.localeCompare(right.path) || left.line - right.line || left.message.localeCompare(right.message),
);

if (errors.length > 0) {
  for (const error of errors) {
    console.error(`${error.path}:${error.line}: ${error.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(successMessage);
}
