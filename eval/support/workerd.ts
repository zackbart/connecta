/**
 * Bounded child processes for the workerd targets: `wrangler dev` with the
 * Worker example's own compatibility date, flags and bindings, in its own
 * process group. Every group still running when the harness exits, or when it
 * receives SIGINT/SIGTERM, is killed, so no workerd outlives the run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_readRawConfig } from "wrangler";
import { createHash } from "node:crypto";
import { retryBind } from "./serve.js";
import { freezeWorkerGraph, type WorkerGraph } from "./worker-graph.js";
import { ROOT } from "./meta.js";

/**
 * Process groups by leader pid. A group stays tracked until no live member
 * remains, whatever the leader did: wrangler's launcher can exit or crash
 * while its CLI and workerd processes keep running in the same group.
 */
const groups = new Set<number>();

/** Live (non-zombie) members of a process group; `kill(-pgid, 0)` where /proc is absent. */
export async function groupMembers(pgid: number): Promise<number[]> {
  try {
    const members: number[] = [];
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = await readFile(`/proc/${entry}/stat`, "utf8");
      } catch {
        continue; // exited while scanning
      }
      // Fields after the parenthesised command: state, ppid, pgrp.
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === pgid && state !== "Z") members.push(Number(entry));
    }
    return members;
  } catch {
    try {
      process.kill(-pgid, 0);
      return [pgid];
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM" ? [pgid] : [];
    }
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // no member left to signal
  }
}

async function settle(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!(await groupMembers(pgid)).length) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

/** SIGTERM, then SIGKILL after 5 s; tracking ends only when the group is empty. */
async function stopGroup(pgid: number): Promise<void> {
  if (!groups.has(pgid)) return;
  signalGroup(pgid, "SIGTERM");
  if (!(await settle(pgid, 5_000))) {
    signalGroup(pgid, "SIGKILL");
    if (!(await settle(pgid, 5_000))) throw new Error(`Process group ${pgid} survived SIGKILL`);
  }
  groups.delete(pgid);
}

let guarded = false;
function guardExit() {
  if (guarded) return;
  guarded = true;
  // Synchronous last resort; an orderly stop has already emptied the set.
  process.once("exit", killAllProcesses);
}

/** Kill every tracked group now; for a second interrupt that cannot wait for an orderly stop. */
export function killAllProcesses() {
  for (const pgid of groups) signalGroup(pgid, "SIGKILL");
}

/** For harnesses with no orderly interrupt of their own: kill every group, then exit. */
export function killChildrenOnSignal() {
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      killAllProcesses();
      process.exit(130);
    });
}

export function startProcess(command: string, argv: string[], options: { cwd: string; env?: Record<string, string> }) {
  guardExit();
  const child = spawn(command, argv, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  if (child.pid !== undefined) groups.add(child.pid);
  let output = "";
  // Everything the process printed, up to 4 MB, for leak controls.
  let transcript = "";
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-8_000);
    if (transcript.length < 4_000_000) transcript += String(chunk);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  return { child, output: () => output, transcript: () => transcript };
}

/** Stop the child's whole process group, including members that outlived it. */
export async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined) await stopGroup(child.pid);
}

/** Stop every tracked group, for a harness that is about to exit. */
export async function stopAllProcesses(): Promise<void> {
  await Promise.all([...groups].map(stopGroup));
}

/**
 * Wrangler's own Node process may not reach the network: no update check, no
 * metrics, and a preload that refuses every non-loopback TCP/TLS connect.
 */
const wranglerRequire = createRequire(createRequire(import.meta.url).resolve("wrangler"));
const miniflareRequire = createRequire(wranglerRequire.resolve("miniflare"));
const nativeWorkerd = (miniflareRequire("workerd") as { default: string }).default;

export const WRANGLER_ENV = {
  MINIFLARE_WORKERD_PATH: join(ROOT, "eval", "support", "workerd-landlock.py"),
  EVAL_NATIVE_WORKERD: nativeWorkerd,
  EVAL_NETWORK_OWNER_PID: String(process.pid),
  WRANGLER_SEND_METRICS: "false",
  // The startup banner is the update check's unconditional trigger.
  WRANGLER_HIDE_BANNER: "true",
  CI: "1",
  NODE_OPTIONS: [
    process.env.NODE_OPTIONS,
    `--require ${JSON.stringify(join(ROOT, "eval", "support", "egress-guard.cjs"))}`,
  ]
    .filter(Boolean)
    .join(" "),
};

export async function waitForHealth(origin: string, child: ChildProcess, output: () => string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (/EADDRINUSE|address already in use/i.test(output())) throw new Error(`Startup bind collision:\n${output()}`);
    if (child.exitCode !== null) throw new Error(`process exited before /health was ready:\n${output().slice(-4_000)}`);
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1_000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // still starting
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  throw new Error(`/health not ready within ${timeoutMs}ms:\n${output().slice(-4_000)}`);
}

/** Where `wranglerDev` points WRANGLER_LOG_PATH for one trial. */
export function logDir(persist: string): string {
  return join(persist, "logs");
}

export interface WranglerDev {
  origin: string;
  /** Local D1 and wrangler's bundle scratch; removed by close(). */
  persist: string;
  /** The frozen graph this boot serves, verified against its bytes on disk. */
  servedGraph(): Promise<string | undefined>;
  process(): ReturnType<typeof startProcess>;
  /** Everything each wrangler process of this trial printed, restarts included. */
  transcripts(): string[];
  /** Stop and boot a fresh workerd process over the same persisted state. */
  restart(): Promise<void>;
  /** Stop workerd only; state stays for inspection until close(). */
  stop(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Boot `main` under `wrangler dev` and wait for /health, with the Worker example's compatibility
 * date, flags, D1 and Worker Loader bindings. `vars` go into the generated
 * config, so large or multi-line values need no shell quoting.
 */
export async function wranglerDev(options: {
  name: string;
  main: string;
  vars?: Record<string, string>;
  /**
   * Values wrangler must never print or log: written to `.dev.vars` beside the
   * config (mode 0600), which wrangler binds as secrets shown "(hidden)".
   * Each value must be a single line.
   */
  secrets?: Record<string, string>;
  /** Extra `--var NAME:value` pairs, for values that must stay out of the config file. */
  cliVars?: string[];
  /** Pass `PUBLIC_URL:<origin>` on the command line, as the smoke always has. */
  publicUrlVar?: boolean;
  bootMs?: number;
  /**
   * Serve a pre-built snapshot of `main`'s module graph, with Wrangler's bundling
   * and watch off, so a source edit in this checkout cannot reload the Worker.
   * Agent trials need it; smokes leave it off so they exercise Wrangler's bundler.
   */
  freeze?: boolean;
  /** Serve this batch's graph rather than bundling `main` again for this boot. */
  graph?: WorkerGraph;
}): Promise<WranglerDev> {
  const persist = await mkdtemp(join(tmpdir(), `${options.name}-`));
  const { rawConfig: example } = experimental_readRawConfig({
    config: join(ROOT, "examples", "worker", "wrangler.jsonc"),
  });
  const config = join(persist, "wrangler.json");
  if (options.secrets) {
    const lines = Object.entries(options.secrets).map(([name, value]) => {
      if (/[\r\n]/.test(value)) throw new Error(`Secret ${name} must be a single line`);
      return `${name}=${value}\n`;
    });
    await writeFile(join(persist, ".dev.vars"), lines.join(""), { mode: 0o600 });
  }
  let port = 0;
  let inspector = 0;
  let proxyPort = 0;
  let origin = "";
  const held = new Set<number>();
  const draw = async () => {
    const chosen = await unclaimedPort();
    held.add(chosen);
    return chosen;
  };
  const releasePort = async (chosen: number) => {
    if (held.delete(chosen)) await releasePortClaim(chosen);
  };
  const chooseInternalPorts = async () => {
    await Promise.all([releasePort(inspector), releasePort(proxyPort)]);
    // Concurrent workerd processes must not share the default devtools port.
    // Landlock computes its allowlist before workerd starts. Keep explicit ports
    // for inspector/proxy callbacks; retryBind retries the whole startup if a
    // competing process claims a selected port before Wrangler binds it.
    inspector = await draw();
    proxyPort = await draw();
  };
  const choosePorts = async () => {
    await releasePort(port);
    port = await draw();
    await chooseInternalPorts();
    origin = `http://127.0.0.1:${port}`;
  };
  const snapshot = join(persist, "snapshot", "worker.mjs");
  const freeze = options.freeze || options.graph !== undefined;
  let graph: WorkerGraph | undefined;
  if (freeze) {
    try {
      graph = options.graph ?? (await freezeWorkerGraph(options.main));
      await mkdir(join(persist, "snapshot"), { recursive: true });
      await writeFile(snapshot, graph.bundle);
    } catch (error) {
      await rm(persist, { recursive: true, force: true });
      throw error;
    }
  }
  await writeFile(
    config,
    JSON.stringify({
      name: options.name,
      main: freeze ? snapshot : options.main,
      ...(freeze ? { no_bundle: true } : {}),
      compatibility_date: example.compatibility_date,
      compatibility_flags: example.compatibility_flags,
      d1_databases: example.d1_databases,
      worker_loaders: example.worker_loaders,
      ...(options.vars ? { vars: options.vars } : {}),
    }),
  );
  const boot = () =>
    startProcess(
      join(ROOT, "node_modules", ".bin", "wrangler"),
      [
        "dev",
        "--config",
        config,
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--inspector-port",
        String(inspector),
        "--persist-to",
        persist,
        "--show-interactive-dev-session=false",
        ...[...(options.publicUrlVar ? [`PUBLIC_URL:${origin}`] : []), ...(options.cliVars ?? [])].flatMap(
          (variable) => ["--var", variable],
        ),
      ],
      // wrangler's debug log stays in this trial's directory and is removed with it.
      {
        cwd: ROOT,
        env: { ...WRANGLER_ENV, EVAL_WORKERD_PROXY_PORT: String(proxyPort), WRANGLER_LOG_PATH: logDir(persist) },
      },
    );
  const bootMs = options.bootMs ?? 90_000;
  let proc: ReturnType<typeof startProcess> | undefined;
  const started: ReturnType<typeof startProcess>[] = [];
  const close = async () => {
    if (proc) await stopProcess(proc.child);
    // wrangler's bundle scratch lands beside the config, inside this directory.
    await rm(persist, { recursive: true, force: true });
    await Promise.all([...held].map(releasePort));
  };
  try {
    await retryBind(async () => {
      await choosePorts();
      started.push((proc = boot()));
      try {
        await waitForHealth(origin, proc.child, proc.output, bootMs);
      } catch (error) {
        await stopProcess(proc.child);
        throw new Error(`${String(error)}\n${proc.output()}`, { cause: error });
      }
    });
  } catch (error) {
    await close();
    throw error;
  }
  let live = proc!;
  return {
    get origin() {
      return origin;
    },
    persist,
    servedGraph: async () => {
      if (!graph) return undefined;
      const bytes = await readFile(snapshot);
      return createHash("sha256").update(bytes).digest("hex") === graph.bundleHash
        ? graph.hash
        : "the served snapshot changed";
    },
    process: () => live,
    transcripts: () => started.map((entry) => entry.transcript()),
    restart: async () => {
      await stopProcess(live.child);
      // A live trial has already served requests: preserve its public origin. Its
      // internal ports have no such constraint, so each attempt draws new ones. A
      // port probe that momentarily holds the public port clears by the next attempt.
      await retryBind(async (attempt) => {
        if (attempt > 1) await new Promise((resolveWait) => setTimeout(resolveWait, attempt * 1_000));
        await chooseInternalPorts();
        live = proc = boot();
        started.push(live);
        try {
          await waitForHealth(origin, live.child, live.output, bootMs);
        } catch (error) {
          await stopProcess(live.child);
          throw new Error(`${String(error)}\n${live.output()}`, { cause: error });
        }
      });
    },
    stop: () => stopProcess(live.child),
    close,
  };
}

/**
 * Above every port the Fetch standard blocks. The highest is 10080: a Worker drawn
 * there is healthy, but fetch refuses it with "bad port", so /health never answers.
 */
export const FIRST_EVAL_PORT = 10_081;

/**
 * Evals in other checkouts draw from the same range, and a restarting Worker's
 * public port is unbound until its new process binds it. Claims keep them from
 * drawing it in that gap. A claim from a dead process is stale; without a usable
 * directory the bind probe and startup retries still apply.
 */
const PORT_CLAIMS = join(homedir(), ".cache", "connecta-eval-ports");

export async function claimPort(port: number, owner = process.pid): Promise<boolean> {
  const path = join(PORT_CLAIMS, String(port));
  try {
    await mkdir(PORT_CLAIMS, { recursive: true });
    for (let tries = 0; tries < 2; tries++) {
      try {
        await writeFile(path, String(owner), { flag: "wx" });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = Number(await readFile(path, "utf8").catch(() => ""));
        if (holder && isAlive(holder)) return false;
        await rm(path, { force: true });
      }
    }
    return false;
  } catch {
    return true;
  }
}

export async function releasePortClaim(port: number): Promise<void> {
  await rm(join(PORT_CLAIMS, String(port)), { force: true }).catch(() => {});
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A free port below the kernel's ephemeral range. wrangler binds seconds after
 * the port is chosen; a port from `freePort()` could meanwhile go to a fake
 * listening on port 0, and this process's health polls would land in that
 * fake's ledger.
 */
async function unclaimedPort(): Promise<number> {
  let floor = 32_768;
  try {
    floor = Number((await readFile("/proc/sys/net/ipv4/ip_local_port_range", "utf8")).trim().split(/\s+/)[0]) || floor;
  } catch {
    // Not Linux: the IANA ephemeral range starts at 49152; stay below the Linux default too.
  }
  for (let tries = 0; tries < 50; tries++) {
    const candidate = FIRST_EVAL_PORT + Math.floor(Math.random() * Math.max(1, floor - FIRST_EVAL_PORT));
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(candidate, "127.0.0.1", () => resolve(true));
    });
    if (bound) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (await claimPort(candidate)) return candidate;
    }
  }
  throw new Error("No unclaimed loopback port below the ephemeral range");
}
