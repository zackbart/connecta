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

const config = {
  /** drop: property of a module const an inner const shadows */
  outer: 1,
};
export function viaInnerConst() {
  const config = {
    /** ship: property of an inner const a function returns */
    inner: 1,
  };
  return config;
}

function fallback() {
  return {
    /** drop: property of a module function an inner function shadows */
    outer: 1,
  };
}
export function viaInnerFunction() {
  const config = {
    /** ship: property of an enclosing function's const an inner function returns */
    shared: 2,
  };
  function fallback() {
    return {
      /** ship: property an inner function returns */
      inner: 1,
      config,
    };
  }
  return fallback();
}

export function viaNestedConst(flag: boolean) {
  const settings = {
    /** drop: property of a function's const a nested block's const hides */
    outer: 1,
  };
  if (flag) {
    const settings = "nested";
    return settings;
  }
  return undefined;
}

const forwarded = {
  /** drop: property passed to an inner function that shadows a generic import */
  name: "assistant",
};
export function viaShadowedImport() {
  const shapeOf = (value: object) => Object.keys(value).length;
  return shapeOf(forwarded);
}

interface Inferred {
  /** drop: member of a local interface an infer binding shadows */
  value: string;
}
export type Unwrap<U> = U extends Array<infer Inferred> ? Inferred : never;

const measured = {
  /** drop: property of a const a parameter shadows */
  size: 1,
};
export function measure(measured: number): typeof measured {
  return measured;
}

const echoed = {
  /** drop: property of a const a returning function's parameter shadows */
  size: 1,
};
export function echo(echoed: number) {
  return echoed;
}

interface Slot {
  /** drop: member of a local interface a type parameter shadows */
  value: string;
}
export type Holder<Slot> = { held: Slot };

export class Formatter {
  /** ship: method overload signature */
  format(value: string): string;
  format(value: number): string;
  /** drop: method overload implementation */
  format(value: string | number): string {
    return String(value);
  }
}

interface Secret {
  /** ship: member of a type a private parameter property names */
  value: string;
}
export class Vault {
  constructor(private readonly secret: Secret) {}
}

export namespace Space {
  function hidden(
    /** drop: parameter of a namespace function that is not exported */
    value: string,
  ): string {
    return value;
  }
  export function shown(
    /** ship: parameter of an exported namespace function */
    value: string,
  ): string {
    return hidden(value);
  }
}

interface Generic {
  /** drop: member of a local interface a function's type parameter hides in its body */
  value: number;
}
export function castGeneric<Generic>() {
  return {} as Generic;
}
export function heldGeneric<Generic>() {
  const held = {} as Generic;
  return held;
}
export function annotatedGeneric<Generic>(input: Generic) {
  const held: Generic = input;
  return held;
}
export function enclosedGeneric<Generic>() {
  function inner() {
    return {} as Generic;
  }
  return inner();
}
export function typedEnclosedGeneric<Generic>() {
  function inner(): Generic {
    return {} as Generic;
  }
  return inner();
}
export function methodGeneric<Generic>(input: Generic) {
  return {
    get(): Generic {
      return input;
    },
    put: (next: Generic) => next,
  };
}
export function passedGeneric<Generic>() {
  return shapeOf({} as Generic);
}

export function spreadGeneric<Generic>() {
  return { ...({} as Generic) };
}

const listed = {
  /** drop: property of a const an array-destructured parameter shadows */
  size: 1,
};
export function first([listed]: string[]) {
  return listed;
}

const nestedParameter = {
  /** ship: property of a const only a nested function's parameter redeclares */
  size: 1,
};
export function viaNestedParameter() {
  function helper(nestedParameter: number) {
    return nestedParameter;
  }
  helper(1);
  return nestedParameter;
}

interface NestedGeneric {
  /** ship: member of a local interface only a nested function's type parameter redeclares */
  value: number;
}
export function viaNestedGeneric() {
  function helper<NestedGeneric>(value: NestedGeneric) {
    return value;
  }
  helper(1);
  return {} as NestedGeneric;
}

interface Hidden {
  /** drop: member of a local interface a namespace's own interface hides */
  value: number;
}
interface Exposed {
  /** drop: member of a local interface a namespace's exported interface hides */
  value: number;
}
export namespace Shadowing {
  interface Hidden {
    other: number;
  }
  export interface Exposed {
    other: number;
  }
  export type FromHidden = Hidden;
  export type FromExposed = Exposed;
}

const sized = {
  /** drop: property of a const an exported arrow's parameter shadows */
  count: 1,
};
export const size = (sized: number): typeof sized => sized;

const caught = {
  /** drop: property of a const a catch binding shadows */
  reason: "failed",
};
export function recover() {
  try {
    return 0;
  } catch (caught) {
    return caught;
  }
}

const unpacked = {
  /** drop: property of a const a destructured parameter shadows */
  size: 1,
};
export function unpack({ unpacked }: { unpacked: string }) {
  return unpacked;
}

const fromDefault = {
  /** ship: property of a const that only a parameter default's own scope redeclares */
  size: 1,
};
export function withDefault(map = (fromDefault: number) => fromDefault) {
  map(1);
  return fromDefault;
}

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
