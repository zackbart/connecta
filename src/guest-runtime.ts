import { GUEST_FUNCTIONS } from "./guest-functions.js";
import { LEADING_TRIVIA } from "./program-source.js";

/** Capture the single-use runner before evaluating the guest expression. */
export function wrapGuestProgram(code: string): string {
  return `async () => globalThis.__connecta_run()(async (connecta) => await (\n${code}\n)())`;
}

/** Separate user source from the trusted wrapper before publishing Worker modules. */
export function isolateGuestProgram(code: string): { program: string; wrapper: string } | undefined {
  const prefix = "async () => globalThis.__connecta_run()(";
  const callback = "async (connecta) => await (\n";
  const suffix = "\n)())";
  if (!code.startsWith(prefix + callback) || !code.endsWith(suffix)) return undefined;
  return {
    program: code.slice(prefix.length, -1),
    // Only this fixed wrapper enters the private runner module. Matching text
    // inside an arbitrary body/string is guest data, never a trusted wrapper.
    wrapper: `${prefix}__connecta_user_program)`,
  };
}

/**
 * Emissions are acknowledged before success, even when the guest omits await.
 * Capture intrinsics before user code can replace them.
 */
export function guestPrelude(): string {
  return `${guestInitializer()}(connecta);`;
}

/** Protect completion promises before any Worker or QuickJS guest runs. */
export function guestPromiseInitializer(): string {
  return `(() => {
  const NativePromise = Promise;
  const nativeResolve = Function.prototype.call.bind(NativePromise.resolve);
  const nativeRace = Function.prototype.call.bind(NativePromise.race);
  const isArray = Array.isArray;
  const iteratorKey = Symbol.iterator;
  const arrayValues = Function.prototype.call.bind(Array.prototype.values);
  const arrayNext = Function.prototype.call.bind(Object.getPrototypeOf([][Symbol.iterator]()).next);
  function safeRace(values) {
    // Upstream constructs its completion array after the program starts.
    // Use captured array iteration, with private own methods, so neither a
    // replaced iterator factory nor iterator.next can observe its promises.
    if (isArray(values)) {
      const iterator = arrayValues(values);
      values = { __proto__: null, [iteratorKey]: () => ({ __proto__: null,
        next: () => arrayNext(iterator) }) };
    }
    return nativeRace(HostPromise, values);
  }
  // The upstream Worker starts its Promise.race after invoking the program.
  // Its deadline must not use a resolve function replaced during that invocation.
  class HostPromise extends NativePromise {}
  Object.defineProperties(HostPromise, {
    resolve: { value: value => nativeResolve(HostPromise, value) },
    [Symbol.species]: { value: HostPromise }
  });
  Object.freeze(HostPromise.prototype);
  Object.freeze(HostPromise);
  Object.defineProperties(NativePromise, {
    race: { value: safeRace, writable: false, configurable: false },
    [Symbol.species]: { value: NativePromise, configurable: false }
  });
  // Async return values are adopted through their prototype's then method.
  // Guest callbacks must not change host completion.
  Object.freeze(NativePromise.prototype);
})()`;
}

/**
 * The frozen namespace, joined from the registry. A `wrapped` or `emission`
 * function uses the initializer's local of the same name; an alias shares one
 * function object. Only guest source enters this string.
 */
const GUEST_NAMESPACE = (() => {
  const before: string[] = [];
  const entries = ["__proto__: null"];
  for (const fn of GUEST_FUNCTIONS) {
    if (fn.budget === "once") continue;
    if (fn.budget === "emission") {
      entries.push(`${fn.name}(block) {
      const ref = block && typeof block === "object" ? weakGet(nativeRefs, block) : undefined;
      return trackEmission(${fn.name}(ref || block));
    }`);
      continue;
    }
    const value = `hosted(${"wrapped" in fn ? fn.name : `provider.${fn.name}`})`;
    if (!("alias" in fn)) {
      entries.push(`${fn.name}: ${value}`);
      continue;
    }
    before.push(`  const ${fn.name} = ${value};\n`);
    entries.push(fn.name, `// Undeclared alias: ${fn.alias.note}\n    ${fn.alias.name}: ${fn.name}`);
  }
  return `${before.join("")}  const namespace = freeze({\n    ${entries.join(",\n    ")}\n  });`;
})();

/** Capture a private initializer before a Worker evaluates its guest module. */
export function guestInitializer(): string {
  return `(() => {
  ${guestPromiseInitializer()};
  const NativePromise = Promise;
  const freeze = Object.freeze;
  const defineProperties = Object.defineProperties;
  // Protect the bridge codec and its object prototypes from guest hooks.
  freeze(JSON);
  freeze(Object.prototype);
  defineProperties(globalThis, {
    JSON: { value: JSON, writable: false, configurable: false },
    Promise: { value: NativePromise, writable: false, configurable: false }
  });
  const promiseThen = Function.prototype.call.bind(NativePromise.prototype.then);
  const promiseCatch = Function.prototype.call.bind(NativePromise.prototype.catch);
  const promiseFinally = Function.prototype.call.bind(NativePromise.prototype.finally);
  const push = Function.prototype.call.bind(Array.prototype.push);
  const join = Function.prototype.call.bind(Array.prototype.join);
  const apply = Function.prototype.call.bind(Function.prototype.apply);
  const NativeError = Error;
  const NativeWeakMap = WeakMap;
  const isArray = Array.isArray;
  const weakGet = Function.prototype.call.bind(WeakMap.prototype.get);
  const weakSet = Function.prototype.call.bind(WeakMap.prototype.set);
  return freeze((provider) => {
  const pending = [];
  const emit = provider.emit;
  const hostCall = provider.call;
  const hostResult = provider.result;
  const nativeRefs = new NativeWeakMap();
  async function inline(value) {
    if (!value || typeof value.transfer !== "string" || !value.handle) return value;
    // A completed downstream call stays successful if transfer storage fails.
    // Preserve its handle so the caller can page later, without repeating a write.
    try {
      let text = "", page;
      do {
        page = await hostResult(value.transfer);
        text += page.text;
      } while (page.hasMore);
      const whole = { data: value.handle.valueFormat === "json" ? JSON.parse(text) : text,
        format: value.handle.valueFormat };
      // Nothing can name a read's bytes now, so the host may reclaim them.
      if (value.reclaim) try { await hostResult(value.transfer); } catch {}
      // Keep a write's retained id for emit recovery without copying data back
      // to the host or exposing an extra public field on the inline result.
      else weakSet(nativeRefs, whole, { format: whole.format, data: null, resultId: value.handle.resultId });
      return whole;
    } catch { return value.handle; }
  }
  async function result(id, options) {
    if (!options || options.all !== true) {
      const page = await apply(hostResult, undefined, arguments);
      // The transfer cursor is the prelude's: a getter on all must not hand it to the program.
      if (page && page.transfer) delete page.transfer;
      return page;
    }
    let page = await hostResult(id, options);
    const parts = [page.text];
    const transfer = page.transfer;
    while (page.hasMore) {
      page = await hostResult(transfer);
      push(parts, page.text);
    }
    const text = join(parts, "");
    const stored = id ? id.valueFormat : undefined;
    if (stored === "text") return { data: text, format: "text" };
    // A handle's JSON that won't parse throws; only a bare id, which doesn't say, may be text.
    if (stored === "json") try { return { data: JSON.parse(text), format: "json" }; } catch { throw new NativeError("This result can't be parsed whole, because redaction can leave its JSON invalid. Page it with { offset } instead."); }
    try { return { data: JSON.parse(text), format: "json" }; } catch {}
    return { data: text, format: "text" };
  }
  async function call() {
    const reply = await apply(hostCall, undefined, arguments);
    const value = await received(reply);
    if (reply && reply.account) value.account = reply.account;
    return value;
  }
  async function received(reply) {
    if (!reply || !reply.native) return inline(reply);
    const native = await inline(reply.native.value);
    if (native.format === "paged" && !reply.value) return native;
    const value = reply.value ? await inline(reply.value) : {
      data: reply.native.dataKey ? native.data[reply.native.dataKey] : native.data, format: "json"
    };
    if (value.format === "paged") return value;
    if (native.format === "paged") {
      value.contentResult = native;
      return value;
    }
    if (native.format === "json" && native.data && isArray(native.data.content)) {
      const content = native.data.content;
      // Only host-issued refs cross back. Binary data never needs a second
      // guest-to-host transfer, and guest edits cannot mint native pointers.
      for (let i = 0; i < content.length; i++) {
        weakSet(nativeRefs, content[i], { ref: reply.native.ref, index: i });
      }
      value.content = content;
      weakSet(nativeRefs, value, { ref: reply.native.ref });
    }
    return value;
  }
  function trackEmission(task) {
    const entry = { handled: false, settled: promiseThen(task,
      () => ({ ok: true }), error => ({ ok: false, error })) };
    push(pending, entry);
    // Every derived promise owns propagated rejection; only an unhandled
    // leaf fails the run, so a later catch also handles its ancestors.
    return freeze({
      then(resolve, reject) {
        entry.handled = true;
        return trackEmission(promiseThen(task, resolve, reject));
      },
      catch(reject) {
        entry.handled = true;
        return trackEmission(promiseCatch(task, reject));
      },
      finally(callback) {
        entry.handled = true;
        return trackEmission(promiseFinally(task, callback));
      }
    });
  }
  // Result fields read off an unawaited host call flag the run, still undefined.
  let unawaited = false;
  const fields = {};
  for (const key of ["data", "format", "content", "tools", "catalogErrors", "total", "text", "resultId", "hasMore", "nextOffset", "hostCallsLeft", "writesLeft", "msLeft"])
    fields[key] = { get() { unawaited = true; } };
  const hosted = (fn) => function () {
    const promise = apply(fn, undefined, arguments);
    if (promise && typeof promise === "object") defineProperties(promise, fields);
    return promise;
  };
${GUEST_NAMESPACE}
  globalThis.connecta = namespace;
  defineProperties(globalThis, {
    Error: { value: NativeError, writable: false, configurable: false },
    __connecta_run: { configurable: true, value: () => {
      delete globalThis.__connecta_run;
      let used = false;
      return async (program) => {
        if (used) throw new NativeError("Guest runner initialization is single-use.");
        used = true;
        let result;
        try {
          result = await program(namespace);
        } catch (error) {
          if (unawaited) try { await provider.unawaited(); } catch {}
          throw error;
        }
        if (unawaited) try { await provider.unawaited(); } catch {}
        for (let i = 0; i < pending.length; i++) {
          const report = await pending[i].settled;
          if (!report.ok && !pending[i].handled) throw report.error;
        }
        return result;
      };
    }}
  });
  });
})()`;
}

const ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "ReferenceError",
  "RangeError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

/** Fixed repair guidance, used only in agent-facing results. */
export function programError(
  raw: { name?: unknown; message?: unknown; stack?: unknown; baseline?: unknown; line?: unknown; unawaited?: unknown },
  code: string,
) {
  const text = typeof raw.message === "string" ? raw.message : "Program failed.";
  // Executors may report "TypeError: …" as the message itself; name it once.
  const prefix = /^([A-Za-z]*Error): /.exec(text)?.[1];
  const name =
    typeof raw.name === "string" && ERROR_NAMES.has(raw.name)
      ? raw.name
      : prefix && ERROR_NAMES.has(prefix)
        ? prefix
        : "Error";
  const message = prefix === name ? text.slice(name.length + 2) : text;
  const stack = typeof raw.stack === "string" ? raw.stack : "";
  // Compare QuickJS/V8 locations to the wrapper baseline after the source.
  const location = /:(\d+)(?::\d+)?\)?(?:\n|$)/.exec(stack);
  const baseline = typeof raw.baseline === "string" ? /:(\d+)(?::\d+)?\)?(?:\n|$)/.exec(raw.baseline) : null;
  // Workers publish only the user callback in this module, with one prefix line.
  // Its trusted wrapper and baseline live in a separate, private module scope.
  const workerLocation = /connecta-guest\.js:(\d+):\d+/.exec(stack);
  const line =
    typeof raw.line === "number" && Number.isFinite(raw.line)
      ? Math.max(1, raw.line)
      : workerLocation
        ? Math.max(1, Number(workerLocation[1]) - 1)
        : location && baseline
          ? Math.max(1, Number(location[1]) - Number(baseline[1]) + code.split("\n").length + 1)
          : null;
  let hint = "Use plain JavaScript in one async () => { ... } expression and the connecta global.";
  if (raw.unawaited === true) {
    hint =
      "Await the connecta call before reading its result fields, for example const result = await connecta.call(address, args).";
  } else if (
    /\brequire\b|\b[Ii]mports?\b|\bfs\b|filesystem|node:/.test(message) ||
    (name === "SyntaxError" && /\bimport\b/.test(code))
  ) {
    hint =
      "Imports, require, and filesystem access are outside the guest API. Use connecta.call to access configured services.";
  } else if (
    ["TypeError", "ReferenceError"].includes(name) &&
    /(?:const|let|var|function|\()\s*connecta\b/.test(code)
  ) {
    hint = "Do not shadow connecta. Use the host-provided connecta global.";
  } else if (
    /callTool|\bskills\b|connecta\.guide/.test(message) ||
    (["TypeError", "ReferenceError"].includes(name) && /connecta\.guide\b/.test(code))
  ) {
    hint =
      'Use connecta.call(address, args), connecta.search, connecta.describe, connecta.result, and connecta.skill("usage"). Services are addressed by connector.tool, never guest globals.';
  } else if (
    name === "TypeError" &&
    /not a function|not iterable|\bcannot read propert(?:y(?: '.*')?|ies) of (?:undefined|null)\b/i.test(message) &&
    /\bconnecta\s*\.\s*(?:search|describe|call)\b/.test(code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""))
  ) {
    hint =
      "Search and describe return { tools }. Check the call result's format before reading data. A paged result has a hint.";
  } else if (name === "SyntaxError" && !/^(?:async\b|\(|function\b)/.test(code.replace(LEADING_TRIVIA, ""))) {
    hint = "Pass one expression: async () => { ...; return answer; }.";
  }
  return {
    code: "program_error",
    message: `Program ${name}: ${message}`,
    retryable: false,
    details: { name, line, hint },
  };
}
