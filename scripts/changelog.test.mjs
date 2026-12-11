import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), "connecta-changelog-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, ".changes"));
    copyFileSync(new URL("./changelog.mjs", import.meta.url), join(root, "scripts/changelog.mjs"));
    copyFileSync(new URL("./markdown-links.mjs", import.meta.url), join(root, "scripts/markdown-links.mjs"));
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 0.28.1 — 2026-10-05\n\nPrevious release.\n");
    writeFileSync(
      join(root, "narrative.md"),
      "This release changes contributor tooling.\n\nDeployments need no changes.\n",
    );
    execFileSync("git", ["init", "--quiet", root]);
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    const commit = () => {
      git("add", ".");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Fixture",
      );
    };
    commit();
    const command = (args, nodeArgs = []) =>
      spawnSync(process.execPath, [...nodeArgs, join(root, "scripts/changelog.mjs"), ...args], {
        cwd: root,
        encoding: "utf8",
      });
    const assemble = ["--version", "0.29.0", "--narrative", "narrative.md", "--date", "2026-10-07"];
    run({ root, command, assemble, commit, git });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("assembles every category deterministically, preserves narrative and history, and consumes only fragments", () => {
  fixture(({ root, command, assemble, commit }) => {
    const types = ["security", "removed", "fixed", "changed", "added"];
    for (const [i, type] of types.entries()) {
      writeFileSync(
        join(root, `.changes/${i}.md`),
        `---\ntype: ${type}\n${type === "changed" ? "breaking: true\n" : ""}---\n\n${type} entry\ncontinued\n`,
      );
    }
    writeFileSync(join(root, ".changes/.gitkeep"), "");
    const history = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    commit();
    const result = command(assemble);
    assert.equal(result.status, 0, result.stderr);
    const output = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    assert.ok(output.endsWith(history.slice(history.indexOf("## 0.28.1"))));
    assert.match(
      output,
      /## 0\.29\.0 — 2026-10-07\n\nThis release changes contributor tooling\.\n\nDeployments need no changes\./,
    );
    assert.deepEqual(
      [...output.matchAll(/^### (\w+)/gm)].map((match) => match[1]),
      ["Added", "Changed", "Fixed", "Removed", "Security"],
    );
    assert.match(output, /- \*\*Breaking:\*\* changed entry\n  continued/);
    assert.deepEqual(readdirSync(join(root, ".changes")), [".gitkeep"]);
    assert.equal(command(["--check"]).status, 0);
    writeFileSync(join(root, ".changes/new.md"), "---\ntype: fixed\n---\n\nAnother fix.\n");
    commit();
    assert.match(command(assemble).stderr, /existing version/);
    assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), output);
    assert.ok(readdirSync(join(root, ".changes")).includes("new.md"));
  });
});

test("printed git command restores byte-identical committed inputs after a partial unlink failure or SIGTERM, then permits retry", () => {
  fixture(({ root, command, assemble, commit, git }) => {
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\r\n\r\n## 0.28.1 — 2026-10-05\r\n\r\nPrevious release.\r\n");
    writeFileSync(join(root, ".changes/a.md"), "---\r\ntype: fixed\r\n---\r\n\r\nFirst fix.  \r\n");
    writeFileSync(join(root, ".changes/b.md"), "---\ntype: added\n---\n\nSecond entry.\n\n");
    writeFileSync(join(root, ".changes/.gitkeep"), "");
    commit();
    const names = readdirSync(join(root, ".changes")).sort();
    const before = new Map(
      ["CHANGELOG.md", ...names.map((name) => `.changes/${name}`)].map((file) => [
        file,
        readFileSync(join(root, file)),
      ]),
    );
    const fault = join(root, "fault.mjs");
    writeFileSync(
      fault,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
const unlink = fs.unlinkSync;
fs.unlinkSync = (file) => {
  if (file.endsWith("/b.md")) {
    assert.equal(fs.existsSync(file.replace(/b\\.md$/, "a.md")), false);
    assert.match(fs.readFileSync("CHANGELOG.md", "utf8"), /## 0\\.29\\.0/);
    throw Object.assign(new Error("injected unlink failure"), { code: "EPERM" });
  }
  return unlink(file);
};
syncBuiltinESMExports();
`,
    );
    for (const interrupted of [false, true]) {
      if (interrupted) {
        writeFileSync(
          fault,
          readFileSync(fault, "utf8").replace(
            'throw Object.assign(new Error("injected unlink failure"), { code: "EPERM" });',
            'process.kill(process.pid, "SIGTERM");',
          ),
        );
      }
      const result = command(assemble, ["--import", fault]);
      assert.notEqual(result.status, 0);
      if (interrupted) assert.equal(result.signal, "SIGTERM");
      else assert.match(result.stderr, /injected unlink failure/);
      const recovery = result.stdout.match(/Recovery if assembly fails or is interrupted: (git restore[^\n]+)/)?.[1];
      assert.equal(recovery, "git restore --source=HEAD --staged --worktree -- CHANGELOG.md .changes");
      if (!interrupted) assert.ok(result.stderr.includes(`Recover with: ${recovery}`));
      assert.equal(readdirSync(join(root, ".changes")).includes("a.md"), false);
      assert.match(readFileSync(join(root, "CHANGELOG.md"), "utf8"), /## 0\.29\.0/);
      git("add", "CHANGELOG.md", ".changes");
      git(...recovery.split(" ").slice(1));
      assert.deepEqual(readdirSync(join(root, ".changes")).sort(), names);
      for (const [file, bytes] of before) assert.deepEqual(readFileSync(join(root, file)), bytes, file);
    }
    const retry = command(assemble);
    assert.equal(retry.status, 0, retry.stderr);
    const output = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    assert.equal([...output.matchAll(/## 0\.29\.0/g)].length, 1);
    assert.equal([...output.matchAll(/First fix\./g)].length, 1);
    assert.equal([...output.matchAll(/Second entry\./g)].length, 1);
    assert.deepEqual(readdirSync(join(root, ".changes")), [".gitkeep"]);
  });
});

test("refuses a version older than the oldest retained release without changing history", () => {
  fixture(({ root, command, commit }) => {
    writeFileSync(join(root, ".changes/good.md"), "---\ntype: fixed\n---\n\nFix.\n");
    commit();
    const before = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const result = command(["--version", "0.27.3", "--narrative", "narrative.md", "--date", "2026-10-07"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /0\.27\.3 predates 0\.28\.1.*choose a newer version/);
    assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), before);
    assert.equal(readFileSync(join(root, ".changes/good.md"), "utf8"), "---\ntype: fixed\n---\n\nFix.\n");
  });
});

test("rejects malformed metadata and empty entries without changing history or consuming fragments", () => {
  for (const text of [
    "No frontmatter",
    "---\ntype: other\n---\n\nEntry",
    "---\ntype: added\ntype: fixed\n---\n\nEntry",
    "---\ntype: fixed\nextra: true\n---\n\nEntry",
    "---\ntype: fixed\nbreaking: false\n---\n\nEntry",
    "---\ntype: fixed\n---\n\n",
    "---\ntype: fixed\n---\n\n### Section",
    "---\ntype: fixed\n---\n\n- Entry",
  ]) {
    fixture(({ root, command, assemble, commit }) => {
      writeFileSync(join(root, ".changes/bad.md"), text);
      commit();
      const before = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      assert.notEqual(command(["--check"]).status, 0, text);
      assert.notEqual(command(assemble).status, 0, text);
      assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), before);
      assert.equal(readFileSync(join(root, ".changes/bad.md"), "utf8"), text);
    });
  }
});

test("accepts links written from the repository root and rejects links that climb out of it", () => {
  for (const [body, accepted] of [
    ["See [auth](documentation/auth.md#agent-tokens).", true],
    ["See [auth](./documentation/auth.md) and [notes](https://example.com/../x).", true],
    ["See [guide](documentation/../README.md).", true],
    ["See [auth](../documentation/auth.md#agent-tokens).", false],
    ["See [auth](./documentation/../../auth.md).", false],
    ["See [auth](<../documentation/auth.md>).", false],
    ["See [upgrading][guide].\n\n[guide]: ../documentation/upgrading.md", false],
    ["See [root](..).", false],
  ]) {
    fixture(({ root, command, assemble, commit }) => {
      writeFileSync(join(root, ".changes/link.md"), `---\ntype: fixed\n---\n\n${body}\n`);
      commit();
      const check = command(["--check"]);
      if (accepted) {
        assert.equal(check.status, 0, check.stderr);
        return;
      }
      assert.notEqual(check.status, 0, body);
      assert.match(check.stderr, /link\.md: link ".*" leaves the repository root/, body);
      const before = readFileSync(join(root, "CHANGELOG.md"), "utf8");
      assert.notEqual(command(assemble).status, 0, body);
      assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), before);
      assert.ok(readdirSync(join(root, ".changes")).includes("link.md"));
    });
  }
});

test("refuses dirty, staged, untracked, and ignored untracked inputs before writing", () => {
  for (const kind of [
    "dirty changelog",
    "dirty fragment",
    "staged fragment",
    "untracked fragment",
    "ignored fragment",
    "untracked changelog",
  ]) {
    fixture(({ root, command, assemble, commit, git }) => {
      const fragment = join(root, ".changes/good.md");
      writeFileSync(fragment, "---\ntype: fixed\n---\n\nFix.\n");
      commit();
      if (kind === "dirty changelog") writeFileSync(join(root, "CHANGELOG.md"), "Dirty history\n");
      if (kind === "dirty fragment" || kind === "staged fragment") writeFileSync(fragment, "Changed fragment\n");
      if (kind === "staged fragment") git("add", ".changes");
      if (kind === "ignored fragment") writeFileSync(join(root, ".gitignore"), ".changes/untracked.md\n");
      if (kind === "untracked fragment") writeFileSync(join(root, ".changes/untracked.md"), "Untracked\n");
      if (kind === "ignored fragment") writeFileSync(join(root, ".changes/untracked.md"), "Ignored\n");
      if (kind === "untracked changelog") git("rm", "--cached", "CHANGELOG.md");
      const files = ["CHANGELOG.md", ...readdirSync(join(root, ".changes")).map((file) => `.changes/${file}`)];
      const before = files.map((file) => readFileSync(join(root, file)));
      const result = command(assemble);
      assert.notEqual(result.status, 0, kind);
      assert.match(result.stderr, /Commit .*before assembling/, kind);
      assert.deepEqual(
        files.map((file) => readFileSync(join(root, file))),
        before,
        kind,
      );
    });
  }
});
