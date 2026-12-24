import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const UI = "check:operator-ui";
const STATIC = [
  { name: UI, cores: 1 },
  { name: "check:version", cores: 1 },
  { name: "typecheck", cores: 4, after: [UI] },
  { name: "check:providers-generated", cores: 2 },
  { name: "check:unused", cores: 2, after: [UI] },
  { name: "check:lint", cores: 2, after: [UI] },
  { name: "check:changes", cores: 1 },
  { name: "check:clerk-sdk", cores: 1 },
  { name: "check:docs", cores: 1 },
  { name: "format:check", cores: 2 },
];
const BUILD = [
  { name: "build", cores: 2, after: [UI], slow: true },
  { name: "check:declarations", cores: 1, after: ["build"], slow: true },
  { name: "check:bundle", cores: 2, after: ["build"], slow: true },
];
const TEST = { name: "test", after: STATIC.map(({ name }) => name), slow: true };

export function planStages(mode, cores) {
  const test = { ...TEST, cores: Math.max(1, cores - 2) };
  const stages = { static: STATIC, all: [...STATIC, ...BUILD, test] }[mode];
  if (!stages) throw new Error(`Unknown check mode ${mode}; use static or all`);
  return stages.map((stage) => ({
    ...stage,
    args: stage.name === "test" ? [`--maxWorkers=${stage.cores}`] : [],
    cores: Math.min(stage.cores, cores),
  }));
}

export async function runStages(stages, { cores, start, report }) {
  const results = new Map();
  const running = new Map();
  const waiting = new Set(stages);
  let free = cores;
  let failed = false;
  while (waiting.size || running.size) {
    for (const stage of waiting) {
      const needs = stage.after ?? [];
      const skip = (failed && stage.slow) || needs.some((name) => results.has(name) && results.get(name) !== "passed");
      if (skip) {
        waiting.delete(stage);
        results.set(stage.name, "skipped");
        report({ stage, outcome: "skipped" });
      } else if (stage.cores <= free && needs.every((name) => results.get(name) === "passed")) {
        waiting.delete(stage);
        free -= stage.cores;
        const child = start(stage);
        running.set(stage.name, { stage, child, done: child.done.then((run) => ({ stage, run })) });
      }
    }
    if (!running.size) continue;
    const { stage, run } = await Promise.race([...running.values()].map(({ done }) => done));
    const { stopped } = running.get(stage.name);
    running.delete(stage.name);
    free += stage.cores;
    const outcome = run.code === 0 ? "passed" : stopped ? "stopped" : "failed";
    results.set(stage.name, outcome);
    report({ stage, outcome, ...run });
    if (outcome === "failed" && !failed) {
      failed = true;
      for (const entry of running.values()) {
        if (!entry.stage.slow) continue;
        entry.stopped = true;
        entry.child.stop();
      }
    }
  }
  return results;
}

function startPnpm(stage) {
  const began = performance.now();
  const child = spawn("pnpm", ["run", stage.name, ...stage.args], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.stdout.isTTY ? { FORCE_COLOR: "1", ...process.env } : process.env,
  });
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  child.stderr.on("data", (chunk) => chunks.push(chunk));
  const finish = (code, extra = "") => ({
    code,
    seconds: (performance.now() - began) / 1000,
    output: Buffer.concat(chunks).toString("utf8") + extra,
  });
  return {
    stop() {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    },
    done: new Promise((resolve) => {
      child.once("error", (error) => resolve(finish(1, `${error.message}\n`)));
      child.once("close", (code) => resolve(finish(code ?? 1)));
    }),
  };
}

export function coreBudget(limit, available) {
  if (limit === undefined) return available;
  if (!/^[1-9]\d*$/.test(limit)) throw new Error(`CHECK_CORES must be a positive integer, not ${limit}`);
  return Math.min(Number(limit), available);
}

async function main(mode = "all") {
  const cores = coreBudget(process.env.CHECK_CORES, availableParallelism());
  const active = new Set();
  const failures = [];
  const start = (stage) => {
    const child = startPnpm(stage);
    active.add(child);
    child.done.then(() => active.delete(child));
    return child;
  };
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    process.once(signal, () => {
      for (const child of active) child.stop();
      process.exit(code);
    });
  }
  const began = performance.now();
  await runStages(planStages(mode, cores), {
    cores,
    start,
    report({ stage, outcome, seconds, output }) {
      const took = seconds === undefined ? "" : ` in ${seconds.toFixed(1)}s`;
      if (outcome === "failed") failures.push({ name: stage.name, output });
      else if (outcome === "passed") process.stdout.write(output);
      console.log(`[check] ${stage.name} ${outcome}${took}`);
    },
  });
  for (const { name, output } of failures) process.stdout.write(`\n[check] ${name} failed:\n${output}`);
  const total = ((performance.now() - began) / 1000).toFixed(1);
  if (failures.length) {
    console.error(`\n[check] failed in ${total}s: ${failures.map(({ name }) => name).join(", ")}`);
    process.exitCode = 1;
  } else console.log(`[check] ${mode} passed in ${total}s`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv[2]);
