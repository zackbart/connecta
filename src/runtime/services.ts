import { Context } from "effect";
import type { KVStorage, Logger as LoggerShape } from "../types.js";

/**
 * A registry's KVStorage partition. Every adapter implements `list` and
 * `compareAndSet`.
 */
export class Storage extends Context.Service<Storage, KVStorage>()("connecta/Storage") {}

/**
 * Connecta's diagnostic logger, already resolved: the configured Logger, a
 * no-op for `"silent"`, or console output prefixed `[connecta]`. Effect's
 * own logger is never used (test/purity.node.test.ts), because it honors neither
 * `"silent"` nor the line format a deployment greps for.
 */
export class Logger extends Context.Service<Logger, LoggerShape>()("connecta/Logger") {}
