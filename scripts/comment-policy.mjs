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

export const PENDING = [
  "playwright.config.ts",
  "src/access-tokens.ts",
  "src/activity.ts",
  "src/agent-config.ts",
  "src/agent-identity.ts",
  "src/agent-observation.ts",
  "src/agent-routes.ts",
  "src/argument-redaction.ts",
  "src/auth-elicitation.ts",
  "src/auth/downstream-oauth.ts",
  "src/auth/downstream-oauth/consent.ts",
  "src/auth/downstream-oauth/grant-store.ts",
  "src/auth/downstream-oauth/refresh-coordinator.ts",
  "src/auth/downstream-oauth/refresh-records.ts",
  "src/auth/downstream-revocation.ts",
  "src/auth/native-call.ts",
  "src/auth/oauth-start-reset.ts",
  "src/auth/static-oauth.ts",
  "src/authorization-handoff.ts",
  "src/branding.ts",
  "src/call-admission-context.ts",
  "src/call-admission.ts",
  "src/call-classification.ts",
  "src/call-recovery.ts",
  "src/catalog-cache.ts",
  "src/catalog-freshness.ts",
  "src/catalog-policy.ts",
  "src/catalog-revision.ts",
  "src/catalog-service.ts",
  "src/catalog.ts",
  "src/config-defaults.ts",
  "src/config-schema.ts",
  "src/config-value-sources.ts",
  "src/config.ts",
  "src/connector-access.ts",
  "src/connector-caller.ts",
  "src/connector-health.ts",
  "src/connector-scope.ts",
  "src/connector-status.ts",
  "src/connectors/remote-mcp.ts",
  "src/connectors/remote-mcp/bounded-body.ts",
  "src/connectors/remote-mcp/call.ts",
  "src/connectors/remote-mcp/catalog.ts",
  "src/connectors/remote-mcp/config.ts",
  "src/connectors/remote-mcp/connection.ts",
  "src/connectors/remote-mcp/errors.ts",
  "src/connectors/remote-mcp/oauth.ts",
  "src/connectors/remote-mcp/resources.ts",
  "src/connectors/remote-mcp/runtime.ts",
  "src/connectors/remote-mcp/transport.ts",
  "src/credential-contract.ts",
  "src/credential-reads.ts",
  "src/credential-rules.ts",
  "src/credential-url.ts",
  "src/credential-verification.ts",
  "src/credentials.ts",
  "src/d1.ts",
  "src/derived-context.ts",
  "src/describe-config.ts",
  "src/described.ts",
  "src/discovery-health.ts",
  "src/downstream-input-context.ts",
  "src/downstream-input.ts",
  "src/errors.ts",
  "src/execute.ts",
  "src/executor-admission.ts",
  "src/executor-contract.ts",
  "src/executor-result.ts",
  "src/executors/quickjs-child.ts",
  "src/executors/quickjs-runtime.ts",
  "src/executors/quickjs.ts",
  "src/favicon.ts",
  "src/github-skills.ts",
  "src/google-account.ts",
  "src/google.ts",
  "src/guarded-transport.ts",
  "src/guest-functions.ts",
  "src/guest-runtime.ts",
  "src/guest-types.ts",
  "src/host-tool-meta.ts",
  "src/html-security.ts",
  "src/http-policy.ts",
  "src/http/errors.ts",
  "src/http/hatch-paging.ts",
  "src/http/hatch-response.ts",
  "src/http/hatch.ts",
  "src/http/paging.ts",
  "src/http/provider.ts",
  "src/http/safety.ts",
  "src/http/vendor-index.ts",
  "src/http/write-request.ts",
  "src/inbound-credential.ts",
  "src/index.ts",
  "src/invocation-auth.ts",
  "src/invocation.ts",
  "src/json-schema.ts",
  "src/mcp-client-context.ts",
  "src/membership.ts",
  "src/meta-output.ts",
  "src/meta-tools.ts",
  "src/native-recovery.ts",
  "src/native-tools.ts",
  "src/node.ts",
  "src/oauth-account.ts",
  "src/oauth-callback-outcome.ts",
  "src/oauth-grant-owner.ts",
  "src/oauth-handoff.ts",
  "src/oauth-partition.ts",
  "src/oauth-sealing.ts",
  "src/operation-activity.ts",
  "src/operation-vocabulary.ts",
  "src/operator-record.ts",
  "src/operator-ui/app/components/credential-form.ts",
  "src/operator-ui/app/pages/connector-auth.ts",
  "src/operator-ui/app/services/operator.ts",
  "src/operator-ui/config-summary.ts",
  "src/operator-ui/contract.ts",
  "src/operator-ui/member-page.ts",
  "src/operator-ui/model.ts",
  "src/operator-ui/overview.ts",
  "src/operator-ui/setup-commands.ts",
  "src/operator-ui/view.ts",
  "src/provider.ts",
  "src/providers/forms/tools.ts",
  "src/registry.ts",
  "src/result-seal.ts",
  "src/routes/access-tokens.ts",
  "src/routes/activity-disclosure.ts",
  "src/routes/activity.ts",
  "src/routes/actor-labels.ts",
  "src/routes/agent-path.ts",
  "src/routes/connect.ts",
  "src/routes/credentials.ts",
  "src/routes/dispatch.ts",
  "src/routes/mcp.ts",
  "src/routes/oauth-client-metadata.ts",
  "src/routes/oauth-management.ts",
  "src/routes/oauth.ts",
  "src/routes/operator.ts",
  "src/routes/shared.ts",
  "src/routes/skills.ts",
  "src/routes/ui-config.ts",
  "src/routes/ui-data.ts",
  "src/routes/ui.ts",
  "src/runtime/call.ts",
  "src/runtime/request-reads.ts",
  "src/secret-resolution.ts",
  "src/sent-secrets.ts",
  "src/worker.ts",
  "test/browser/operator-console.spec.ts",
  "test/fixtures/request-bound-async-resource.ts",
  "test/operator-store.test.ts",
  "test/package-surface.node.test.ts",
  "test/provider-conventions.test.ts",
  "test/purity.node.test.ts",
  "test/secret-sources.test.ts",
  "test/write-provenance.test.ts",
  "vitest.config.node.ts",
  "vitest.config.ts",
];
