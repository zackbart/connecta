import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RUNNER = fileURLToPath(new URL("./check.mjs", import.meta.url));

function check(mode, cases = "") {
  const directory = mkdtempSync(join(tmpdir(), "connecta-check-"));
  try {
    const pnpm = join(directory, "pnpm");
    writeFileSync(pnpm, `#!/bin/sh\necho "output of $2"\ncase "$2" in\n${cases}\nesac\n`);
    chmodSync(pnpm, 0o755);
    const { status, stdout, stderr } = spawnSync(process.execPath, [RUNNER, mode], {
      encoding: "utf8",
      env: { ...process.env, PATH: [directory, process.env.PATH].join(delimiter) },
    });
    return { status, stdout, stderr, ran: [...stdout.matchAll(/^output of (.+)$/gm)].map(([, name]) => name) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const STATIC = [
  "check:changes",
  "check:clerk-sdk",
  "check:docs",
  "check:lint",
  "check:operator-ui",
  "check:providers-generated",
  "check:unused",
  "check:version",
  "format:check",
  "typecheck",
];

test("runs every stage once, the operator UI check first and the tests and build last", () => {
  const all = check("all");
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.ran[0], "check:operator-ui");
  assert.deepEqual(all.ran.slice(0, 10).sort(), STATIC);
  assert.deepEqual(all.ran.slice(10).sort(), ["check:build", "test"]);
  assert.deepEqual(check("static").ran.sort(), STATIC);
});

test("reports every static failure with its output and starts no tests", () => {
  const { status, stderr, ran } = check(
    "all",
    "check:docs) exit 3;;\ncheck:lint) kill -KILL $$;;\ntypecheck) exit 143;;",
  );
  assert.equal(status, 1);
  assert.deepEqual(ran.sort(), STATIC);
  for (const failure of ["check:docs (exit 3)", "check:lint (SIGKILL)", "typecheck (SIGTERM)"])
    assert(stderr.includes(failure), stderr);
});

test("a build failure hides neither the test failure nor its output", () => {
  const { status, stdout, stderr } = check(
    "all",
    "check:build) exit 1;;\ntest) sleep 0.3; echo late failure; exit 1;;",
  );
  assert.equal(status, 1);
  assert.match(stdout, /late failure/);
  assert.match(stderr, /failed: check:build \(exit 1\), test \(exit 1\)/);
});

test("refuses an unknown mode", () => {
  assert.equal(check("everything").status, 1);
});
