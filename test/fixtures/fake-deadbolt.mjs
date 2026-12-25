#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.DEADBOLT_HOME;
if (!home) {
  process.stderr.write("fake deadbolt: DEADBOLT_HOME is unset\n");
  process.exit(9);
}
const store = JSON.parse(readFileSync(join(home, "store.json"), "utf8"));
let argv = process.argv.slice(2);
const stdinBytes = readFileSync(0).byteLength;
const { __CF_USER_TEXT_ENCODING: _addedByMacOsAtLaunch, ...env } = process.env;
appendFileSync(join(home, "calls.jsonl"), `${JSON.stringify({ argv, env, stdinBytes })}\n`);

const passphraseStdin = argv[0] === "--passphrase-stdin";
if (passphraseStdin) argv = argv.slice(1);

const CANARY_OF = (from) => from.stderr ?? "fake deadbolt";
const say = (text) => process.stderr.write(`${store.stderr ?? "fake deadbolt"}: ${text}\n`);
const hang = () => {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(join(home, "pids.json"), JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
  setInterval(() => {}, 1000);
};
const counter = (name) => {
  const file = join(home, `${name}.count`);
  const count = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  writeFileSync(file, String(count + 1));
  return count;
};

const vaults = store.vaults ?? [];
const readVaults = store.readVaults ?? vaults;
const statusLocked = store.locked === true;
const readLocked = store.locked === true || store.locked === "read";
const loaded = (vault) => vault.error === undefined;

// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/proto/src/daemon/reference.rs#L26 a reference is trimmed with Rust's str::trim
const RUST_WHITESPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const rustTrim = (text) => text.replace(new RegExp(`^${RUST_WHITESPACE}+|${RUST_WHITESPACE}+$`, "gu"), "");
const debugQuoted = (text) => JSON.stringify(text);

// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/engine/src/state.rs#L569-L581 an unavailable vault has no name to match, only its id
// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/engine/src/state.rs#L786-L802 an exact name wins; otherwise a query of 4+ characters matches id prefixes
function selectVault(query) {
  const named = readVaults.filter((vault) => loaded(vault) && vault.name === query);
  if (named.length > 0) return named;
  const prefix = query.toLowerCase();
  return query.length >= 4 ? readVaults.filter((vault) => vault.id.startsWith(prefix)) : [];
}

// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/cli/src/main.rs#L1234-L1274 quick unlock is skipped for --passphrase-stdin, DEADBOLT_PASSPHRASE or SSH_CONNECTION
function quickUnlock() {
  if (passphraseStdin || process.env.DEADBOLT_PASSPHRASE !== undefined || process.env.SSH_CONNECTION !== undefined) {
    return false;
  }
  if (!store.quickUnlock) return false;
  appendFileSync(join(home, "unlocks.jsonl"), `${JSON.stringify({ argv })}\n`);
  return true;
}

// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/core/src/totp.rs#L138-L150 a code is zero-padded to exactly the secret's digits
const otpCode = (digits) => "7".repeat(digits);

// Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/cli/src/main.rs#L671-L680 a failure prints `error: {error:#}` on stderr
const fail = (message, code = 1) => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
};

const isPassiveStatus = argv.length === 4 && argv.slice(0, 4).join(" ") === "debug daemon status --json";

if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("deadbolt 0.0.0-fake\n");
} else if (isPassiveStatus) {
  // Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/cli/src/debug.rs#L80-L119 status --json exits 1 with only running, socket and log when no daemon runs
  const sequence = Array.isArray(store.status) ? store.status : [store.status ?? "ok"];
  const outcome = sequence[Math.min(counter("status"), sequence.length - 1)];
  const where = { socket: join(home, "daemon.sock"), log: join(home, "daemon.log") };
  if (outcome === "hang") hang();
  else if (typeof outcome === "number") {
    say("status failed");
    process.exit(outcome);
  } else if (outcome === "garbled") {
    process.stdout.write("{");
  } else if (outcome === "stopped" || store.daemon === false) {
    process.stdout.write(JSON.stringify({ running: false, ...where }));
    process.exit(1);
  } else if (outcome === "other-build") {
    process.stdout.write(JSON.stringify({ pid: 42, version: "9.9.9", protocol: 99, running: true, ...where }));
  } else {
    const locked = outcome === "locked" || statusLocked;
    const snapshot = typeof outcome === "object" ? outcome.vaults : vaults;
    process.stdout.write(
      JSON.stringify({
        pid: 42,
        version: "0.0.0-fake",
        protocol: 1,
        home,
        initialized: true,
        unlocked: !locked,
        vaults: locked
          ? []
          : snapshot.map((vault) => ({
              id: vault.id,
              name: loaded(vault) ? vault.name : vault.id,
              default: false,
              members: loaded(vault) ? 1 : 0,
              member: loaded(vault),
              error: loaded(vault) ? null : `${vault.error}; stored frames retained`,
            })),
        running: true,
        ...where,
        log_bytes: 0,
      }),
    );
  }
} else if (argv[0] === "read") {
  if (argv.length !== 4 || argv[1] !== "-n" || argv[2] !== "--") {
    say("usage");
    process.exit(2);
  }
  // Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/cli/src/secrets.rs#L190-L207 read starts the daemon before it resolves
  if (store.daemon === false) writeFileSync(join(home, "started"), "");
  const reference = rustTrim(argv[3]);
  if (readLocked && !quickUnlock()) fail(`${CANARY_OF(store)} the store is locked`, 3);
  if (store.refuse) fail(`${CANARY_OF(store)} refused`, 4);
  const parts = reference.slice("deadbolt://".length).split("/");
  if (parts.length !== 3) fail("not a reference");
  const [query, itemQuery, fieldName] = parts;
  const selected = selectVault(query);
  if (selected.length === 0) fail(`no vault named ${query}`);
  if (selected.length > 1) fail(`${query} matches several vaults; use the vault id`);
  const vault = selected[0];
  if (!loaded(vault)) fail(`vault ${vault.id} is unavailable: ${vault.error}; its stored entries are retained`);
  // Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/engine/src/secrets.rs#L21-L56 item lookup and its not-found and several-items errors
  // Upstream: https://github.com/anomalyco/deadbolt/blob/a19243af/crates/engine/src/secrets.rs#L96-L140 field lookup, the no-such-field and empty-field errors, and OTP codes
  const fields = Object.entries(store.items ?? {})
    .filter(([key]) => key.startsWith(`${vault.name}/${itemQuery}/`))
    .map(([key, entry]) => [key.slice(`${vault.name}/${itemQuery}/`.length), entry]);
  if (fields.length === 0) fail(`no item titled ${debugQuoted(itemQuery)} (or with that id) in vault ${vault.name}`);
  const entry = Object.fromEntries(fields)[fieldName];
  if (entry === undefined) {
    fail(`${itemQuery} has no field ${debugQuoted(fieldName)}; its fields are ${fields.map(([name]) => name).join(", ")}`);
  }
  if (typeof entry === "string") process.stdout.write(entry);
  else if (entry.kind === "otp") process.stdout.write(otpCode(entry.digits ?? 6));
  else if (entry.several) fail(`${debugQuoted(itemQuery)} names ${entry.several} items in vault ${vault.name}; use its short id instead:\n${CANARY_OF(store)}`);
  else if (entry.empty) fail(`${itemQuery} \u203a ${fieldName} is empty`);
  else if (entry.hang) hang();
  else if (entry.bytes) process.stdout.write(Buffer.alloc(entry.bytes, 0x78));
  else if (entry.raw) process.stdout.write(Buffer.from(entry.raw));
  else if (entry.exit !== undefined) {
    say(`${reference} failed`);
    process.exit(entry.exit);
  }
} else {
  process.exit(2);
}
