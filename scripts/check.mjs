import { spawn } from "node:child_process";
import { availableParallelism, constants } from "node:os";

const WAVES = [
  ["check:operator-ui"],
  [
    "typecheck",
    "check:providers-generated",
    "check:unused",
    "check:lint",
    "check:changes",
    "check:clerk-sdk",
    "check:docs",
    "format:check",
    "check:version",
  ],
  ["test", "check:build"],
];

const mode = process.argv[2];
if (mode !== "all" && mode !== "static") throw new Error("Usage: node scripts/check.mjs all|static");
const failures = [];

function reason(code, signal) {
  const relayed = Object.keys(constants.signals).find((name) => constants.signals[name] === code - 128);
  return signal ?? relayed ?? `exit ${code}`;
}

function run(name) {
  return new Promise((resolve) => {
    const child = spawn("pnpm", ["run", name], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => chunks.push(chunk));
    child.once("error", (error) => chunks.push(Buffer.from(`${error.message}\n`)));
    child.once("close", (code, signal) => {
      const failure = code === 0 ? undefined : `${name} (${reason(code, signal)})`;
      if (failure) failures.push(failure);
      process.stdout.write(Buffer.concat(chunks));
      console.log(failure ? `[check] failed: ${failure}` : `[check] passed: ${name}`);
      resolve();
    });
  });
}

for (const wave of mode === "all" ? WAVES : WAVES.slice(0, 2)) {
  console.log(`[check] running ${wave.join(", ")}`);
  const queue = [...wave];
  const lane = async () => {
    while (queue.length) await run(queue.shift());
  };
  await Promise.all(Array.from({ length: availableParallelism() }, lane));
  if (failures.length) break;
}
if (failures.length) {
  console.error(`[check] failed: ${failures.join(", ")}`);
  process.exitCode = 1;
}
