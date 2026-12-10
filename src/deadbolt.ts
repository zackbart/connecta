import { spawn } from "node:child_process";
import { ConfigError } from "./config-schema.js";
import {
  DEFAULT_SECRET_TIMEOUT_MS,
  SecretSourceError,
  type SecretReferenceCheck,
  type SecretResolveOptions,
  type SecretSource,
} from "./secret-source.js";

/** How `deadboltSource` reaches the Deadbolt CLI on this host. */
export interface DeadboltSourceOptions {
  /** Deployment-unique, `[a-z0-9_-]`, and stored in each binding. */
  id: string;
  /** What the operator UI calls it. Default `"Deadbolt"`. */
  title?: string;
  /**
   * The vault names this source may read, or reference prefixes such as
   * `deadbolt://agents/crm/` that name a vault. Never empty.
   */
  allow: readonly string[];
  /**
   * The field names this source may read, such as `credential`. Never empty,
   * never `otp` or `totp`. Deadbolt reports a field's kind only beside its
   * value, so a one-time password field is kept out by naming only fields
   * that hold a stored credential.
   */
  fields: readonly string[];
  /** The `deadbolt` executable, found on `PATH` when not absolute. Default `"deadbolt"`. */
  command?: string;
  /** How long one resolution may take, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /**
   * The process environment, such as `process.env`, that the CLI's own
   * variables are taken from. Only `HOME`, `PATH`, `USER`, `LOGNAME`,
   * `TMPDIR`, the `XDG_*` directories and `DEADBOLT_HOME` are passed on.
   */
  env: Readonly<Record<string, string | undefined>>;
}

const SCHEME = "deadbolt";
const PREFIX = `${SCHEME}://`;
const MAX_REFERENCE_CHARS = 2_048;
const MAX_VALUE_BYTES = 65_536;
const MAX_STATUS_BYTES = 1_048_576;
const MIN_ID_PREFIX = 4;
const EXIT_LOCKED = 3;
const EXIT_REFUSED = 4;
const EXIT_FAILED = 1;
const ONE_TIME_FIELDS = new Set(["otp", "totp"]);
const NO_UNLOCK = "--passphrase-stdin";
const PASSED_ENV = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "DEADBOLT_HOME",
] as const;
const OWN_PROCESS_GROUP = process.platform !== "win32";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UNREAD_CHARACTER = /[\p{Cc}\p{Cf}\p{Z}\s%/]/u;
const HEX_ID = /^[0-9a-f]+$/;

type RunOutcome = { kind: "exit"; code: number | null; stdout: Uint8Array } | { kind: "overflow" } | { kind: "spawn" };
type Vault = { id: string; name: string };
type StoreState = { state: "unlocked"; vaults: Vault[] } | { state: "locked" } | { state: "unreachable" };
type Parsed = { vault: string; item: string; field: string };

function namePart(part: string): boolean {
  if (!part || part.startsWith(" ") || part.endsWith(" ")) return false;
  for (const character of part) {
    if (character !== " " && UNREAD_CHARACTER.test(character)) return false;
  }
  return true;
}

function idLike(part: string): boolean {
  return part.length >= MIN_ID_PREFIX && HEX_ID.test(part.toLowerCase());
}

function parseReference(reference: string): Parsed | string {
  if (typeof reference !== "string" || !reference.startsWith(PREFIX)) {
    return `a Deadbolt reference starts with ${PREFIX}`;
  }
  if (reference.length > MAX_REFERENCE_CHARS) return "the reference is too long";
  const parts = reference.slice(PREFIX.length).split("/");
  if (parts.length !== 3) return `a Deadbolt reference is ${PREFIX}<vault>/<item>/<field>`;
  if (!parts.every(namePart)) {
    return "each part needs a name without surrounding spaces, %, control, format or non-space whitespace characters";
  }
  const [vault, item, field] = parts as [string, string, string];
  return { vault, item, field };
}

function allowProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string") return "must be a string";
  if (!entry.endsWith("/")) return namePart(entry) ? undefined : "must be a vault name";
  if (!entry.startsWith(PREFIX)) return `must start with ${PREFIX}`;
  const parts = entry.slice(PREFIX.length, -1).split("/");
  if (parts.length > 2 || !parts.every(namePart)) {
    return `must name a vault, as in ${PREFIX}<vault>/ or ${PREFIX}<vault>/<item>/`;
  }
  if (parts.length === 2 && idLike(parts[1]!)) {
    return "must name its item by a title Deadbolt cannot read as an item id prefix";
  }
  return undefined;
}

function fieldProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string" || !namePart(entry)) return "must be a field name";
  return ONE_TIME_FIELDS.has(entry.toLowerCase()) ? "cannot be a one-time password field" : undefined;
}

function pickEnv(from: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = from[name];
    if (typeof value === "string" && value) env[name] = value;
  }
  env.DEADBOLT_NO_UI = "1";
  return env;
}

function stopped(): SecretSourceError {
  return new SecretSourceError("unreachable", "Deadbolt was stopped before it answered");
}

function run(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number,
): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(stopped());
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        env,
        stdio: ["ignore", "pipe", "ignore"],
        detached: OWN_PROCESS_GROUP,
        windowsHide: true,
      });
    } catch {
      resolve({ kind: "spawn" });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const kill = () => {
      try {
        if (OWN_PROCESS_GROUP && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const settle = (outcome: RunOutcome | Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const onAbort = () => {
      kill();
      settle(stopped());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => {
      kill();
      settle({ kind: "spawn" });
    });
    child.stdout!.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.byteLength;
      if (size > maxBytes) {
        chunks.length = 0;
        kill();
        settle({ kind: "overflow" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("close", (code) => {
      settle({ kind: "exit", code, stdout: Buffer.concat(chunks) });
      chunks.length = 0;
    });
  });
}

async function storeState(command: string, env: Record<string, string>, signal: AbortSignal): Promise<StoreState> {
  const status = await run(command, [NO_UNLOCK, "status", "--json"], env, signal, MAX_STATUS_BYTES);
  if (status.kind !== "exit") return { state: "unreachable" };
  if (status.code === EXIT_LOCKED) return { state: "locked" };
  if (status.code !== 0) return { state: "unreachable" };
  let report: { unlocked?: unknown; vaults?: unknown } | undefined;
  try {
    report = (JSON.parse(utf8.decode(status.stdout)) as { status?: typeof report })?.status;
  } catch {
    return { state: "unreachable" };
  }
  if (report?.unlocked === false) return { state: "locked" };
  if (report?.unlocked !== true || !Array.isArray(report.vaults)) return { state: "unreachable" };
  const vaults: Vault[] = [];
  for (const vault of report.vaults as unknown[]) {
    const { id, name } = (vault ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || typeof name !== "string") return { state: "unreachable" };
    vaults.push({ id, name });
  }
  return { state: "unlocked", vaults };
}

function selectorFor(vaults: readonly Vault[], named: string): string | SecretSourceError {
  const byName = vaults.filter((vault) => vault.name === named);
  const matches = byName.length > 0 ? byName : vaults.filter((vault) => vault.id === named);
  if (matches.length === 0) return new SecretSourceError("not_found", "Deadbolt has no vault by that name");
  if (matches.length > 1) return new SecretSourceError("refused", "several Deadbolt vaults share that name");
  const { id } = matches[0]!;
  if (
    id.length < MIN_ID_PREFIX ||
    !HEX_ID.test(id) ||
    vaults.some((vault) => vault.name === id || (vault !== matches[0] && vault.id.startsWith(id.toLowerCase())))
  ) {
    return new SecretSourceError("refused", "Deadbolt could read that vault's id as another vault");
  }
  return id;
}

/**
 * A secret source that reads `deadbolt://<vault>/<item>/<field>` through the
 * Deadbolt CLI on this host. Node only: the Deadbolt daemon must run, unlocked,
 * as the same OS user as connecta.
 */
export function deadboltSource(options: DeadboltSourceOptions): SecretSource {
  const where = "deadboltSource";
  if (!options || typeof options !== "object") throw new ConfigError(`${where} needs options.`);
  const allow = options.allow;
  if (!Array.isArray(allow) || allow.length === 0) {
    throw new ConfigError(`${where} allow must list at least one vault or ${PREFIX}<vault>/ prefix.`);
  }
  for (const [index, entry] of allow.entries()) {
    const problem = allowProblem(entry);
    if (problem) throw new ConfigError(`${where} allow[${index}] ${problem}.`);
  }
  const fields = options.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new ConfigError(`${where} fields must list at least one field name.`);
  }
  for (const [index, entry] of fields.entries()) {
    const problem = fieldProblem(entry);
    if (problem) throw new ConfigError(`${where} fields[${index}] ${problem}.`);
  }
  const command = options.command ?? "deadbolt";
  if (typeof command !== "string" || !command.trim()) {
    throw new ConfigError(`${where} command must be a non-empty path or name.`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new ConfigError(`${where} timeoutMs must be a positive whole number of milliseconds.`);
  }
  if (!options.env || typeof options.env !== "object") {
    throw new ConfigError(`${where} env must be the process environment, such as process.env.`);
  }
  const env = pickEnv(options.env);
  const allowed = [...allow] as string[];
  const readable = new Set(fields as string[]);

  const check = (reference: string): SecretReferenceCheck => {
    const parsed = parseReference(reference);
    if (typeof parsed === "string") return { ok: false, reason: parsed };
    if (!readable.has(parsed.field)) return { ok: false, reason: "the field is not one this source may read" };
    return { ok: true, vault: parsed.vault };
  };
  const admits = (reference: string, vault: string) =>
    allowed.some((entry) => (entry.endsWith("/") ? reference.startsWith(entry) : entry === vault));

  async function resolve(reference: string, { signal }: SecretResolveOptions): Promise<string> {
    const checked = check(reference);
    if (!checked.ok) throw new SecretSourceError("refused", checked.reason);
    if (!admits(reference, checked.vault)) throw new SecretSourceError("refused", "outside this source's allow list");
    const { item, field } = parseReference(reference) as Parsed;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const before = await storeState(command, env, deadline);
    if (before.state === "locked") throw new SecretSourceError("locked", "the Deadbolt store is locked");
    if (before.state === "unreachable")
      throw new SecretSourceError("unreachable", "the Deadbolt daemon did not answer");
    const vaultId = selectorFor(before.vaults, checked.vault);
    if (vaultId instanceof SecretSourceError) throw vaultId;
    const exact = `${PREFIX}${vaultId}/${item}/${field}`;
    const read = await run(command, [NO_UNLOCK, "read", "-n", "--", exact], env, deadline, MAX_VALUE_BYTES);
    if (read.kind === "spawn") throw new SecretSourceError("unreachable", "the deadbolt command could not start");
    if (read.kind === "overflow") throw new SecretSourceError("refused", "the entry is larger than a credential");
    switch (read.code) {
      case 0:
        try {
          return utf8.decode(read.stdout);
        } catch {
          throw new SecretSourceError("refused", "the entry is not text");
        }
      case EXIT_LOCKED:
        throw new SecretSourceError("locked", "the Deadbolt store is locked");
      case EXIT_REFUSED:
        throw new SecretSourceError("refused", "the Deadbolt daemon refused the read");
      case EXIT_FAILED: {
        const after = await storeState(command, env, deadline);
        if (after.state === "locked") throw new SecretSourceError("locked", "the Deadbolt store is locked");
        if (after.state === "unlocked" && after.vaults.some((vault) => vault.id === vaultId)) {
          throw new SecretSourceError("not_found", "Deadbolt has no single entry there");
        }
        throw new SecretSourceError("unreachable", "the Deadbolt daemon did not answer");
      }
      default:
        throw new SecretSourceError("unreachable", "the deadbolt command failed");
    }
  }

  return {
    id: options.id,
    title: options.title ?? "Deadbolt",
    scheme: SCHEME,
    allow: allowed,
    timeoutMs,
    check,
    resolve,
  };
}
