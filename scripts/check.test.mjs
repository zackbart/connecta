import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { coreBudget, planStages, runStages } from "./check.mjs";

const RUNNER = fileURLToPath(new URL("./check.mjs", import.meta.url));

const STATIC = [
  "check:operator-ui",
  "check:version",
  "typecheck",
  "check:providers-generated",
  "check:unused",
  "check:lint",
  "check:changes",
  "check:clerk-sdk",
  "check:docs",
  "format:check",
];

async function simulate(stages, { cores, failing = [] }) {
  const events = [];
  const load = { now: 0, peak: 0 };
  const results = await runStages(stages, {
    cores,
    start(stage) {
      events.push(`start ${stage.name}`);
      load.now += stage.cores;
      load.peak = Math.max(load.peak, load.now);
      let finish;
      const done = new Promise((resolve) => (finish = resolve)).then((code) => {
        load.now -= stage.cores;
        return { code, seconds: 0, output: "" };
      });
      setTimeout(() => finish(failing.includes(stage.name) ? 1 : 0), stage.slow ? 20 : 1);
      return { done, stop: () => finish(143) };
    },
    report: ({ stage, outcome }) => events.push(`${outcome} ${stage.name}`),
  });
  return { events, results, peak: load.peak };
}

test("runs every stage once, within the core budget, on one core and on many", async () => {
  for (const cores of [1, 2, 10, 24]) {
    const { results, peak, events } = await simulate(planStages("all", cores), { cores });
    assert.deepEqual(
      [...results.keys()].sort(),
      [...STATIC, "build", "check:declarations", "check:bundle", "test"].sort(),
    );
    assert.deepEqual(new Set(results.values()), new Set(["passed"]));
    assert.equal(events.filter((event) => event.startsWith("start ")).length, results.size);
    assert(peak <= cores, `${peak} cores used of ${cores}`);
  }
  assert.deepEqual(
    planStages("static", 8)
      .map(({ name }) => name)
      .sort(),
    [...STATIC].sort(),
  );
});

test("CHECK_CORES lowers the core budget and never raises it", () => {
  assert.equal(coreBudget(undefined, 24), 24);
  assert.equal(coreBudget("8", 24), 8);
  assert.equal(coreBudget("64", 24), 24);
  for (const limit of ["", "0", "-1", "2.5", "many"]) assert.throws(() => coreBudget(limit, 24), /CHECK_CORES/);
});

test("starts a stage only after the stages it needs", async () => {
  const { events } = await simulate(planStages("all", 24), { cores: 24 });
  const at = (event) => {
    assert(events.includes(event), event);
    return events.indexOf(event);
  };
  for (const name of ["typecheck", "check:unused", "check:lint", "build"])
    assert(at("passed check:operator-ui") < at(`start ${name}`), name);
  for (const name of ["check:declarations", "check:bundle"]) assert(at("passed build") < at(`start ${name}`), name);
  for (const name of STATIC) assert(at(`passed ${name}`) < at("start test"), name);
});

test("a static failure reports the other static stages and stops the slow ones", async () => {
  const { results } = await simulate(planStages("all", 24), {
    cores: 24,
    failing: ["check:docs", "check:lint"],
  });
  assert.deepEqual(Object.fromEntries(results), {
    ...Object.fromEntries(STATIC.map((name) => [name, "passed"])),
    "check:docs": "failed",
    "check:lint": "failed",
    build: "stopped",
    "check:declarations": "skipped",
    "check:bundle": "skipped",
    test: "skipped",
  });
});

test("a slow failure still fails the run", async () => {
  for (const name of ["test", "build", "check:declarations", "check:bundle"]) {
    const { results } = await simulate(planStages("all", 24), { cores: 24, failing: [name] });
    assert.equal(results.get(name), "failed", name);
  }
});

test("an unknown mode exits nonzero", () => {
  const { status, stderr } = spawnSync(process.execPath, [RUNNER, "none"], { encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /Unknown check mode none/);
});

test("an interrupt leaves no stage running, even one whose children ignore SIGINT", async () => {
  const directory = mkdtempSync(join(tmpdir(), "connecta-check-"));
  try {
    const pidFile = join(directory, "pid");
    const pnpm = join(directory, "pnpm");
    writeFileSync(
      pnpm,
      `#!/bin/sh\n[ "$2" = check:operator-ui ] || exit 0\nsleep 60 &\necho $! > "${pidFile}.new"\nmv "${pidFile}.new" "${pidFile}"\nwait\n`,
    );
    chmodSync(pnpm, 0o755);
    const runner = spawn(process.execPath, [RUNNER, "static"], {
      stdio: "ignore",
      env: { ...process.env, PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter) },
    });
    const exited = new Promise((resolve) => runner.once("exit", resolve));
    while (!existsSync(pidFile)) await delay(20);
    const pid = Number(readFileSync(pidFile, "utf8"));
    runner.kill("SIGINT");
    assert.equal(await exited, 130);
    const alive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    for (let tries = 0; alive() && tries < 250; tries++) await delay(20);
    assert.equal(alive(), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
