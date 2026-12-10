#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.DEADBOLT_HOME;
if (!home) {
  process.stderr.write("fake deadbolt: DEADBOLT_HOME is unset\n");
  process.exit(9);
}
const store = JSON.parse(readFileSync(join(home, "store.json"), "utf8"));
const argv = process.argv.slice(2);
const stdinBytes = readFileSync(0).byteLength;
appendFileSync(join(home, "calls.jsonl"), `${JSON.stringify({ argv, env: process.env, stdinBytes })}\n`);

const say = (text) => process.stderr.write(`${store.stderr ?? "fake deadbolt"}: ${text}\n`);
const hang = () => {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(join(home, "pids.json"), JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
  setInterval(() => {}, 1000);
};

if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("deadbolt 0.0.0-fake\n");
} else if (argv[0] === "status") {
  if (argv.length !== 2 || argv[1] !== "--json") process.exit(2);
  if (store.status === "hang") hang();
  else if (typeof store.status === "number") {
    say("status failed");
    process.exit(store.status);
  } else process.stdout.write(JSON.stringify({ status: { unlocked: !store.locked, version: "0.0.0-fake" } }));
} else if (argv[0] === "read") {
  if (argv.length !== 4 || argv[1] !== "-n" || argv[2] !== "--") {
    say("usage");
    process.exit(2);
  }
  const reference = argv[3];
  if (store.locked) {
    say(`${reference} is in a locked store`);
    process.exit(3);
  }
  if (store.refuse) {
    say(`refused ${reference}`);
    process.exit(4);
  }
  const entry = store.items?.[reference.slice("deadbolt://".length)];
  if (typeof entry === "string") process.stdout.write(entry);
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
