import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { allowedForm, codeAfter, exemptFile } from "./comment-policy.mjs";

const HELP = `Usage: node scripts/strip-comments.mjs [--dry-run | --list-kept] <path or glob>...

Deletes every comment scripts/comment-policy.mjs does not allow from the tracked
.ts, .mts, .cts, .js, .mjs and .cjs files the arguments match, then formats the
touched files with oxfmt. Arguments are git pathspecs: a file, a directory, or a
glob such as 'src/auth/**' (quote it). Exempt files (generated, templates/,
examples/) are skipped.

A file is written only when its TypeScript syntax tree (every node and token;
comments, whitespace and trailing commas aside) is identical before and after
the edit, and again after oxfmt. Otherwise it is left unchanged and named on
stderr, and the run exits 1.

  --dry-run    print each comment it would delete as file:line: text; write nothing
  --list-kept  print each comment the policy keeps as file:line: form: text
  -h, --help   print this help

For a pending file or area: read --dry-run first. A comment recording behavior a vendor,
platform, protocol or upstream bug forces becomes a name, a test title, or
\`// Upstream: <https URL> <what it forces>\`; a comment some code or test reads
must keep working (fix that reader first). Run without flags, remove each
cleaned file from PENDING in scripts/comment-policy.mjs, and run
pnpm run check:static.`;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs)$/;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "dry-run": { type: "boolean", default: false },
    "list-kept": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help || positionals.length === 0) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}

const parse = (file, text) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    /\.[mc]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
function syntax(file, text) {
  const source = parse(file, text);
  const parts = [];
  const visit = (node) => {
    const children = node.getChildren(source).filter((child) => !ts.isJSDoc(child));
    if (node.kind === ts.SyntaxKind.SyntaxList && children.at(-1)?.kind === ts.SyntaxKind.CommaToken) children.pop();
    parts.push(children.length === 0 ? `${node.kind}:${node.getText(source)}` : `(${node.kind}`);
    if (children.length === 0) return;
    children.forEach(visit);
    parts.push(")");
  };
  visit(source);
  return parts.join("\n");
}

function trackedFiles(specs) {
  const pathspecs = specs.map((spec) => (/[*?[]/.test(spec) ? `:(glob)${spec}` : spec));
  return execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => SOURCE.test(file) && !exemptFile(file));
}

function commentRanges(source) {
  const ranges = new Map();
  const visit = (node) => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(source.text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(source.text, node.end) ?? []),
    ]) {
      ranges.set(range.pos, range);
    }
    for (const child of node.getChildren(source)) if (!ts.isJSDoc(child)) visit(child);
  };
  visit(source);
  return [...ranges.values()].sort((a, b) => a.pos - b.pos);
}

const METHOD_LIKE = new Set([
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);

function exportedAnchors(source) {
  const anchors = new Set();
  const localExports = new Set(
    source.statements
      .filter((node) => ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause)
      .flatMap((node) =>
        ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements.map((element) => (element.propertyName ?? element.name).text)
          : [],
      ),
  );
  const declaredNames = (node) =>
    ts.isVariableStatement(node)
      ? node.declarationList.declarations.map((declaration) => declaration.name.getText(source))
      : [node.name?.getText(source)];
  const exported = (node) =>
    ts.isExportAssignment(node) ||
    (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) ||
    ((ts.isVariableStatement(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node)) &&
      declaredNames(node).some((name) => localExports.has(name)));
  const visitTypes = (node) => {
    if (
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeLiteralNode(node) ||
      ts.isClassLike(node) ||
      ts.isEnumDeclaration(node)
    ) {
      for (const member of node.members) anchors.add(member.getStart(source));
    }
    if (ts.isFunctionLike(node)) for (const parameter of node.parameters) anchors.add(parameter.getStart(source));
    ts.forEachChild(node, (child) => {
      if (ts.isBlock(child) || child === node.initializer || (ts.isClassLike(node) && METHOD_LIKE.has(child.kind)))
        return;
      visitTypes(child);
    });
  };
  for (const statement of source.statements) {
    if (!exported(statement)) continue;
    anchors.add(statement.getStart(source));
    visitTypes(statement);
  }
  return anchors;
}

function classify(file, text) {
  const source = parse(file, text);
  const ranges = commentRanges(source);
  const offsets = ranges.map((range) => [range.pos, range.end]);
  const anchors = exportedAnchors(source);
  const shebang = ts.getShebang(text);
  const head = shebang ? [{ pos: 0, end: shebang.length, line: 1, comment: shebang, form: "shebang" }] : [];
  return head.concat(
    ranges.map((range) => {
      const comment = text.slice(range.pos, range.end);
      const line = source.getLineAndCharacterOfPosition(range.pos).line + 1;
      const anchored = comment.startsWith("/**") && anchors.has(codeAfter(text, range.end, offsets));
      return { ...range, line, comment, form: allowedForm(file, comment, line, anchored) };
    }),
  );
}

function strip(text, drop) {
  let out = text;
  for (const { pos, end } of [...drop].sort((a, b) => b.pos - a.pos)) {
    let start = pos;
    let stop = end;
    const lineStart = out.lastIndexOf("\n", pos - 1) + 1;
    const lineEnd = out.indexOf("\n", end);
    const ownLine = out.slice(lineStart, pos).trim() === "";
    const restBlank = out.slice(end, lineEnd === -1 ? out.length : lineEnd).trim() === "";
    if (ownLine && restBlank) {
      start = lineStart;
      stop = lineEnd === -1 ? out.length : lineEnd + 1;
    } else if (restBlank) {
      while (start > 0 && /[ \t]/.test(out[start - 1])) start -= 1;
    }
    const keepBreak = !(ownLine && restBlank) && out.slice(pos, end).includes("\n");
    out = out.slice(0, start) + (keepBreak ? "\n" : "") + out.slice(stop);
  }
  return out;
}

const oneLine = (comment) => comment.replace(/\s*\n\s*/g, " ");
const touched = new Map();
const refused = [];
let deleted = 0;
let kept = 0;

for (const file of trackedFiles(positionals)) {
  const text = readFileSync(join(root, file), "utf8");
  const comments = classify(file, text);
  const drop = comments.filter((comment) => !comment.form);
  kept += comments.length - drop.length;
  if (values["list-kept"]) {
    for (const c of comments) if (c.form) console.log(`${file}:${c.line}: ${c.form}: ${oneLine(c.comment)}`);
    continue;
  }
  if (drop.length === 0) continue;
  if (values["dry-run"]) {
    for (const c of drop) console.log(`${file}:${c.line}: ${oneLine(c.comment)}`);
    deleted += drop.length;
    continue;
  }
  const stripped = strip(text, drop);
  if (syntax(file, text) !== syntax(file, stripped)) {
    refused.push(file);
    continue;
  }
  writeFileSync(join(root, file), stripped);
  touched.set(file, { text, count: drop.length });
}

if (touched.size > 0) {
  try {
    execFileSync(join(root, "node_modules/.bin/oxfmt"), ["--write", ...touched.keys()], { cwd: root, stdio: "pipe" });
  } catch (error) {
    for (const [file, { text }] of touched) writeFileSync(join(root, file), text);
    console.error(`${error.stderr ?? error.message}\nstrip-comments: oxfmt failed, so every file was restored`);
    process.exit(1);
  }
  for (const [file, { text, count }] of touched) {
    if (syntax(file, text) === syntax(file, readFileSync(join(root, file), "utf8"))) {
      deleted += count;
      continue;
    }
    writeFileSync(join(root, file), text);
    touched.delete(file);
    refused.push(file);
  }
}

for (const file of refused) console.error(`refused: ${file}: the edit would change its syntax tree`);
console.error(
  values["list-kept"]
    ? `strip-comments: ${kept} kept`
    : `strip-comments: ${deleted} ${values["dry-run"] ? "to delete" : `deleted in ${touched.size} files`}, ${kept} kept`,
);
process.exitCode = refused.length > 0 ? 1 : 0;
