import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PENDING,
  allowedForm,
  codeAfter,
  exemptFile,
  jsdocAnchors,
  message,
  suppressesRule,
  suppressionMessage,
} from "./comment-policy.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const POLICY = "scripts/comment-policy.mjs";
const SOURCE = /\.(ts|mts|cts|js|mjs|cjs)$/;
const pending = new Set(PENDING);

function reportStalePending(context) {
  const { text } = context.sourceCode;
  for (const file of PENDING) {
    if (SOURCE.test(file) && !exemptFile(file) && existsSync(join(root, file))) continue;
    const at = text.indexOf(JSON.stringify(file));
    const start = context.sourceCode.getLocFromIndex(at);
    context.report({
      loc: { start, end: { line: start.line, column: start.column + file.length + 2 } },
      message: `PENDING names ${file}, which is not a source file the rule checks: remove the entry.`,
    });
  }
}

export default {
  meta: { name: "connecta" },
  rules: {
    "no-comments": {
      create(context) {
        const file = relative(root, context.filename).split(sep).join("/");
        if (exemptFile(file)) return {};
        if (file === POLICY) reportStalePending(context);
        const { sourceCode } = context;
        const comments = sourceCode.getAllComments();
        const ranges = comments.map((comment) => comment.range);
        let anchors;
        const found = [];
        for (const comment of comments) {
          const text = sourceCode.text.slice(comment.range[0], comment.range[1]);
          if (suppressesRule(text)) throw new Error(`${file}:${comment.loc.start.line}: ${suppressionMessage}`);
          const jsdoc = text.startsWith("/**");
          if (jsdoc)
            anchors ??= jsdocAnchors(file, sourceCode.text, {
              program: sourceCode.ast,
              visitorKeys: sourceCode.visitorKeys,
            });
          const anchored = jsdoc && anchors.has(codeAfter(sourceCode.text, comment.range[1], ranges));
          if (allowedForm(file, text, comment.loc.start.line, anchored)) continue;
          found.push(comment.loc);
        }
        if (!pending.has(file)) {
          for (const loc of found) context.report({ loc, message });
        } else if (found.length === 0) {
          context.report({
            loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } },
            message: `${file} has no comment left for this rule to report: remove it from PENDING in ${POLICY}.`,
          });
        }
        return {};
      },
    },
  },
};
