import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { allowedForm, codeAfter, exemptFile, message, suppressesRule, suppressionMessage } from "./comment-policy.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const DECLARATION_NAMES = {
  FunctionDeclaration: (node) => [node.id?.name],
  TSDeclareFunction: (node) => [node.id?.name],
  ClassDeclaration: (node) => [node.id?.name],
  TSInterfaceDeclaration: (node) => [node.id.name],
  TSTypeAliasDeclaration: (node) => [node.id.name],
  TSEnumDeclaration: (node) => [node.id.name],
  VariableDeclaration: (node) => node.declarations.map((declarator) => declarator.id.name),
};
const MEMBER_LISTS = {
  TSInterfaceBody: (node) => node.body,
  TSTypeLiteral: (node) => node.members,
  ClassBody: (node) => node.body,
  TSEnumBody: (node) => node.members,
  TSEnumDeclaration: (node) => node.members ?? [],
};
const SKIPPED_KEYS = new Set(["init", "value", "decorators"]);

function exportedAnchors(program, visitorKeys) {
  const anchors = new Set();
  const localExports = new Set(
    program.body
      .filter((node) => node.type === "ExportNamedDeclaration" && !node.declaration && !node.source)
      .flatMap((node) => node.specifiers.map((specifier) => specifier.local.name)),
  );
  const visitTypes = (node) => {
    if (!node || typeof node.type !== "string") return;
    for (const member of MEMBER_LISTS[node.type]?.(node) ?? []) anchors.add(member.range[0]);
    for (const key of visitorKeys[node.type] ?? []) {
      if (SKIPPED_KEYS.has(key)) continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === "object" && child.type !== "BlockStatement") visitTypes(child);
      }
    }
  };
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
      anchors.add(statement.range[0]);
      visitTypes(statement.declaration);
    } else if (statement.type === "ExportDefaultDeclaration") {
      anchors.add(statement.range[0]);
      visitTypes(statement.declaration);
    } else if (DECLARATION_NAMES[statement.type]?.(statement).some((name) => localExports.has(name))) {
      anchors.add(statement.range[0]);
      visitTypes(statement);
    }
  }
  return anchors;
}

export default {
  meta: { name: "connecta" },
  rules: {
    "no-comments": {
      create(context) {
        const file = relative(root, context.filename).split(sep).join("/");
        if (exemptFile(file)) return {};
        const { sourceCode } = context;
        const comments = sourceCode.getAllComments();
        const ranges = comments.map((comment) => comment.range);
        let anchors;
        for (const comment of comments) {
          const text = sourceCode.text.slice(comment.range[0], comment.range[1]);
          if (suppressesRule(text)) throw new Error(`${file}:${comment.loc.start.line}: ${suppressionMessage}`);
          const jsdoc = text.startsWith("/**");
          if (jsdoc) anchors ??= exportedAnchors(sourceCode.ast, sourceCode.visitorKeys);
          const anchored = jsdoc && anchors.has(codeAfter(sourceCode.text, comment.range[1], ranges));
          if (allowedForm(file, text, comment.loc.start.line, anchored)) continue;
          context.report({ loc: comment.loc, message });
        }
        return {};
      },
    },
  },
};
