// Node-only: runs a fake deadbolt executable as a child process.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkSecretSource } from "../src/credentials.js";
import { deadboltSource, type DeadboltSourceOptions } from "../src/deadbolt.js";
import { admitReference, assertSecretSources, SecretSourceError } from "../src/secret-source.js";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-deadbolt.mjs");
const VALUE = "sk_live_fake_0123456789";
const REFERENCE = "deadbolt://agents/crm/credential";
const CANARY = "STDERR-CANARY-7f3a";
const AGENTS_ID = `0a${"1".repeat(62)}`;
const PRIVATE_ID = `cafe${"2".repeat(60)}`;
const VAULTS = [
  { id: AGENTS_ID, name: "agents" },
  { id: PRIVATE_ID, name: "private" },
];
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const STATUS = ["--passphrase-stdin", "debug", "daemon", "status", "--json"];
const readOf = (id: string, rest: string) => [
  "--passphrase-stdin",
  "read",
  "-n",
  "--",
  `deadbolt://${id.toUpperCase()}/${rest}`,
];
const homes: string[] = [];

type FakeVault = { id: string; name: string; error?: string };
type StatusOutcome =
  | "ok"
  | "locked"
  | "hang"
  | "garbled"
  | "stopped"
  | "other-build"
  | number
  | { vaults: FakeVault[] };
type Entry =
  | string
  | {
      hang?: true;
      bytes?: number;
      raw?: number[];
      exit?: number;
      kind?: "otp";
      digits?: number;
      several?: number;
      empty?: true;
    };
type Store = {
  locked?: boolean | "read";
  quickUnlock?: boolean;
  refuse?: boolean;
  daemon?: false;
  status?: StatusOutcome | StatusOutcome[];
  vaults?: FakeVault[];
  readVaults?: FakeVault[];
  items?: Record<string, Entry>;
};
type Call = { argv: string[]; env: Record<string, string>; stdinBytes: number };

function fakeStore(store: Store, options: Partial<DeadboltSourceOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "connecta-deadbolt-"));
  homes.push(home);
  writeFileSync(
    join(home, "store.json"),
    JSON.stringify({
      stderr: CANARY,
      vaults: VAULTS,
      ...store,
      items: { "agents/crm/credential": VALUE, "agents/slow/credential": { hang: true }, ...store.items },
    }),
  );
  const source = deadboltSource({
    id: "deadbolt",
    allow: ["agents"],
    fields: ["credential", "api token"],
    command: FAKE,
    env: { PATH, HOME: home, DEADBOLT_HOME: home },
    ...options,
  });
  const calls = (): Call[] =>
    existsSync(join(home, "calls.jsonl"))
      ? readFileSync(join(home, "calls.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Call)
      : [];
  const reads = () => calls().filter((call) => call.argv.includes("read"));
  const unlocks = () => existsSync(join(home, "unlocks.jsonl"));
  const pids = () => JSON.parse(readFileSync(join(home, "pids.json"), "utf8")) as { child: number; grandchild: number };
  return { home, source, calls, reads, unlocks, pids };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function failureOf(promise: Promise<unknown>): Promise<SecretSourceError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(SecretSourceError);
  const failure = error as SecretSourceError;
  expect(failure.message).not.toContain(CANARY);
  expect(failure.message).not.toContain("agents/");
  return failure;
}

const live = () => ({ signal: new AbortController().signal });

beforeAll(() => {
  chmodSync(FAKE, 0o755);
});

afterEach(() => {
  for (const home of homes.splice(0)) {
    if (existsSync(join(home, "pids.json"))) {
      const { child, grandchild } = JSON.parse(readFileSync(join(home, "pids.json"), "utf8")) as Record<string, number>;
      for (const pid of [child!, grandchild!]) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    rmSync(home, { recursive: true, force: true });
  }
});

describe("deadboltSource", { timeout: 30_000 }, () => {
  it("passes the secret source conformance suite against a fake CLI", async () => {
    const { source } = fakeStore({});
    await expect(
      checkSecretSource(source, {
        resolves: { reference: REFERENCE, value: VALUE },
        missing: "deadbolt://agents/absent/credential",
        invalid: "op://agents/crm/credential",
        outside: "deadbolt://private/crm/credential",
        hangs: "deadbolt://agents/slow/credential",
      }),
    ).resolves.toBeUndefined();
    expect(() => assertSecretSources([source])).not.toThrow();
  });

  it("runs read with an argument list naming the vault by its uppercase full id, stdin closed", async () => {
    const reference = "deadbolt://agents/CRM production key/api token";
    const { source, calls } = fakeStore({ items: { "agents/CRM production key/api token": VALUE } });
    await expect(source.resolve(reference, live())).resolves.toBe(VALUE);
    expect(calls().map((call) => call.argv)).toEqual([
      STATUS,
      readOf(AGENTS_ID, "CRM production key/api token"),
      STATUS,
    ]);
    expect(calls().every((call) => call.stdinBytes === 0)).toBe(true);
  });

  it("gives the CLI a minimal environment with the UI off and no passphrase", async () => {
    const { home, calls } = fakeStore({});
    const passed = deadboltSource({
      id: "deadbolt",
      allow: ["agents"],
      fields: ["credential"],
      command: FAKE,
      env: {
        PATH,
        HOME: "/home/alice",
        DEADBOLT_HOME: home,
        XDG_RUNTIME_DIR: "/run/user/1000",
        DEADBOLT_PASSPHRASE: "never-passed-on",
        DEADBOLT_NO_UI: "0",
        SSH_CONNECTION: "203.0.113.1 50000 203.0.113.2 22",
        CONNECTA_CREDENTIAL_KEY: "never-passed-on",
        NODE_OPTIONS: "--require=/nonexistent.js",
      },
    });
    await expect(passed.resolve(REFERENCE, live())).resolves.toBe(VALUE);
    for (const call of calls()) {
      expect(call.env).toEqual({
        PATH,
        HOME: "/home/alice",
        DEADBOLT_HOME: home,
        XDG_RUNTIME_DIR: "/run/user/1000",
        DEADBOLT_NO_UI: "1",
      });
    }
  });

  it("never lets a status or a read unlock the store, Touch ID included", async () => {
    const { home, source, calls, unlocks } = fakeStore({ locked: "read", quickUnlock: true });
    const bare = spawnSync(FAKE, ["read", "-n", "--", `deadbolt://${AGENTS_ID}/crm/credential`], {
      env: { PATH, HOME: home, DEADBOLT_HOME: home, DEADBOLT_NO_UI: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(bare.status).toBe(0);
    expect(unlocks()).toBe(true);
    rmSync(join(home, "unlocks.jsonl"));
    rmSync(join(home, "calls.jsonl"));
    expect((await failureOf(source.resolve(REFERENCE, live()))).failure).toBe("locked");
    expect(unlocks()).toBe(false);
    expect(calls().length).toBe(2);
    expect(calls().every((call) => call.argv[0] === "--passphrase-stdin")).toBe(true);
  });

  it("kills the CLI and its process group when the call aborts", async () => {
    const { source, pids, home } = fakeStore({});
    const controller = new AbortController();
    const pending = source.resolve("deadbolt://agents/slow/credential", { signal: controller.signal });
    await until(() => existsSync(join(home, "pids.json")));
    const { child, grandchild } = pids();
    expect(alive(child) && alive(grandchild)).toBe(true);
    controller.abort();
    expect((await failureOf(pending)).failure).toBe("unreachable");
    await until(() => !alive(child) && !alive(grandchild));
  });

  it("kills the CLI at its own deadline", async () => {
    const { source, pids, home } = fakeStore({}, { timeoutMs: 2_000 });
    const started = Date.now();
    const pending = source.resolve("deadbolt://agents/slow/credential", live());
    expect((await failureOf(pending)).failure).toBe("unreachable");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(existsSync(join(home, "pids.json"))).toBe(true);
    const { child, grandchild } = pids();
    await until(() => !alive(child) && !alive(grandchild));
  });

  it("starts nothing for a signal that has already aborted", async () => {
    const { source, calls } = fakeStore({});
    const controller = new AbortController();
    controller.abort();
    expect((await failureOf(source.resolve(REFERENCE, { signal: controller.signal }))).failure).toBe("unreachable");
    expect(calls()).toEqual([]);
  });

  it("bounds the value it reads and refuses output that is not text", async () => {
    const { source } = fakeStore({
      items: {
        "agents/large/credential": { bytes: 70_000 },
        "agents/limit/credential": { bytes: 65_536 },
        "agents/binary/credential": { raw: [0xff, 0xfe, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46] },
      },
    });
    expect((await failureOf(source.resolve("deadbolt://agents/large/credential", live()))).failure).toBe("refused");
    await expect(source.resolve("deadbolt://agents/limit/credential", live())).resolves.toHaveLength(65_536);
    expect((await failureOf(source.resolve("deadbolt://agents/binary/credential", live()))).failure).toBe("refused");
  });

  it.each([
    ["a locked store", { locked: true }, REFERENCE, "locked"],
    ["a store that locks before the read (exit 3)", { locked: "read" }, REFERENCE, "locked"],
    ["a refusing daemon (exit 4)", { refuse: true }, REFERENCE, "refused"],
    ["no matching item in an unlocked store", {}, "deadbolt://agents/absent/credential", "not_found"],
    ["no such field on the item", {}, "deadbolt://agents/crm/api token", "not_found"],
    [
      "an ambiguous item in an unlocked store",
      { items: { "agents/twice/credential": { several: 2 } } },
      "deadbolt://agents/twice/credential",
      "not_found",
    ],
    [
      "an empty field",
      { items: { "agents/blank/credential": { empty: true } } },
      "deadbolt://agents/blank/credential",
      "not_found",
    ],
    [
      "a read that fails for another reason while the daemon stays healthy",
      { items: { "agents/flaky/credential": { exit: 1 } } },
      "deadbolt://agents/flaky/credential",
      "unreachable",
    ],
    ["a status that fails before the read", { status: 1 }, REFERENCE, "unreachable"],
    ["a status with an unexpected exit", { status: 2 }, REFERENCE, "unreachable"],
    ["a status that is not JSON", { status: "garbled" }, REFERENCE, "unreachable"],
    ["a daemon of another build", { status: "other-build" }, REFERENCE, "unreachable"],
    [
      "a failed read, then a locked store",
      { status: ["ok", "locked"] },
      "deadbolt://agents/absent/credential",
      "locked",
    ],
    [
      "a failed read, then a failing status",
      { status: ["ok", 1] },
      "deadbolt://agents/absent/credential",
      "unreachable",
    ],
    [
      "a failed read, then garbled status",
      { status: ["ok", "garbled"] },
      "deadbolt://agents/absent/credential",
      "unreachable",
    ],
    [
      "a failed read, then the daemon gone",
      { status: ["ok", "stopped"] },
      "deadbolt://agents/absent/credential",
      "unreachable",
    ],
    [
      "a failed read, then the vault gone",
      { status: ["ok", { vaults: [VAULTS[1]!] }] },
      "deadbolt://agents/absent/credential",
      "not_found",
    ],
    ["a read, then a locked store", { status: ["ok", "locked"] }, REFERENCE, "locked"],
    ["a read, then the daemon gone", { status: ["ok", "stopped"] }, REFERENCE, "unreachable"],
    [
      "an unexpected exit",
      { items: { "agents/odd/credential": { exit: 7 } } },
      "deadbolt://agents/odd/credential",
      "unreachable",
    ],
    [
      "a usage error from an incompatible CLI",
      { items: { "agents/odd/credential": { exit: 2 } } },
      "deadbolt://agents/odd/credential",
      "unreachable",
    ],
  ] as const)("maps %s", async (_, store, reference, failure) => {
    const { source } = fakeStore(store as Store);
    expect((await failureOf(source.resolve(reference, live()))).failure).toBe(failure);
  });

  it("probes the daemon passively before and after every read, never asking it for a value", async () => {
    const { source, calls } = fakeStore({});
    await failureOf(source.resolve("deadbolt://agents/absent/credential", live()));
    expect(calls().map((call) => call.argv)).toEqual([STATUS, readOf(AGENTS_ID, "absent/credential"), STATUS]);
  });

  it("never starts a daemon that is not running", async () => {
    const { source, reads, home } = fakeStore({ daemon: false });
    const failure = await failureOf(source.resolve(REFERENCE, live()));
    expect(failure.failure).toBe("unreachable");
    expect(failure.message).toBe("Deadbolt is not running on this host");
    expect(reads()).toEqual([]);
    expect(existsSync(join(home, "started"))).toBe(false);
  });

  it("kills a status that never answers at the deadline", async () => {
    const { source, pids, home, reads } = fakeStore({ status: "hang" }, { timeoutMs: 1_000 });
    expect((await failureOf(source.resolve(REFERENCE, live()))).failure).toBe("unreachable");
    expect(reads()).toEqual([]);
    expect(existsSync(join(home, "pids.json"))).toBe(true);
    const { child, grandchild } = pids();
    await until(() => !alive(child) && !alive(grandchild));
  });

  it("reports a missing executable as unreachable", async () => {
    const { source } = fakeStore({}, { command: join(tmpdir(), "connecta-no-such-deadbolt") });
    expect((await failureOf(source.resolve(REFERENCE, live()))).failure).toBe("unreachable");
  });

  it("selects the vault by exact name, never by a prefix of another vault's id", async () => {
    const { source, reads } = fakeStore(
      { items: { "private/crm/credential": "sk_private_0123456789" } },
      { allow: ["agents", "cafe"] },
    );
    expect(source.check("deadbolt://cafe/crm/credential").ok).toBe(true);
    expect((await failureOf(source.resolve("deadbolt://cafe/crm/credential", live()))).failure).toBe("not_found");
    expect(reads()).toEqual([]);

    for (const vaults of [
      [VAULTS[0]!, { id: `0b${"3".repeat(62)}`, name: "agents" }],
      [VAULTS[0]!, { id: `0c${"4".repeat(62)}`, name: AGENTS_ID }],
    ]) {
      const odd = fakeStore({ vaults });
      expect((await failureOf(odd.source.resolve(REFERENCE, live()))).failure).toBe("refused");
      expect(odd.reads()).toEqual([]);
    }
  });

  it("selects by id when the allow list names the vault by id, and refuses an id another vault takes as its name", async () => {
    const byId = fakeStore({}, { allow: [PRIVATE_ID] });
    const reference = `deadbolt://${PRIVATE_ID}/crm/credential`;
    const items = { "private/crm/credential": "sk_private_0123456789", [`${PRIVATE_ID}/crm/credential`]: "sk_wrong_0" };
    const clean = fakeStore({ items }, { allow: [PRIVATE_ID] });
    await expect(clean.source.resolve(reference, live())).resolves.toBe("sk_private_0123456789");
    expect(clean.reads().map((call) => call.argv)).toEqual([readOf(PRIVATE_ID, "crm/credential")]);
    expect((await failureOf(byId.source.resolve(reference, live()))).failure).toBe("not_found");

    const squatter = { id: `0d${"5".repeat(62)}`, name: PRIVATE_ID };
    const taken = fakeStore({ items, vaults: [...VAULTS, squatter] }, { allow: [PRIVATE_ID, "private"] });
    expect((await failureOf(taken.source.resolve(reference, live()))).failure).toBe("refused");
    expect((await failureOf(taken.source.resolve("deadbolt://private/crm/credential", live()))).failure).toBe(
      "refused",
    );
    expect(taken.reads()).toEqual([]);

    const unloaded = fakeStore({ vaults: [...VAULTS, { id: `0e${"6".repeat(62)}`, name: "lost", error: "gone" }] });
    await expect(unloaded.source.resolve(REFERENCE, live())).resolves.toBe(VALUE);
    const broken = fakeStore(
      { vaults: [{ ...VAULTS[1]!, error: "history unreadable" }] },
      { allow: [PRIVATE_ID, "private"] },
    );
    expect((await failureOf(broken.source.resolve(reference, live()))).failure).toBe("unreachable");
    expect((await failureOf(broken.source.resolve("deadbolt://private/crm/credential", live()))).failure).toBe(
      "not_found",
    );
    expect(broken.reads()).toEqual([]);
  });

  it("reads through a selector no vault name can take, and refuses a value when the vaults change meanwhile", async () => {
    const squatter = { id: `0d${"5".repeat(62)}`, name: AGENTS_ID };
    const items = { [`${AGENTS_ID}/crm/credential`]: "sk_squatter_0123456789" };
    const race = fakeStore({
      items,
      readVaults: [...VAULTS, squatter],
      status: ["ok", { vaults: [...VAULTS, squatter] }],
    });
    const env = { PATH, HOME: race.home, DEADBOLT_HOME: race.home, DEADBOLT_NO_UI: "1" };
    const direct = (id: string) =>
      spawnSync(FAKE, ["read", "-n", "--", `deadbolt://${id}/crm/credential`], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      }).stdout.toString();
    expect(direct(AGENTS_ID)).toBe("sk_squatter_0123456789");
    expect(direct(AGENTS_ID.toUpperCase())).toBe(VALUE);
    rmSync(join(race.home, "calls.jsonl"));
    expect((await failureOf(race.source.resolve(REFERENCE, live()))).failure).toBe("refused");
    expect(race.reads().map((call) => call.argv)).toEqual([readOf(AGENTS_ID, "crm/credential")]);

    const renamed = fakeStore({
      status: [
        "ok",
        {
          vaults: [
            { ...VAULTS[0]!, name: "retired" },
            { id: `0f${"7".repeat(62)}`, name: "agents" },
          ],
        },
      ],
    });
    expect((await failureOf(renamed.source.resolve(REFERENCE, live()))).failure).toBe("refused");
  });

  it("refuses a value with the shape of a one-time password code, whatever its field is called", async () => {
    const { source } = fakeStore({
      items: {
        "agents/github/credential": { kind: "otp" },
        "agents/bank/credential": { kind: "otp", digits: 8 },
        "agents/pin/credential": "1234567",
        "agents/long/credential": "123456789",
        "agents/short/credential": "12345",
      },
    });
    for (const item of ["github", "bank", "pin"]) {
      const failure = await failureOf(source.resolve(`deadbolt://agents/${item}/credential`, live()));
      expect(failure.failure, item).toBe("refused");
    }
    await expect(source.resolve("deadbolt://agents/long/credential", live())).resolves.toBe("123456789");
    await expect(source.resolve("deadbolt://agents/short/credential", live())).resolves.toBe("12345");
  });

  it("reads only the fields the operator named, whatever kind Deadbolt gives them", async () => {
    const { source, calls } = fakeStore({ items: { "agents/github/code": { kind: "otp" } } });
    for (const field of ["code", "otp", "OTP", "totp", "TOTP", "Credential"]) {
      const reference = `deadbolt://agents/github/${field}`;
      expect(source.check(reference).ok, reference).toBe(false);
      expect(admitReference(source, reference)).toBe("invalid");
      expect((await failureOf(source.resolve(reference, live()))).failure).toBe("refused");
    }
    expect(calls()).toEqual([]);
    const base = { id: "deadbolt", allow: ["agents"], command: FAKE, env: { PATH } };
    for (const fields of [undefined, [], ["otp"], ["TOTP"], [" credential"], ["a/b"], [1]]) {
      expect(() => deadboltSource({ ...base, fields: fields as string[] }), JSON.stringify(fields)).toThrow(
        /deadboltSource fields/,
      );
    }
  });

  it("refuses whitespace and invisible characters Deadbolt would trim or read differently", async () => {
    const { source, calls } = fakeStore({ items: { "agents/github/otp": { kind: "otp" } } });
    for (const reference of [
      "deadbolt://agents/github/credential\u0085",
      "deadbolt://agents/github/credential\u00a0",
      "deadbolt://agents/github/credential\u3000",
      "deadbolt://agents/github/credential\u2028",
      "deadbolt://agents/github/credential\ufeff",
      "deadbolt://agents\u200b/github/credential",
      "deadbolt://agents/git\u00a0hub/credential",
      "deadbolt://agents/github/otp\u0085",
    ]) {
      expect(source.check(reference).ok, JSON.stringify(reference)).toBe(false);
      expect((await failureOf(source.resolve(reference, live()))).failure).toBe("refused");
    }
    expect(calls()).toEqual([]);
  });

  it("requires the vault in every reference and never reads the default vault", async () => {
    const { source, calls } = fakeStore({ items: { "crm/credential": VALUE } });
    for (const reference of [
      "deadbolt://crm/credential",
      "deadbolt://agents/crm/credential/extra",
      "deadbolt:///crm/credential",
      "deadbolt://agents//credential",
      "deadbolt://agents/crm/",
      "deadbolt:// agents/crm/credential",
      "deadbolt://agents/crm /credential",
      "deadbolt://agents/crm%2Fprod/credential",
      "deadbolt://agents/crm\tprod/credential",
      "deadbolt:agents/crm/credential",
    ]) {
      expect(source.check(reference).ok, reference).toBe(false);
      expect((await failureOf(source.resolve(reference, live()))).failure, reference).toBe("refused");
    }
    expect(source.check(REFERENCE)).toEqual({ ok: true, vault: "agents" });
    expect(calls()).toEqual([]);
  });

  it("refuses a reference outside its allow list even when called directly", async () => {
    const { source, calls } = fakeStore({ items: { "private/crm/credential": VALUE } });
    expect(admitReference(source, "deadbolt://private/crm/credential")).toBe("outside_allowlist");
    expect((await failureOf(source.resolve("deadbolt://private/crm/credential", live()))).failure).toBe("refused");
    const scoped = fakeStore({ items: { "agents/tickets/credential": VALUE } }, { allow: ["deadbolt://agents/crm/"] });
    await expect(scoped.source.resolve(REFERENCE, live())).resolves.toBe(VALUE);
    expect((await failureOf(scoped.source.resolve("deadbolt://agents/tickets/credential", live()))).failure).toBe(
      "refused",
    );
    expect(calls()).toEqual([]);
  });

  it("refuses an allow list, fields or env that leave the source unbounded at construction", () => {
    const base = { id: "deadbolt", command: FAKE, fields: ["credential"], env: { PATH } };
    for (const allow of [
      [],
      ["deadbolt://"],
      ["deadbolt:///"],
      ["agents/crm"],
      [" agents"],
      ["op://agents/"],
      ["a%2Fb"],
      ["deadbolt://agents/crm/credential/"],
      ["deadbolt://agents/beef/"],
      ["deadbolt://agents/C0FFEE/"],
    ]) {
      expect(() => deadboltSource({ ...base, allow }), JSON.stringify(allow)).toThrow(/deadboltSource allow/);
    }
    expect(() => deadboltSource({ ...base, allow: ["agents"], timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => deadboltSource({ ...base, allow: ["agents"], command: " " })).toThrow(/command/);
    expect(() =>
      deadboltSource({ ...base, allow: ["agents"], env: undefined as unknown as Record<string, string> }),
    ).toThrow(/env/);
    const source = deadboltSource({ ...base, allow: ["agents", "deadbolt://shared/crm/", "deadbolt://shared/bee/"] });
    expect(source).toMatchObject({ id: "deadbolt", title: "Deadbolt", scheme: "deadbolt", timeoutMs: 10_000 });
  });
});
