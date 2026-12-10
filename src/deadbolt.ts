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
  /** The `deadbolt` executable, found on `PATH` when not absolute. Default `"deadbolt"`. */
  command?: string;
  /** How long one resolution may take, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /**
   * The environment the CLI's own variables are taken from. Default
   * `process.env`. Only `HOME`, `PATH`, `USER`, `LOGNAME`, `TMPDIR`, the
   * `XDG_*` directories and `DEADBOLT_HOME` are passed on.
   */
  env?: Readonly<Record<string, string | undefined>>;
}

const SCHEME = "deadbolt";
const PREFIX = `${SCHEME}://`;
const MAX_REFERENCE_CHARS = 2_048;
const MAX_VALUE_BYTES = 65_536;
const MAX_STATUS_BYTES = 1_048_576;
const EXIT_LOCKED = 3;
const EXIT_REFUSED = 4;
const EXIT_FAILED = 1;
const ONE_TIME_FIELDS = new Set(["otp", "totp"]);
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

type RunOutcome = { kind: "exit"; code: number | null; stdout: Uint8Array } | { kind: "overflow" } | { kind: "spawn" };

function namePart(part: string): boolean {
  if (!part || part.trim() !== part || part.includes("%")) return false;
  for (const character of part) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function checkReference(reference: string): SecretReferenceCheck {
  if (typeof reference !== "string" || !reference.startsWith(PREFIX)) {
    return { ok: false, reason: `a Deadbolt reference starts with ${PREFIX}` };
  }
  if (reference.length > MAX_REFERENCE_CHARS) return { ok: false, reason: "the reference is too long" };
  const parts = reference.slice(PREFIX.length).split("/");
  if (parts.length !== 3) return { ok: false, reason: `a Deadbolt reference is ${PREFIX}<vault>/<item>/<field>` };
  if (!parts.every(namePart)) {
    return { ok: false, reason: "each part needs a name without surrounding spaces, % or control characters" };
  }
  const [vault, , field] = parts as [string, string, string];
  if (ONE_TIME_FIELDS.has(field.toLowerCase())) {
    return { ok: false, reason: "a one-time password field cannot be bound" };
  }
  return { ok: true, vault };
}

function allowProblem(entry: unknown): string | undefined {
  if (typeof entry !== "string") return "must be a string";
  if (!entry.endsWith("/")) return namePart(entry) && !entry.includes("/") ? undefined : "must be a vault name";
  if (!entry.startsWith(PREFIX)) return `must start with ${PREFIX}`;
  const vault = entry.slice(PREFIX.length).split("/")[0] ?? "";
  return namePart(vault) ? undefined : `must name a vault, as in ${PREFIX}<vault>/`;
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

async function storeState(
  command: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<"unlocked" | "locked" | "unreachable"> {
  const status = await run(command, ["status", "--json"], env, signal, MAX_STATUS_BYTES);
  if (status.kind !== "exit") return "unreachable";
  if (status.code === EXIT_LOCKED) return "locked";
  if (status.code !== 0) return "unreachable";
  try {
    const unlocked = (JSON.parse(utf8.decode(status.stdout)) as { status?: { unlocked?: unknown } })?.status?.unlocked;
    if (unlocked === true) return "unlocked";
    return unlocked === false ? "locked" : "unreachable";
  } catch {
    return "unreachable";
  }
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
  const command = options.command ?? "deadbolt";
  if (typeof command !== "string" || !command.trim()) {
    throw new ConfigError(`${where} command must be a non-empty path or name.`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new ConfigError(`${where} timeoutMs must be a positive whole number of milliseconds.`);
  }
  const env = pickEnv(options.env ?? process.env);
  const allowed = [...allow] as string[];
  const admits = (reference: string, vault: string) =>
    allowed.some((entry) => (entry.endsWith("/") ? reference.startsWith(entry) : entry === vault));

  async function resolve(reference: string, { signal }: SecretResolveOptions): Promise<string> {
    const checked = checkReference(reference);
    if (!checked.ok) throw new SecretSourceError("refused", checked.reason);
    if (!admits(reference, checked.vault)) throw new SecretSourceError("refused", "outside this source's allow list");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const read = await run(command, ["read", "-n", "--", reference], env, deadline, MAX_VALUE_BYTES);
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
        const state = await storeState(command, env, deadline);
        if (state === "unlocked") throw new SecretSourceError("not_found", "Deadbolt has no single entry there");
        if (state === "locked") throw new SecretSourceError("locked", "the Deadbolt store is locked");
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
    check: (reference) => checkReference(reference),
    resolve,
  };
}
