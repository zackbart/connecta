#!/usr/bin/env node

import { readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  declarationEntries,
  declarationRoots,
  diskReader,
  listDeclarations,
  reachableDeclarations,
} from "./check-declarations.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const entries = declarationEntries(manifest);
const { reachable } = reachableDeclarations(entries, diskReader(root));
const reportJsDoc = process.argv.includes("--report-jsdoc");
const ts = reportJsDoc ? (await import("typescript")).default : undefined;

function jsDocDeclarations(file) {
  const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    for (const child of node.getChildren(source)) {
      if (!ts.isJSDoc(child)) {
        visit(child);
        continue;
      }
      const name = ts.isVariableStatement(node)
        ? node.declarationList.declarations[0].name.getText(source)
        : (ts.getNameOfDeclaration(node)?.getText(source) ?? ts.SyntaxKind[node.kind]);
      found.push(`${file}:${source.getLineAndCharacterOfPosition(child.getStart(source)).line + 1} ${name}`);
    }
  };
  visit(source);
  return found;
}

let kept = 0;
let pruned = 0;
const prunedJsDoc = [];
for (const dir of declarationRoots(entries)) {
  for (const file of listDeclarations(root, dir)) {
    const internal = file.startsWith(`${dir}/runtime/`);
    if (reachable.has(file) && !internal) {
      kept += 1;
      continue;
    }
    if (reportJsDoc) prunedJsDoc.push(...jsDocDeclarations(file));
    rmSync(join(root, file));
    pruned += 1;
  }
}
console.log(`prune-declarations: kept ${kept}, removed ${pruned} unreachable declaration(s)`);
if (reportJsDoc && prunedJsDoc.length > 0) {
  console.log(prunedJsDoc.join("\n"));
  console.log(
    `prune-declarations: ${prunedJsDoc.length} JSDoc block(s) on unpublished declarations. JSDoc is only for published API: delete each block, or publish the declaration from an exports entry.`,
  );
}
