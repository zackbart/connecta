// Node-only: spawns the documentation check against filesystem fixtures.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const checker = fileURLToPath(new URL("../scripts/check-doc-links.mjs", import.meta.url));
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function check(files: Record<string, string>, budget: unknown) {
  const root = await mkdtemp(join(tmpdir(), "connecta-doc-budget-"));
  roots.push(root);
  for (const [path, content] of Object.entries({ ...files, "scripts/doc-budget.json": JSON.stringify(budget) })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, [checker, "--root", root, "--skip-structure"], {
    encoding: "utf8",
  });
  return { status, output: stdout + stderr };
}

const budget = { defaultCeiling: 20, exempt: ["CHANGELOG.md"], ceilings: { "AGENTS.md": 10 } };

describe("documentation byte budget", () => {
  it("passes files within their ceilings and exempt files at any size", async () => {
    const result = await check(
      { "AGENTS.md": "a".repeat(10), "notes.md": "b".repeat(20), "CHANGELOG.md": "c".repeat(99) },
      budget,
    );
    expect(result).toMatchObject({ status: 0, output: expect.stringContaining("within budget") });
  });

  it("names the size, ceiling, overage and fix for a budgeted file over its ceiling", async () => {
    const result = await check({ "AGENTS.md": "a".repeat(13), "CHANGELOG.md": "" }, budget);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      "AGENTS.md:1: 13 B is over its 10 B ceiling in scripts/doc-budget.json by 3 B. Cut or move text:",
    );
    expect(result.output).toContain("Raise a ceiling only in a PR whose description says");
  });

  it("holds an unbudgeted file to the default ceiling", async () => {
    const result = await check({ "AGENTS.md": "a", "CHANGELOG.md": "", "guides/new.md": "b".repeat(25) }, budget);
    expect(result.status).toBe(1);
    expect(result.output).toContain("guides/new.md:1: 25 B is over the default 20 B ceiling");
  });

  it("fails a budget entry whose file is gone", async () => {
    const result = await check(
      { "AGENTS.md": "a", "CHANGELOG.md": "" },
      {
        ...budget,
        ceilings: { ...budget.ceilings, "documentation/gone.md": 100 },
      },
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain('scripts/doc-budget.json:1: entry "documentation/gone.md" names no Markdown file');
  });
});

describe("changelog fragment links", () => {
  const guide = "# Guide\n\n## Agent tokens\n";
  const fragment = (target: string) => `---\ntype: fixed\n---\n\nSee [tokens](${target}).\n`;
  const loose = { defaultCeiling: 1000, exempt: ["CHANGELOG.md"], ceilings: {} };

  it("resolves a fragment's links from the repository root, where CHANGELOG.md lives", async () => {
    const result = await check(
      {
        "CHANGELOG.md": "",
        "documentation/auth.md": guide,
        ".changes/tokens.md": fragment("documentation/auth.md#agent-tokens"),
        "guides/notes.md": "See [tokens](../documentation/auth.md#agent-tokens).\n",
      },
      loose,
    );
    expect(result).toMatchObject({ status: 0, output: expect.stringContaining("documentation check passed") });
  });

  it.each([
    ["../documentation/auth.md#agent-tokens", 'missing local target "../documentation/auth.md#agent-tokens"'],
    ["documentation/auth.md#agent-token", 'missing fragment "#agent-token" in "documentation/auth.md"'],
    ["other.md", 'missing local target "other.md"'],
  ])("fails a fragment link to %s", async (target, message) => {
    const result = await check(
      {
        "CHANGELOG.md": "",
        "documentation/auth.md": guide,
        ".changes/other.md": fragment("documentation/auth.md"),
        ".changes/tokens.md": fragment(target),
      },
      loose,
    );
    expect(result.status).toBe(1);
    expect(result.output).toContain(`.changes/tokens.md:5: ${message}`);
  });
});
