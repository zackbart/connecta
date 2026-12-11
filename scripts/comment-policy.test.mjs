import { test } from "node:test";
import assert from "node:assert/strict";
import { join, relative } from "node:path";
import ts from "typescript";
import { allowedForm, codeAfter, jsdocAnchors } from "./comment-policy.mjs";

const MODULES = {
  "src/fixture-schema.ts": `
export function shapeOf<S>(shape: S): { readonly shape: S } {
  return { shape };
}
export function countOf(value: object): number {
  return Object.keys(value).length;
}
`,
  "src/fixture.ts": `
import { countOf, shapeOf } from "./fixture-schema.js";

/** drop: unreferenced local interface */
interface Unreferenced {
  /** drop: member of unreferenced local interface */
  value: string;
}

/** ship: local interface an export references */
interface Referenced {
  /** ship: member of referenced local interface */
  value: string;
}

/** ship: exported interface */
export interface Exported {
  /** ship: member of exported interface */
  nested: Referenced;
}

export type Choice =
  /** ship: union member */
  | "first"
  /** ship: second union member */
  | "second";

export type Combined = { first: string }
  /** ship: intersection member */
  & { second: string };

export type Pair = [
  /** ship: tuple member */
  first: string,
  second: number,
];

type UnreferencedChoice =
  /** drop: union member of unreferenced alias */
  | "first"
  | "second";

export class Widget {
  /** ship: private member */
  private count = 0;
  /** drop: ECMAScript private member */
  #step = 1;
  constructor(
    /** ship: constructor parameter */
    readonly label: string,
  ) {}
  /** ship: private method */
  private advance(
    /** drop: parameter of private method */
    by: number,
  ): void {
    this.count += by * this.#step;
  }
  /** ship: public method */
  rename(
    /** ship: parameter of public method */
    label: string,
  ): string {
    this.advance(1);
    return label;
  }
}

/** ship: overload signature */
export function pick(value: string): string;
export function pick(value: number): number;
/** drop: overload implementation */
export function pick(value: string | number): string | number {
  return value;
}

export const arrow = (
  /** ship: parameter of exported arrow constant */
  input: string,
) => input;

export const annotated: (input: string) => string = (
  /** drop: parameter of annotated arrow constant */
  input,
) => input;

const unreferencedOptions = {
  /** drop: property of unreferenced object */
  limit: 1,
};

const options = {
  /** ship: property of an object an export reaches through typeof */
  limit: 1,
  /** ship: object-valued property */
  nested: {
    /** ship: property of a nested object */
    depth: 2,
  },
  handler: (
    /** drop: parameter of a function inside an object */
    value: number,
  ) => value,
};
export type Options = typeof options;

function defaults() {
  return {
    /** ship: property a local function returns */
    retries: 3,
  };
}
const merged = {
  ...defaults(),
  /** ship: property beside a spread */
  timeout: 5,
};
export type Merged = typeof merged;

const passed = {
  /** ship: property passed through a generic parameter */
  name: "assistant",
};
const counted = {
  /** drop: property passed to a non-generic parameter */
  name: "assistant",
};
export const schema = {
  passed: shapeOf(passed),
  counted: countOf(counted),
};

export default {
  /** ship: property of a default-exported object */
  mode: "read",
};

export function build(): Widget {
  /** drop: JSDoc inside a function body */
  const widget = new Widget("assistant");
  return widget;
}
`,
};
const FIXTURE = "src/fixture.ts";
const VIRTUAL_ROOT = "/connecta-fixture";

const markers = (text) =>
  [...text.matchAll(/\/\*\*[\s\S]*?\*\//g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    text: match[0],
    label: /\/\*\* (\w+: [^*]+?) \*\//.exec(match[0])?.[1],
  }));

function declarationOutput() {
  const options = {
    declaration: true,
    emitDeclarationOnly: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const fallback = host.getSourceFile;
  const own = (name) => MODULES[relative(VIRTUAL_ROOT, name)];
  host.getCurrentDirectory = () => VIRTUAL_ROOT;
  host.getSourceFile = (name, version) =>
    own(name) === undefined ? fallback(name, version) : ts.createSourceFile(name, own(name), version, true);
  host.fileExists = (name) => own(name) !== undefined || ts.sys.fileExists(name);
  host.readFile = (name) => own(name) ?? ts.sys.readFile(name);
  host.directoryExists = (name) => name.startsWith(VIRTUAL_ROOT) || ts.sys.directoryExists(name);
  const written = {};
  host.writeFile = (name, data) => {
    written[relative(VIRTUAL_ROOT, name)] = data;
  };
  const program = ts.createProgram(
    Object.keys(MODULES).map((name) => join(VIRTUAL_ROOT, name)),
    options,
    host,
  );
  program.emit(undefined, undefined, undefined, true);
  return written["src/fixture.d.ts"];
}

function keptByPolicy(file, text) {
  const comments = markers(text);
  const ranges = comments.map(({ start, end }) => [start, end]);
  const anchors = jsdocAnchors(file, text, { read: (name) => MODULES[name] });
  return comments
    .filter(({ start, end, text: comment }) => {
      const line = text.slice(0, start).split("\n").length;
      return allowedForm(file, comment, line, anchors.has(codeAfter(text, end, ranges))) === "jsdoc";
    })
    .map(({ label }) => label);
}

const labels = markers(MODULES[FIXTURE]).map(({ label }) => label);

test("every fixture JSDoc is labelled with whether the compiler ships it", () => {
  const emitted = new Set(markers(declarationOutput()).map(({ label }) => label));
  for (const label of labels) assert.equal(emitted.has(label), label.startsWith("ship:"), label);
});

test("the policy keeps exactly the JSDoc the declaration emit ships", () => {
  assert.deepEqual(
    keptByPolicy(FIXTURE, MODULES[FIXTURE]),
    labels.filter((label) => label.startsWith("ship:")),
  );
});

test("JSDoc outside published source is never kept", () => {
  assert.deepEqual(keptByPolicy("test/fixture.ts", MODULES[FIXTURE]), []);
});
