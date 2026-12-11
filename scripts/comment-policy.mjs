import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, visitorKeys as defaultVisitorKeys } from "oxc-parser";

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
  "Delete this comment and put its meaning in a name, a type or a test; the only comments allowed are a shebang, `/// <reference>`, `@ts-expect-error <why>`, `oxlint-disable* <rule> -- <reason>` (never for this rule), `/* @__PURE__ */`, `/* @vite-ignore */`, `// Node-only: <reason>` on line 1 of a *.node.test.ts, `// Upstream: <https URL> <what it forces>` for behavior a vendor, platform, protocol or upstream bug forces, and JSDoc under src/ or packages/*/src/ that the .d.ts emit keeps: on an exported declaration or a local one an export's type names, their members, union and tuple members, and parameters (except a private method's), and on properties of an object literal whose inferred type an export publishes.";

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

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const readRepoFile = (file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : undefined);
const parseProgram = (file, text) => parseSync(file, text, { range: true, preserveParens: false }).program;

const FUNCTION_LIKE = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSMethodSignature",
  "TSFunctionType",
  "TSConstructorType",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
]);
const FUNCTION_DECLARATIONS = new Set(["FunctionDeclaration", "TSDeclareFunction"]);
const CLASS_LIKE = new Set(["ClassDeclaration", "ClassExpression"]);
const TYPE_MEANING = new Set([
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "ClassDeclaration",
  "TSEnumDeclaration",
]);
const VALUE_MEANING = new Set([
  "VariableDeclarator",
  ...FUNCTION_DECLARATIONS,
  "ClassDeclaration",
  "TSEnumDeclaration",
]);
const ANY_MEANING = new Set([...TYPE_MEANING, ...VALUE_MEANING]);
const SKIPPED_KEYS = new Set(["init", "decorators", "right"]);
const DECLARATION_DEFAULTS = new Set([
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
  "TSInterfaceDeclaration",
]);

const nameOf = (node) => (typeof node === "string" ? node : (node?.name ?? node?.value));
const leftmost = (node) =>
  node?.type === "Identifier"
    ? node
    : node?.type === "TSQualifiedName"
      ? leftmost(node.left)
      : node?.type === "MemberExpression"
        ? leftmost(node.object)
        : undefined;
const annotation = (node) => node?.typeAnnotation?.typeAnnotation;
const typeParameterNames = (node) => {
  if (node.type === "TSMappedType") return [nameOf(node.key) ?? nameOf(node.typeParameter?.name)].filter(Boolean);
  if (node.type === "TSInferType") return [nameOf(node.typeParameter.name)];
  if (node.typeParameters?.type !== "TSTypeParameterDeclaration") return [];
  return node.typeParameters.params.map((parameter) => nameOf(parameter.name));
};

function bindingNames(pattern) {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((property) =>
        bindingNames(property.type === "RestElement" ? property.argument : property.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap(bindingNames);
    case "AssignmentPattern":
      return bindingNames(pattern.left);
    case "RestElement":
      return bindingNames(pattern.argument);
    case "TSParameterProperty":
      return bindingNames(pattern.parameter);
    default:
      return [];
  }
}

const NAMED_DECLARATIONS = new Set([
  ...FUNCTION_LIKE,
  ...CLASS_LIKE,
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
  "TSModuleDeclaration",
]);

function declaredNames(node) {
  if (node.type === "VariableDeclarator") return bindingNames(node.id);
  if (node.type === "CatchClause") return bindingNames(node.param);
  const name = NAMED_DECLARATIONS.has(node.type) ? nameOf(node.id) : undefined;
  return typeof name === "string" ? [name] : [];
}

function namespaceMemberNames(statement) {
  const declaration = statement.declaration ?? statement;
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((declarator) => bindingNames(declarator.id));
  const name = nameOf(declaration.id);
  return typeof name === "string" ? [name] : [];
}

function holdsDirectly(type, name) {
  switch (type?.type) {
    case "TSTypeReference":
      return !type.typeArguments && type.typeName.type === "Identifier" && type.typeName.name === name;
    case "TSParenthesizedType":
      return holdsDirectly(type.typeAnnotation, name);
    case "TSArrayType":
      return holdsDirectly(type.elementType, name);
    case "TSNamedTupleMember":
      return holdsDirectly(type.elementType, name);
    case "TSUnionType":
    case "TSIntersectionType":
      return type.types.some((member) => holdsDirectly(member, name));
    case "TSTupleType":
      return type.elementTypes.some((member) => holdsDirectly(member, name));
    case "TSTypeLiteral":
      return type.members.some(
        (member) => member.type === "TSPropertySignature" && holdsDirectly(annotation(member), name),
      );
    default:
      return false;
  }
}

function passthroughParameters(fn) {
  const generics = new Set(typeParameterNames(fn));
  const returns = fn.returnType?.typeAnnotation;
  if (generics.size === 0 || !returns) return [];
  return fn.params.flatMap((parameter, index) => {
    const type = parameter.type === "Identifier" ? annotation(parameter) : undefined;
    const name = type?.type === "TSTypeReference" && !type.typeArguments ? nameOf(type.typeName) : undefined;
    return name && generics.has(name) && holdsDirectly(returns, name) ? [index] : [];
  });
}

function resolveCandidates(from, specifier) {
  const base = join(dirname(from), specifier).split("\\").join("/");
  const typed = base.replace(/\.([mc]?)js$/, ".$1ts");
  return typed === base ? [`${base}.ts`, `${base}/index.ts`] : [typed];
}

function moduleShape(program) {
  const locals = new Map();
  const add = (name, node, start) => {
    if (name) locals.set(name, [...(locals.get(name) ?? []), { node, start }]);
  };
  const declare = (node, start) => {
    if (node?.type === "VariableDeclaration")
      for (const declarator of node.declarations) add(nameOf(declarator.id), declarator, start);
    else if (node && ANY_MEANING.has(node.type)) add(nameOf(node.id), node, start);
  };
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration")
      declare(statement.declaration, statement.range[0]);
    else declare(statement, statement.range[0]);
  }
  return locals;
}

export function jsdocAnchors(file, text, { program, visitorKeys = defaultVisitorKeys, read = readRepoFile } = {}) {
  if (!PUBLISHED_SOURCE.test(file)) return new Set();
  const ast = program ?? parseProgram(file, text);
  const locals = moduleShape(ast);
  const anchors = new Set();
  const reached = new Set();
  const valued = new Set();
  const NO_SHADOW = new Set();
  const anchor = (node) => anchors.add(node.range[0]);
  const children = (node, visit) => {
    for (const key of visitorKeys[node.type] ?? []) {
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value])
        if (child && typeof child.type === "string") visit(child, key);
    }
  };

  const imported = new Map();
  for (const statement of ast.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    if (!String(statement.source.value).startsWith(".")) continue;
    for (const specifier of statement.specifiers)
      if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type")
        imported.set(specifier.local.name, { specifier: statement.source.value, name: nameOf(specifier.imported) });
  }
  const modules = new Map();
  const importedFunctions = (name) => {
    const binding = imported.get(name);
    if (!binding) return [];
    for (const candidate of resolveCandidates(file, binding.specifier)) {
      if (!modules.has(candidate)) {
        const body = read(candidate);
        modules.set(candidate, body === undefined ? undefined : moduleShape(parseProgram(candidate, body)));
      }
      const shape = modules.get(candidate);
      if (shape) return (shape.get(binding.name) ?? []).map(({ node }) => node);
    }
    return [];
  };

  const signatures = (declarations) => {
    const functions = declarations.filter((node) => FUNCTION_DECLARATIONS.has(node.type));
    const overloads = functions.filter((node) => !node.body);
    return overloads.length > 0 ? overloads : functions;
  };
  const topLevelImplementation = (node) =>
    node.type === "FunctionDeclaration" &&
    (locals.get(nameOf(node.id)) ?? []).some(({ node: sibling }) => sibling.type === "TSDeclareFunction");
  const memberKey = (member) => text.slice(member.key.range[0], member.key.range[1]);
  const memberImplementation = (member, members) =>
    member.type === "MethodDefinition" &&
    member.value.body &&
    members.some(
      (sibling) =>
        sibling.type === "MethodDefinition" &&
        !sibling.value.body &&
        sibling.kind === member.kind &&
        memberKey(sibling) === memberKey(member),
    );

  const scopeOf = (fn, parent) => {
    const counts = new Map();
    const collect = (node) => {
      for (const name of declaredNames(node)) counts.set(name, (counts.get(name) ?? 0) + 1);
      children(node, collect);
    };
    for (const name of [...typeParameterNames(fn), ...fn.params.flatMap(bindingNames)])
      counts.set(name, (counts.get(name) ?? 0) + 1);
    if (fn.body) children(fn.body, collect);
    const bindings = new Map();
    for (const statement of fn.body?.type === "BlockStatement" ? fn.body.body : []) {
      const direct =
        statement.type === "VariableDeclaration"
          ? statement.declarations.filter((declarator) => declarator.id.type === "Identifier")
          : FUNCTION_DECLARATIONS.has(statement.type)
            ? [statement]
            : [];
      for (const node of direct)
        if (counts.get(nameOf(node.id)) === 1) bindings.set(nameOf(node.id), [{ node, start: statement.range[0] }]);
    }
    return { counts, bindings, parent, shadow: new Set([...(parent?.shadow ?? []), ...counts.keys()]) };
  };
  const lookup = (name, scope) => {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return { entries: current.bindings.get(name), scope: current };
      if (current.counts.has(name)) return { entries: [], scope: current };
    }
    return { entries: locals.get(name) ?? [], scope: undefined };
  };
  const inferNames = (type) => {
    const names = [];
    const visit = (node) => {
      if (node.type === "TSInferType") names.push(nameOf(node.typeParameter.name));
      children(node, visit);
    };
    visit(type);
    return names;
  };
  const shadowOf = (scope) => scope?.shadow ?? NO_SHADOW;
  const ownNames = (node) => [
    ...typeParameterNames(node),
    ...(FUNCTION_LIKE.has(node.type) ? node.params.flatMap(bindingNames) : []),
  ];

  const reach = (name, meaning, shadow) => {
    const identifier = leftmost(name);
    if (!identifier || shadow.has(identifier.name)) return;
    for (const local of locals.get(identifier.name) ?? []) if (meaning.has(local.node.type)) declaration(local);
  };

  const operatorBefore = (member) => {
    let index = member.range[0] - 1;
    while (index >= 0 && /\s/.test(text[index])) index -= 1;
    if (text[index] === "|" || text[index] === "&") anchors.add(index);
  };

  const types = (node, outer) => {
    const names = ownNames(node);
    const shadow = names.length > 0 ? new Set([...outer, ...names]) : outer;
    switch (node.type) {
      case "TSTypeReference":
        reach(node.typeName, TYPE_MEANING, shadow);
        break;
      case "TSTypeQuery":
        reach(node.exprName, VALUE_MEANING, shadow);
        break;
      case "TSClassImplements":
      case "TSInterfaceHeritage":
        reach(node.expression, ANY_MEANING, shadow);
        break;
      case "TSInterfaceBody":
        node.body.forEach(anchor);
        break;
      case "TSTypeLiteral":
      case "TSEnumBody":
        node.members.forEach(anchor);
        break;
      case "TSEnumDeclaration":
        node.members?.forEach(anchor);
        break;
      case "TSUnionType":
      case "TSIntersectionType":
        for (const member of node.types) {
          anchor(member);
          operatorBefore(member);
        }
        break;
      case "TSTupleType":
        node.elementTypes.forEach(anchor);
        break;
    }
    if (CLASS_LIKE.has(node.type) && node.superClass) reach(node.superClass, VALUE_MEANING, shadow);
    if (FUNCTION_LIKE.has(node.type)) node.params.forEach(anchor);
    if (node.type === "TSConditionalType") {
      types(node.checkType, shadow);
      types(node.extendsType, shadow);
      types(node.trueType, new Set([...shadow, ...inferNames(node.extendsType)]));
      types(node.falseType, shadow);
      return;
    }
    if (node.type === "TSModuleBlock") {
      const inner = new Set([...shadow, ...node.body.flatMap(namespaceMemberNames)]);
      for (const statement of node.body)
        if (statement.type === "ExportNamedDeclaration" && statement.declaration) types(statement.declaration, inner);
      return;
    }
    if (node.type === "ClassBody") {
      for (const member of node.body) {
        if (member.type === "StaticBlock" || member.key?.type === "PrivateIdentifier") continue;
        if (memberImplementation(member, node.body)) continue;
        anchor(member);
        if (member.accessibility !== "private") types(member, shadow);
      }
      return;
    }
    children(node, (child, key) => {
      if (SKIPPED_KEYS.has(key) || child.type === "BlockStatement") return;
      if (key === "value" && node.type !== "MethodDefinition" && node.type !== "TSAbstractMethodDefinition") return;
      if (key === "body" && FUNCTION_LIKE.has(node.type)) return;
      types(child, shadow);
    });
  };

  const signatureTypes = (fn, outer) => {
    const names = ownNames(fn);
    const shadow = names.length > 0 ? new Set([...outer, ...names]) : outer;
    for (const part of [fn.typeParameters, ...fn.params, fn.returnType]) if (part) types(part, shadow);
  };

  const returned = (fn, parent) => {
    const scope = scopeOf(fn, parent);
    const visit = (node) => {
      if (node.type === "ReturnStatement" && node.argument) inferred(node.argument, false, scope);
      if (!FUNCTION_LIKE.has(node.type) && !CLASS_LIKE.has(node.type)) children(node, visit);
    };
    children(fn.body, visit);
  };

  const value = (declarator, top, scope) => {
    const key = `${declarator.range[0]}:${top}`;
    if (valued.has(key)) return;
    valued.add(key);
    const type = annotation(declarator.id);
    if (type) types(type, shadowOf(scope));
    else if (declarator.init) inferred(declarator.init, top, scope);
  };

  const unwrap = (node) => {
    let expression = node;
    for (;;) {
      const constAssertion =
        (expression.type === "TSAsExpression" || expression.type === "TSTypeAssertion") &&
        expression.typeAnnotation.type === "TSTypeReference" &&
        nameOf(expression.typeAnnotation.typeName) === "const";
      if (
        constAssertion ||
        expression.type === "ParenthesizedExpression" ||
        expression.type === "TSSatisfiesExpression" ||
        expression.type === "TSNonNullExpression"
      )
        expression = expression.expression;
      else return expression;
    }
  };

  const inferred = (node, top, scope) => {
    const expression = unwrap(node);
    switch (expression.type) {
      case "TSAsExpression":
      case "TSTypeAssertion":
        types(expression.typeAnnotation, shadowOf(scope));
        return;
      case "ObjectExpression":
        for (const property of expression.properties) {
          if (property.type === "SpreadElement") {
            inferred(property.argument, false, scope);
            continue;
          }
          anchor(property);
          if (property.method || property.kind !== "init") signatureTypes(property.value, shadowOf(scope));
          else inferred(property.value, false, scope);
        }
        return;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        if (top) expression.params.forEach(anchor);
        signatureTypes(expression, shadowOf(scope));
        return;
      case "CallExpression": {
        if (expression.callee.type !== "Identifier") return;
        const found = lookup(expression.callee.name, scope);
        const callees = found.entries
          .map(({ node: callee }) => callee)
          .filter((callee) => FUNCTION_DECLARATIONS.has(callee.type));
        for (const callee of signatures(callees)) {
          if (callee.returnType) types(callee.returnType, new Set([...shadowOf(found.scope), ...ownNames(callee)]));
          else if (callee.body) returned(callee, found.scope);
        }
        const generic = callees.length > 0 || found.scope ? callees : importedFunctions(expression.callee.name);
        for (const callee of signatures(generic))
          for (const index of passthroughParameters(callee))
            if (expression.arguments[index]) inferred(expression.arguments[index], false, scope);
        return;
      }
      case "Identifier": {
        const found = lookup(expression.name, scope);
        for (const { node: local } of found.entries)
          if (local.type === "VariableDeclarator") value(local, top, found.scope);
      }
    }
  };

  const declaration = (local) => {
    const { node, start } = local;
    if (reached.has(node)) return;
    reached.add(node);
    if (topLevelImplementation(node)) return;
    anchors.add(start);
    types(node, NO_SHADOW);
    if (node.type === "VariableDeclarator") value(node, true);
    if (node.type === "FunctionDeclaration" && !node.returnType && node.body) returned(node, undefined);
  };

  const localExports = new Set(
    ast.body
      .filter((node) => node.type === "ExportNamedDeclaration" && !node.declaration && !node.source)
      .flatMap((node) => node.specifiers.map((specifier) => nameOf(specifier.local))),
  );
  const expressionExport = (statement, expression) => {
    anchors.add(statement.range[0]);
    if (expression.type === "Identifier") reach(expression, ANY_MEANING, NO_SHADOW);
    else inferred(expression, true);
  };
  for (const statement of ast.body) {
    if (statement.type === "TSExportAssignment") {
      expressionExport(statement, statement.expression);
    } else if (statement.type === "ExportDefaultDeclaration" && !DECLARATION_DEFAULTS.has(statement.declaration.type)) {
      expressionExport(statement, statement.declaration);
    } else if (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") {
      const { declaration: exported } = statement;
      if (!exported) continue;
      const declarators = exported.type === "VariableDeclaration" ? exported.declarations : [exported];
      for (const node of declarators) declaration({ node, start: statement.range[0] });
    } else {
      const declarators = statement.type === "VariableDeclaration" ? statement.declarations : [statement];
      for (const node of declarators)
        if (ANY_MEANING.has(node.type) && localExports.has(nameOf(node.id)))
          declaration({ node, start: statement.range[0] });
    }
  }
  return anchors;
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
  "src/config-value-sources.ts",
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
  "src/credential-reads.ts",
  "src/credential-rules.ts",
  "src/credential-url.ts",
  "src/credential-verification.ts",
  "src/credentials.ts",
  "src/execute.ts",
  "src/executor-admission.ts",
  "src/executor-result.ts",
  "src/executors/quickjs-child.ts",
  "src/executors/quickjs-runtime.ts",
  "src/executors/quickjs.ts",
  "src/github-skills.ts",
  "src/guarded-transport.ts",
  "src/guest-functions.ts",
  "src/http/errors.ts",
  "src/http/hatch-paging.ts",
  "src/http/hatch-response.ts",
  "src/http/hatch.ts",
  "src/http/paging.ts",
  "src/http/provider.ts",
  "src/http/safety.ts",
  "src/http/write-request.ts",
  "src/inbound-credential.ts",
  "src/index.ts",
  "src/invocation.ts",
  "src/mcp-client-context.ts",
  "src/meta-output.ts",
  "src/meta-tools.ts",
  "src/native-tools.ts",
  "src/node.ts",
  "src/oauth-handoff.ts",
  "src/oauth-partition.ts",
  "src/oauth-sealing.ts",
  "src/operator-ui/app/components/credential-form.ts",
  "src/operator-ui/app/pages/connector-auth.ts",
  "src/operator-ui/app/services/operator.ts",
  "src/operator-ui/config-summary.ts",
  "src/operator-ui/contract.ts",
  "src/operator-ui/member-page.ts",
  "src/operator-ui/overview.ts",
  "src/operator-ui/setup-commands.ts",
  "src/operator-ui/view.ts",
  "src/provider.ts",
  "src/providers/forms/tools.ts",
  "src/registry.ts",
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
  "test/fixtures/fake-deadbolt.mjs",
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
