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
appendFileSync(join(home, "calls.jsonl"), `${JSON.stringify({ argv, env: process.env, stdinBytes })}\n`);

const passphraseStdin = argv[0] === "--passphrase-stdin";
if (passphraseStdin) argv = argv.slice(1);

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
const statusLocked = store.locked === true;
const readLocked = store.locked === true || store.locked === "read";

// https://github.com/anomalyco/deadbolt/blob/a19243af/crates/proto/src/daemon/reference.rs#L26 trims with Rust's str::trim
const RUST_WHITESPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const rustTrim = (text) => text.replace(new RegExp(`^${RUST_WHITESPACE}+|${RUST_WHITESPACE}+$`, "gu"), "");

// https://github.com/anomalyco/deadbolt/blob/a19243af/crates/engine/src/state.rs#L786-L802
function selectVault(query) {
  const named = vaults.filter((vault) => vault.name === query);
  if (named.length > 0) return named;
  const prefix = query.toLowerCase();
  return query.length >= 4 ? vaults.filter((vault) => vault.id.startsWith(prefix)) : [];
}

// https://github.com/anomalyco/deadbolt/blob/a19243af/crates/cli/src/main.rs#L1234-L1274
function quickUnlock() {
  if (passphraseStdin || process.env.DEADBOLT_PASSPHRASE !== undefined || process.env.SSH_CONNECTION !== undefined) {
    return false;
  }
  if (!store.quickUnlock) return false;
  appendFileSync(join(home, "unlocks.jsonl"), `${JSON.stringify({ argv })}\n`);
  return true;
}

if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("deadbolt 0.0.0-fake\n");
} else if (argv[0] === "status") {
  if (argv.length !== 2 || argv[1] !== "--json") process.exit(2);
  const sequence = Array.isArray(store.status) ? store.status : [store.status ?? "ok"];
  const outcome = sequence[Math.min(counter("status"), sequence.length - 1)];
  if (outcome === "hang") hang();
  else if (typeof outcome === "number") {
    say("status failed");
    process.exit(outcome);
  } else if (outcome === "garbled") {
    process.stdout.write("{");
  } else {
    const locked = outcome === "locked" || statusLocked;
    process.stdout.write(
      JSON.stringify({
        status: {
          unlocked: !locked,
          version: "0.0.0-fake",
          vaults: locked ? [] : vaults.map(({ id, name }) => ({ id, name, default: false, members: 1, member: true })),
        },
        vaults: [],
      }),
    );
  }
} else if (argv[0] === "read") {
  if (argv.length !== 4 || argv[1] !== "-n" || argv[2] !== "--") {
    say("usage");
    process.exit(2);
  }
  const reference = rustTrim(argv[3]);
  if (readLocked && !quickUnlock()) {
    say(`${reference} is in a locked store`);
    process.exit(3);
  }
  if (store.refuse) {
    say(`refused ${reference}`);
    process.exit(4);
  }
  const parts = reference.slice("deadbolt://".length).split("/");
  const selected = parts.length === 3 ? selectVault(parts[0]) : [];
  if (selected.length !== 1) {
    say(`no single vault matches ${reference}`);
    process.exit(1);
  }
  const entry = store.items?.[[selected[0].name, parts[1], parts[2]].join("/")];
  if (typeof entry === "string") process.stdout.write(entry);
  else if (entry?.kind === "otp") process.stdout.write("12345678");
  else if (entry?.hang) hang();
  else if (entry?.bytes) process.stdout.write(Buffer.alloc(entry.bytes, 0x78));
  else if (entry?.raw) process.stdout.write(Buffer.from(entry.raw));
  else if (entry?.exit !== undefined) {
    say(`${reference} failed`);
    process.exit(entry.exit);
  } else {
    say(`no item matches ${reference}`);
    process.exit(1);
  }
} else {
  process.exit(2);
}
