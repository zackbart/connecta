const EXEMPT_FILES = [
  /\.generated\.[^/]+$/,
  /^src\/auth\/clerk-sdk\/generated\.ts$/,
  /^src\/page-styles\.ts$/,
  /^src\/operator-ui\/generated\.ts$/,
  /^src\/version\.ts$/,
  /^packages\/connecta-eve\/src\/version\.ts$/,
  /^bin\/version\.mjs$/,
  /^templates\//,
  /^examples\//,
];
const PUBLISHED_SOURCE = /^(src|packages\/[^/]+\/src)\//;
const RULE = "connecta/no-comments";
const RULE_LIST = String.raw`[\w@/-]+(\s*,\s*[\w@/-]+)*`;

const lineForms = [
  ["reference", /^\/\/\/\s*<reference\s/],
  ["ts-expect-error", /^\/\/\s*@ts-expect-error\s+\S/],
  ["oxlint-directive", new RegExp(String.raw`^\/\/\s*oxlint-disable(-next-line|-line)?\s+${RULE_LIST}\s+--\s+\S`)],
  ["oxlint-directive", new RegExp(String.raw`^\/\/\s*oxlint-enable\s+${RULE_LIST}\s*$`)],
  ["upstream", /^\/\/ Upstream: https:\/\/\S+ +\S/],
];
const blockForms = [
  ["pure", /^\/\*\s*@__PURE__\s*\*\/$/],
  ["vite-ignore", /^\/\*\s*@vite-ignore\s*\*\/$/],
  ["ts-expect-error", /^\/\*\s*@ts-expect-error\s+\S[\s\S]*\*\/$/],
  [
    "oxlint-directive",
    new RegExp(String.raw`^\/\*\s*oxlint-disable(-next-line|-line)?\s+${RULE_LIST}\s+--\s+\S[\s\S]*\*\/$`),
  ],
  ["oxlint-directive", new RegExp(String.raw`^\/\*\s*oxlint-enable\s+${RULE_LIST}\s*\*\/$`)],
];

export const message =
  "Delete this comment and put its meaning in a name, a type or a test; the only comments allowed are a shebang, `/// <reference>`, `@ts-expect-error <why>`, `oxlint-disable* <rule> -- <reason>` (never for this rule), `/* @__PURE__ */`, `/* @vite-ignore */`, `// Node-only: <reason>` on line 1 of a *.node.test.ts, `// Upstream: <https URL> <what it forces>` for behavior a vendor, platform, protocol or upstream bug forces, and JSDoc on an exported declaration or a member of an exported type under src/ or packages/*/src/ (it ships in the published .d.ts).";

export const suppressionMessage = `Never disable ${RULE}, by name or with a bare disable directive: delete the comment instead.`;

export function suppressesRule(text) {
  const directive =
    /^(?:\/\/|\/\*)\s*(?:oxlint|eslint)-disable(?:-next-line|-line)?\b([\s\S]*?)(?:\s--[\s\S]*)?(?:\*\/)?$/.exec(text);
  if (!directive) return false;
  const rules = directive[1].split(/[\s,]+/).filter(Boolean);
  return rules.length === 0 || rules.includes(RULE);
}

export function exemptFile(file) {
  return EXEMPT_FILES.some((pattern) => pattern.test(file));
}

export function allowedForm(file, text, line, jsdocAnchored) {
  if (line === 1 && text.startsWith("#!")) return "shebang";
  if (text.includes(RULE) && /oxlint-(disable|enable)/.test(text)) return null;
  if (text.startsWith("//")) {
    if (line === 1 && file.endsWith(".node.test.ts") && /^\/\/ Node-only: \S/.test(text)) return "node-only";
    return lineForms.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
  }
  if (text.startsWith("/**") && text !== "/**/") {
    return jsdocAnchored && PUBLISHED_SOURCE.test(file) ? "jsdoc" : null;
  }
  return blockForms.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

export function codeAfter(source, offset, commentRanges) {
  const startsAt = new Map(commentRanges.map(([start, end]) => [start, end]));
  let index = offset;
  for (;;) {
    while (index < source.length && /\s/.test(source[index])) index += 1;
    const end = startsAt.get(index);
    if (end === undefined) return index;
    index = end;
  }
}
