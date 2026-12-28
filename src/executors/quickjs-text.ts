import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten";
import { decodeBase64 } from "../bytes.js";

const CHUNK = 16_384;
const UNCHECKED_ALLOCATION_FACTOR = 32;
const UNCHECKED_ALLOCATION_BASE = 8_192;
const LONGEST_INCOMPLETE_SEQUENCE = 3;
const SHORT_ASCII = 256;
const SHORT_BASE64 = 96;

const fatalDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const replacingDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
const encoder = new TextEncoder();

function incompleteTail(bytes: Uint8Array): number {
  for (let length = Math.min(LONGEST_INCOMPLETE_SEQUENCE, bytes.length); length > 0; length--) {
    const held = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false }).decode(bytes.subarray(-length), {
      stream: true,
    });
    if (held === "") return length;
  }
  return 0;
}

function decodeBase64Chunk(text: string, last: boolean): Uint8Array | undefined {
  if (!last && text.includes("=")) return undefined;
  try {
    return decodeBase64(text);
  } catch {
    return undefined;
  }
}

function encodeBase64Chunk(binary: string): string | undefined {
  try {
    return btoa(binary);
  } catch {
    return undefined;
  }
}

function decodeUtf8Chunk(bytes: Uint8Array, fatal: boolean, last: boolean): string | undefined {
  const tail = last ? 0 : incompleteTail(bytes);
  try {
    const text = (fatal ? fatalDecoder : replacingDecoder).decode(bytes.subarray(0, bytes.length - tail));
    return JSON.stringify([tail, text]);
  } catch {
    return undefined;
  }
}

export function installTextCodec(ctx: QuickJSContext): void {
  const text = (handle: QuickJSHandle) => JSON.parse(ctx.getString(handle)) as string;
  const flag = (handle: QuickJSHandle) => ctx.getNumber(handle) !== 0;
  const string = (value: string | undefined) => (value === undefined ? ctx.null : ctx.newString(value));
  const bytes = (value: Uint8Array | undefined) =>
    value === undefined ? ctx.null : ctx.newArrayBuffer(new Uint8Array(value).buffer);
  const operations: Record<string, (...args: QuickJSHandle[]) => QuickJSHandle> = {
    atob: (value, last) => bytes(decodeBase64Chunk(text(value!), flag(last!))),
    btoa: (value) => string(encodeBase64Chunk(text(value!))),
    encode: (value) => bytes(encoder.encode(text(value!))),
    decode: (value, fatal, last) => {
      const view = ctx.getArrayBuffer(value!);
      try {
        if (view.value.length > CHUNK) throw new Error("A text conversion exceeded its chunk size.");
        return string(decodeUtf8Chunk(view.value, flag(fatal!), flag(last!)));
      } finally {
        view.dispose();
      }
    },
  };
  const codec = ctx.newObject();
  for (const [name, operation] of Object.entries(operations)) {
    const fn = ctx.newFunction(name, operation);
    ctx.setProp(codec, name, fn);
    fn.dispose();
  }
  ctx.setProp(ctx.global, "__text", codec);
  codec.dispose();
}

export const TEXT_GLOBALS_SCRIPT = `(() => {
  const codec = globalThis.__text;
  delete globalThis.__text;
  const { parse, stringify } = JSON;
  const { defineProperty } = Object;
  const { min } = Math;
  const { isView } = ArrayBuffer;
  const text = String;
  const Bytes = Uint8Array;
  const Buffer = ArrayBuffer;
  const SharedBuffer = SharedArrayBuffer;
  const uncurry = (method) => Function.prototype.call.bind(method);
  const byteLength = uncurry(Object.getOwnPropertyDescriptor(Buffer.prototype, "byteLength").get);
  const withRoom = (operation) => (value, fatal, last) => {
    const size = typeof value === "string" ? value.length : byteLength(value);
    new Buffer(min(size, ${CHUNK}) * ${UNCHECKED_ALLOCATION_FACTOR} + ${UNCHECKED_ALLOCATION_BASE});
    return operation(value, fatal, last);
  };
  const fromBase64 = withRoom(codec.atob);
  const toBase64 = withRoom(codec.btoa);
  const toUtf8 = withRoom(codec.encode);
  const fromUtf8 = withRoom(codec.decode);
  const NativeError = Error;
  const NativeTypeError = TypeError;
  const NativeRangeError = RangeError;
  const slice = uncurry(String.prototype.slice);
  const split = uncurry(String.prototype.split);
  const replace = uncurry(String.prototype.replace);
  const indexOf = uncurry(String.prototype.indexOf);
  const lower = uncurry(String.prototype.toLowerCase);
  const unitAt = uncurry(String.prototype.charCodeAt);
  const join = uncurry(Array.prototype.join);
  const push = uncurry(Array.prototype.push);
  const apply = uncurry(Function.prototype.apply);
  const fromUnits = String.fromCharCode;
  const typed = Object.getPrototypeOf(Bytes.prototype);
  const view = uncurry(typed.subarray);
  const copy = uncurry(typed.slice);
  const write = uncurry(typed.set);
  const spaces = ["\\t", "\\n", "\\f", "\\r", " "];
  const utf8Labels = ["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"];

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const digits = new Bytes(128);
  for (let i = 0; i < 128; i++) digits[i] = 64;
  for (let i = 0; i < 64; i++) digits[unitAt(alphabet, i)] = i;

  const shortBase64ToText = (value) => {
    let end = value.length;
    if (end > ${SHORT_BASE64} || end & 3) return undefined;
    for (let i = 0; i < 2 && unitAt(value, end - 1) === 61; i++) end--;
    const units = [];
    let held = 0;
    for (let i = 0; i < end; i++) {
      const digit = digits[unitAt(value, i)];
      if (!(digit < 64)) return undefined;
      held = ((held & 0xfff) << 6) | digit;
      if (i & 3) push(units, (held >> (6 - 2 * (i & 3))) & 0xff);
    }
    return apply(fromUnits, undefined, units);
  };
  const shortTextToBase64 = (value) => {
    if (value.length > ${SHORT_BASE64}) return undefined;
    let base64 = "";
    for (let i = 0; i < value.length; i += 3) {
      const left = value.length - i;
      const a = unitAt(value, i), b = left > 1 ? unitAt(value, i + 1) : 0, c = left > 2 ? unitAt(value, i + 2) : 0;
      if ((a | b | c) > 0xff) return undefined;
      base64 += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)] +
        (left > 1 ? alphabet[((b & 15) << 2) | (c >> 6)] : "=") + (left > 2 ? alphabet[c & 63] : "=");
    }
    return base64;
  };
  const shortAsciiToBytes = (value) => {
    if (value.length > ${SHORT_ASCII}) return undefined;
    const bytes = new Bytes(value.length);
    for (let i = 0; i < value.length; i++) {
      const unit = unitAt(value, i);
      if (unit > 0x7f) return undefined;
      bytes[i] = unit;
    }
    return bytes;
  };
  const shortAsciiToText = (bytes) => {
    if (bytes.length > ${SHORT_ASCII}) return undefined;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] > 0x7f) return undefined;
    return apply(fromUnits, undefined, bytes);
  };

  const stripSpaces = (value) => {
    for (let i = 0; i < spaces.length; i++)
      if (indexOf(value, spaces[i]) >= 0) value = join(split(value, spaces[i]), "");
    return value;
  };
  const invalidCharacter = (message) => {
    const error = new NativeError(message);
    defineProperty(error, "name", { value: "InvalidCharacterError", configurable: true, writable: true });
    defineProperty(error, "code", { value: 5, configurable: true, writable: true });
    return error;
  };
  const required = (count, name) => {
    if (count === 0) throw new NativeTypeError(name + " requires 1 argument.");
  };
  const bytesOf = (input) => {
    if (input === undefined) return new Bytes(0);
    if (isView(input)) return new Bytes(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof Buffer || input instanceof SharedBuffer) return new Bytes(input);
    throw new NativeTypeError("TextDecoder.decode requires an ArrayBuffer or a view of one.");
  };
  const concat = (parts, length) => {
    const whole = new Bytes(length);
    let at = 0;
    for (let i = 0; i < parts.length; i++) {
      write(whole, parts[i], at);
      at += parts[i].length;
    }
    return whole;
  };
  const encode = (value) => {
    const short = shortAsciiToBytes(value);
    if (short !== undefined) return short;
    const parts = [];
    let length = 0;
    for (let at = 0; at < value.length; ) {
      let end = min(at + ${CHUNK}, value.length);
      if (end < value.length && (unitAt(value, end - 1) & 0xfc00) === 0xd800) end--;
      const part = new Bytes(toUtf8(stringify(slice(value, at, end))));
      push(parts, part);
      length += part.length;
      at = end;
    }
    return concat(parts, length);
  };
  const decode = (bytes, fatal, last) => {
    const short = shortAsciiToText(bytes);
    if (short !== undefined) return { text: short, rest: new Bytes(0) };
    const parts = [];
    let at = 0;
    while (at < bytes.length) {
      const end = min(at + ${CHUNK}, bytes.length);
      const decoded = fromUtf8(copy(bytes, at, end).buffer, +fatal, +(last && end === bytes.length));
      if (decoded === null) return undefined;
      const [tail, piece] = parse(decoded);
      push(parts, piece);
      at = end - tail;
      if (end === bytes.length) break;
    }
    return { text: join(parts, ""), rest: copy(bytes, at) };
  };

  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(input = "") { return encode(text(input)); }
    encodeInto(source, destination) {
      if (!(destination instanceof Bytes)) throw new NativeTypeError("TextEncoder.encodeInto requires a Uint8Array.");
      const bytes = encode(slice(text(source), 0, destination.length));
      let written = min(bytes.length, destination.length);
      while (written < bytes.length && (bytes[written] & 0xc0) === 0x80) written--;
      const fitted = view(bytes, 0, written);
      write(destination, fitted);
      return { read: decode(fitted, false, true).text.length, written };
    }
  }

  class TextDecoder {
    #fatal;
    #ignoreBOM;
    #held = new Bytes(0);
    #started = false;
    constructor(label = "utf-8", options = {}) {
      const name = lower(replace(text(label), /^[\\t\\n\\f\\r ]+|[\\t\\n\\f\\r ]+$/g, ""));
      if (utf8Labels.indexOf(name) < 0)
        throw new NativeRangeError("TextDecoder supports only utf-8 here, not " + stringify(slice(text(label), 0, 64)) + ".");
      this.#fatal = !!options?.fatal;
      this.#ignoreBOM = !!options?.ignoreBOM;
    }
    get encoding() { return "utf-8"; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }
    decode(input, options) {
      const last = !options?.stream;
      const added = bytesOf(input);
      const held = this.#held;
      const decoded = decode(held.length ? concat([held, added], held.length + added.length) : added, this.#fatal, last);
      const started = this.#started;
      this.#held = decoded && !last ? decoded.rest : new Bytes(0);
      this.#started = !last && (started || !!decoded?.text);
      if (!decoded) throw new NativeTypeError("The encoded data is not valid utf-8.");
      return !started && !this.#ignoreBOM && decoded.text[0] === "\\ufeff" ? slice(decoded.text, 1) : decoded.text;
    }
  }

  const globals = {
    atob(data) {
      required(arguments.length, "atob");
      const value = stripSpaces(text(data));
      const short = shortBase64ToText(value);
      if (short !== undefined) return short;
      const parts = [];
      for (let at = 0; at < value.length; at += ${CHUNK}) {
        const buffer = fromBase64(stringify(slice(value, at, at + ${CHUNK})), +(at + ${CHUNK} >= value.length));
        if (buffer === null) throw invalidCharacter("The string is not correctly base64 encoded.");
        const bytes = new Bytes(buffer);
        for (let from = 0; from < bytes.length; from += 8192)
          push(parts, apply(fromUnits, undefined, view(bytes, from, from + 8192)));
      }
      return join(parts, "");
    },
    btoa(data) {
      required(arguments.length, "btoa");
      const value = text(data);
      const short = shortTextToBase64(value);
      if (short !== undefined) return short;
      const parts = [];
      for (let at = 0; at < value.length; at += ${(CHUNK / 4) * 3}) {
        const part = toBase64(stringify(slice(value, at, at + ${(CHUNK / 4) * 3})));
        if (part === null) throw invalidCharacter("The string has characters outside the Latin1 range.");
        push(parts, part);
      }
      return join(parts, "");
    },
    TextEncoder,
    TextDecoder,
  };
  for (const name in globals)
    defineProperty(globalThis, name, { value: globals[name], writable: true, configurable: true });
})();`;
