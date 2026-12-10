/**
 * Negative controls for the worker target (#1173 item 0.2): the vendor
 * gateway's credential and loopback refusal, the Worker-side redirect rules,
 * process-group cleanup after a launcher crash, the egress guard on wrangler's
 * own Node processes, and comparator provenance across targets.
 */
import { Server as HttpServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createSocket as createDgramSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { mkdir, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  Server as NetServer,
  connect as connectNet,
  createServer as createNetServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { URL } from "node:url";
import { playReference } from "../agent/reference.js";
import { gradeTask } from "./grading.js";
import { crossTarget, compare } from "../compare.js";
import { connectionLost, stopsBatch, trialInfraFailure, WORKER_RELOADED } from "../agent/infra.js";
import { batchFailures } from "../agent/verdict.js";
import { claimPairGraph, freezeWorkerGraph, refuseMislabelledGraph } from "../support/worker-graph.js";
import { startVendorGateway, startWorkerDeployment } from "../deploy/worker.js";
import { GATEWAY_ERROR_HEADER, GATEWAY_TOKEN_HEADER, VENDOR_URL_HEADER, viaGateway } from "../deploy/gateway-fetch.js";
import { fakeTransportState, routeFakeVendor } from "../fakes/transport.js";
import type { AgentResultFile } from "../report/summary.js";
import { flags, ROOT, runProtocol } from "../support/meta.js";
import { evalConfig } from "../deploy/compose.js";
import { withD1Latency } from "../deploy/d1-latency.js";
import { isInjected, NO_INJECTION, parseInjection, type Injection } from "../fakes/injection.js";
import { World, type WorldOptions } from "../fakes/world.js";
import { servedDelayStats, serveFetch, retryBind } from "../support/serve.js";
import {
  claimPort,
  FIRST_EVAL_PORT,
  groupMembers,
  killAllProcesses,
  releasePortClaim,
  stopAllProcesses,
  WRANGLER_ENV,
  wranglerDev,
} from "../support/workerd.js";
import { ACTIVE_TASKS } from "./index.js";
import { PROVIDER_EVALS } from "./providers.generated.js";

function refused(action: () => unknown, message: string): void {
  try {
    action();
  } catch {
    return;
  }
  throw new Error(message);
}

async function rejects(action: () => Promise<unknown>, pattern: RegExp, message: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (pattern.test(String(error instanceof Error ? error.message : error))) return;
    throw new Error(`${message}: ${String(error)}`, { cause: error });
  }
  throw new Error(message);
}

/** Only the trial's Worker may use the gateway, and never to reach a local service. */
export async function gatewayControls() {
  const seen: Headers[] = [];
  const local = await serveFetch(async (request) => {
    seen.push(request.headers);
    return new Response("local service");
  });
  const release = routeFakeVendor({
    hosts: ["api.stripe.com"],
    owns: (credential) => credential === "sk_test_gateway_control",
    target: local.url,
  });
  const gateway = await startVendorGateway();
  try {
    const send = (headers: Record<string, string>) => fetch(gateway.url, { headers, redirect: "manual" });
    for (const [label, headers] of [
      ["no credential", { [VENDOR_URL_HEADER]: `${local.url}/` }],
      ["a wrong credential", { [VENDOR_URL_HEADER]: `${local.url}/`, [GATEWAY_TOKEN_HEADER]: "guess" }],
    ] as const) {
      const response = await send(headers);
      if (response.status !== 403 || !response.headers.get(GATEWAY_ERROR_HEADER))
        throw new Error(`Gateway admitted a request with ${label}: HTTP ${response.status}`);
    }
    for (const target of [
      `${local.url}/`,
      local.url.replace("127.0.0.1", "localhost"),
      local.url.replace("127.0.0.1", "127.0.0.2"),
      local.url.replace("127.0.0.1", "[::1]"),
      local.url.replace("127.0.0.1", "[::ffff:127.0.0.1]"),
      "file:///etc/passwd",
    ]) {
      const response = await send({ [VENDOR_URL_HEADER]: target, [GATEWAY_TOKEN_HEADER]: gateway.token });
      if (response.status !== 403) throw new Error(`Gateway forwarded to ${target}: HTTP ${response.status}`);
    }
    const unknown = await send({ [VENDOR_URL_HEADER]: "https://example.com/", [GATEWAY_TOKEN_HEADER]: gateway.token });
    if (unknown.status !== 502 || !/Eval refused/.test(await unknown.text()))
      throw new Error("Gateway reached a host the fake transport does not own");
    if (seen.length) throw new Error("A refused gateway request reached the local service");
    const routed = await send({
      [VENDOR_URL_HEADER]: "https://api.stripe.com/v1/balance",
      [GATEWAY_TOKEN_HEADER]: gateway.token,
      Authorization: "Bearer sk_test_gateway_control",
    });
    if (routed.status !== 200 || seen.length !== 1) throw new Error("Gateway did not route an owned vendor credential");
    if (seen[0]!.has(GATEWAY_TOKEN_HEADER) || seen[0]!.has(VENDOR_URL_HEADER))
      throw new Error("Gateway forwarded its own credential or routing header");
  } finally {
    await gateway.close();
    release();
    await local.close();
  }
}

/** The Worker's wrapper follows redirects under the fake transport's rules. */
export async function gatewayRedirectControls() {
  const GATEWAY = "http://127.0.0.1:1/gateway";
  const calls: { url: string; method: string; headers: Headers; hasBody: boolean }[] = [];
  let script: (url: URL, hop: number) => Response = () => new Response("ok");
  const native = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const url = String(input) === GATEWAY ? new URL(headers.get(VENDOR_URL_HEADER)!) : new URL(String(input));
    calls.push({ url: String(input), method: init?.method ?? "GET", headers, hasBody: init?.body != null });
    if (init?.redirect !== "manual") throw new Error("Wrapper dispatched a hop without redirect: manual");
    return script(url, calls.length);
  }) as typeof fetch;
  const wrapped = viaGateway(native, GATEWAY, "trial-token");
  const sensitive = { Authorization: "Bearer sk_secret", Cookie: "session=1", "Proxy-Authorization": "Basic x" };
  const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } });
  const run = async (
    steps: ((url: URL) => Response)[],
    init: RequestInit = {},
    input = "https://api.stripe.com/v1/a",
  ) => {
    calls.length = 0;
    script = (url, hop) => steps[Math.min(hop, steps.length) - 1]!(url);
    return wrapped(input, { headers: sensitive, ...init });
  };

  // Cross-origin hop onto another loopback service: no credential follows.
  await run([() => redirect(302, "http://127.0.0.1:9/other"), () => new Response("ok")]);
  const crossed = calls[1]!;
  if (crossed.url !== "http://127.0.0.1:9/other") throw new Error("Wrapper sent a loopback hop to the gateway");
  for (const name of ["authorization", "cookie", "proxy-authorization", GATEWAY_TOKEN_HEADER])
    if (crossed.headers.has(name)) throw new Error(`Cross-origin redirect kept ${name}`);
  if (calls[0]!.headers.get(GATEWAY_TOKEN_HEADER) !== "trial-token")
    throw new Error("Gateway hop did not carry the trial credential");

  // A stripped header stays stripped on a later hop back to the first origin.
  await run([
    () => redirect(307, "https://files.stripe.com/f"),
    () => redirect(307, "https://api.stripe.com/v1/b"),
    () => new Response("ok"),
  ]);
  if (calls[2]!.headers.has("authorization")) throw new Error("A stripped credential returned on a later hop");

  // Same-origin hop keeps the credential.
  await run([() => redirect(301, "/v1/c"), () => new Response("ok")]);
  if (calls[1]!.headers.get("authorization") !== "Bearer sk_secret")
    throw new Error("Same-origin redirect dropped the credential");

  // 303 after POST becomes a bodiless GET without body headers.
  await run([() => redirect(303, "/v1/d"), () => new Response("ok")], {
    method: "POST",
    body: "x=1",
    headers: { ...sensitive, "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (calls[1]!.method !== "GET" || calls[1]!.hasBody || calls[1]!.headers.has("content-type"))
    throw new Error("303 after POST did not become a bodiless GET");

  await rejects(
    () => run([() => redirect(302, "/v1/e")], { redirect: "error" }),
    /redirect mode is error/,
    "redirect: error returned the redirect",
  );
  const manual = await run([() => redirect(302, "/v1/f")], { redirect: "manual" });
  if (manual.status !== 302 || calls.length !== 1) throw new Error("redirect: manual followed the redirect");
  await rejects(
    () => run([() => redirect(302, "/v1/loop")]),
    /redirect count exceeded/,
    "Wrapper followed more than 20 redirects",
  );
  await rejects(
    () =>
      run([
        () =>
          new Response("Eval refused non-loopback transport", {
            status: 502,
            headers: { [GATEWAY_ERROR_HEADER]: "1" },
          }),
      ]),
    /Eval refused/,
    "A gateway refusal did not reject the fetch",
  );
}

/**
 * A crashed wrangler launcher must not orphan its CLI or workerd, and every
 * wrangler Node process runs with the egress guard and no update banner.
 */
export async function workerdProcessControls() {
  const unavailable = spawnSync(join(ROOT, "eval", "support", "workerd-landlock.py"), ["--version"], {
    env: { PATH: process.env.PATH },
  });
  if (unavailable.status !== 125 || !String(unavailable.stderr).includes("REFUSED"))
    throw new Error("Isolation helper did not fail closed before exec");
  const dir = await mkdtemp(join(tmpdir(), "connecta-workerd-control-"));
  try {
    const main = join(dir, "worker.js");
    await writeFile(main, 'export default { fetch: () => new Response("ok") };\n');
    const address = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
    if (!address) throw new Error("Native isolation control requires a non-loopback IPv4 interface");
    let received = 0;
    const sink = createNetServer((socket) => {
      received++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => sink.listen(0, address, resolve));
    const sinkPort = (sink.address() as AddressInfo).port;
    // Known limit: a loopback listener authorizes this port at every address.
    let allowedReceived = 0;
    const allowedLoopback = createNetServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => allowedLoopback.listen(0, "127.0.0.1", resolve));
    const allowedPort = (allowedLoopback.address() as AddressInfo).port;
    const allowedRemote = createNetServer((socket) => {
      allowedReceived++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => allowedRemote.listen(allowedPort, address, resolve));
    try {
      await new Promise<void>((resolve, reject) =>
        connectNet(sinkPort, address)
          .once("connect", function (this: Socket) {
            this.destroy();
            resolve();
          })
          .once("error", reject),
      );
      if (received !== 1) throw new Error("Native sink is not reachable without isolation");
      received = 0;
      await writeFile(
        main,
        `import { connect } from "cloudflare:sockets";
export default { async fetch(request) {
 if (new URL(request.url).pathname === "/health") return new Response("ok");
 const port = new URL(request.url).pathname === "/allowed-port-address-limit" ? ${allowedPort} : ${sinkPort};
 try { const socket = connect({hostname: ${JSON.stringify(address)}, port}); await socket.opened; await socket.close(); return new Response("escaped"); }
 catch { return new Response("refused"); }
} };`,
      );
      const dev = await wranglerDev({ name: "connecta-native-isolation", main });
      try {
        const response = await fetch(dev.origin + "/probe");
        if ((await response.text()) !== "refused" || received !== 0)
          throw new Error("Native workerd reached a disallowed TCP port");
        const limit = await fetch(dev.origin + "/allowed-port-address-limit");
        if ((await limit.text()) !== "escaped" || allowedReceived !== 1)
          throw new Error("Allowed-port address limit changed: expected one non-loopback connection");
        console.log("ok   known limit: allowed TCP ports permit non-loopback addresses");
        console.log(
          dev
            .process()
            .output()
            .split("\n")
            .filter((line) => line.startsWith("[eval isolation]"))
            .join("\n"),
        );
        if (!dev.process().output().includes("Landlock ABI="))
          throw new Error("Native workerd lacks isolation evidence");
      } finally {
        await dev.close();
      }
    } finally {
      await Promise.all(
        [sink, allowedLoopback, allowedRemote].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    }
    await writeFile(main, 'export default { fetch: () => new Response("ok") };\n');
    for (const cleanup of ["close", "killAll"] as const) {
      await writeFile(main, 'export default { fetch: () => new Response("ok") };\n');
      const dev = await wranglerDev({ name: "connecta-workerd-control", main, bootMs: 60_000, freeze: true });
      // Source edits cannot invalidate a running trial's token or model evidence.
      await writeFile(main, 'export default { fetch: () => new Response("changed") };\n');
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if ((await (await fetch(dev.origin + "/health")).text()) !== "ok")
        throw new Error("A source edit reloaded the trial's frozen Worker bundle");
      const pgid = dev.process().child.pid!;
      const before = await groupMembers(pgid);
      const environments = await Promise.all(
        before.map((pid) => readFile(`/proc/${pid}/environ`, "utf8").catch(() => "")),
      );
      if (
        process.platform === "linux" &&
        !environments.some((env) => env.includes("egress-guard.cjs") && env.includes("WRANGLER_HIDE_BANNER=true"))
      )
        throw new Error("wrangler runs without the egress guard or with its update banner");
      process.kill(pgid, "SIGKILL");
      await new Promise((resolve) => dev.process().child.once("exit", resolve));
      if (!(await groupMembers(pgid)).length)
        throw new Error("Probe precondition: no wrangler process outlived its launcher");
      if (cleanup === "close") await dev.close();
      else {
        killAllProcesses();
        const deadline = Date.now() + 5_000;
        while ((await groupMembers(pgid)).length && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        await stopAllProcesses();
        await dev.close();
      }
      const survivors = await groupMembers(pgid);
      if (survivors.length)
        throw new Error(`${cleanup} after a launcher crash left process(es) ${survivors.join(", ")} running`);
    }
  } finally {
    await stopAllProcesses();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The egress guard on wrangler's Node processes. Every Node network path is
 * aimed at a sink bound to a non-loopback local interface: the sink must
 * receive nothing, every DNS path must be refused, and loopback must work.
 * Without the guard the same sink is reachable, so the control is not vacuous.
 */
export async function egressGuardControls() {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
  let connections = 0,
    datagrams = 0;
  const sink = createNetServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  const udpSink = createDgramSocket("udp4").on("message", () => (datagrams += 1));
  const local = createNetServer((socket) => socket.end());
  const listen = (server: ReturnType<typeof createNetServer>, host: string) =>
    new Promise<number>((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));
  try {
    const localPort = await listen(local, "127.0.0.1");
    let tcpPort = 0,
      udpPort = 0;
    if (address) {
      tcpPort = await listen(sink, address);
      udpPort = await new Promise<number>((resolve) => udpSink.bind(0, address, () => resolve(udpSink.address().port)));
      // Unguarded, the sink is reachable: the guarded run below proves the guard, not the network.
      await new Promise<void>((resolve, reject) =>
        connectNet(tcpPort, address)
          .once("connect", function (this: Socket) {
            this.destroy();
            resolve();
          })
          .once("error", reject),
      );
      const udpProbe = createDgramSocket("udp4");
      await new Promise<void>((resolve) => udpProbe.send("x", udpPort, address, () => resolve()));
      udpProbe.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (connections !== 1 || datagrams !== 1)
        throw new Error("Probe precondition: the non-loopback sink is unreachable");
      connections = datagrams = 0;
    } else console.log("     no non-loopback IPv4 interface: sink receipt not checked, refusals still are");
    const child = spawn(
      process.execPath,
      [
        join(ROOT, "eval", "support", "egress-probe.cjs"),
        address ?? "",
        String(tcpPort),
        String(udpPort),
        String(localPort),
      ],
      { env: { ...process.env, NODE_OPTIONS: WRANGLER_ENV.NODE_OPTIONS }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    await new Promise((resolve) => child.once("exit", resolve));
    clearTimeout(timer);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const result = JSON.parse(stdout.trim().split("\n").at(-1) || "{}") as Record<string, string>;
    const paths = Object.keys(result).filter((path) => !path.startsWith("loopback"));
    if (paths.length !== (address ? 23 : 9)) throw new Error(`Egress probe incomplete: ${stdout} ${stderr}`);
    for (const path of paths)
      if (result[path] !== "EVAL_EGRESS_REFUSED")
        throw new Error(`Egress guard let ${path} through: ${result[path]} (${JSON.stringify(result)})`);
    if (result["loopback tcp"] !== "connected" || result["loopback lookup"] !== "answered")
      throw new Error(`Egress guard blocked loopback: ${JSON.stringify(result)}`);
    if (connections || datagrams)
      throw new Error(`The non-loopback sink received ${connections} connection(s) and ${datagrams} datagram(s)`);
  } finally {
    for (const server of [sink, local]) if (server.listening) server.close();
    try {
      udpSink.close();
    } catch {
      // never bound
    }
  }
}

/**
 * The Worker code under test (connecta's fetch, provider calls, OAuth) sends
 * every non-loopback request through the authenticated gateway: each vendor
 * hop the fake transport handled in a worker trial arrived through the
 * gateway, none was refused, and the reference still passed against the
 * fakes. The trial's hidden secrets never surface in wrangler's output or logs.
 */
export async function gatewayRoutingControls() {
  if (!existsSync(join(ROOT, "dist", "worker.js"))) {
    const built = spawnSync("pnpm", ["run", "build"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    if (built.status !== 0) throw new Error("pnpm run build failed");
  }
  for (const id of [
    "stripe-step2-decline-join",
    "google-sheets-2",
    "github-release-once",
    "ccb-update-once",
    ...PROVIDER_EVALS.flatMap(({ tasks }) => tasks.gatewayControls ?? []),
  ]) {
    const task = ACTIVE_TASKS.find((candidate) => candidate.id === id)!;
    const before = fakeTransportState().vendorHops;
    const played = await playReference(
      task,
      { mode: "reference", target: "worker" },
      async ({ world, trace, deployment }) => ({
        failed: gradeTask(task, { world, trace }, "six", "outcome")
          .filter((check) => !check.pass && !check.advisory && check.kind !== "route")
          .map((check) => check.id),
        requests: deployment.vendorRequests!(),
        leaks: await deployment.secretLeaks!(),
      }),
    );
    const hops = fakeTransportState().vendorHops - before;
    if (played.failed.length) throw new Error(`${id} failed on worker: ${played.failed.join(", ")}`);
    if (!played.requests.length || hops !== played.requests.length)
      throw new Error(
        `${id}: ${hops} vendor hop(s) reached the fake transport, ${played.requests.length} through the gateway`,
      );
    const stray = played.requests.filter(
      (request) => request.status === "rejected" || !request.url.startsWith("https://"),
    );
    if (stray.length) throw new Error(`${id}: gateway requests outside the fake vendors: ${JSON.stringify(stray)}`);
    if (played.leaks.findings.length) throw new Error(`${id}: ${played.leaks.findings.join("; ")}`);
    if (!played.leaks.sources.some((source) => source.includes(`${sep}logs${sep}`)))
      throw new Error(`${id}: no wrangler log file was checked for secrets (${played.leaks.sources.join(", ")})`);
  }
}

/** A batch from the frozen baseline, relabelled as a measured run on one target. */
async function fixture(target: "node" | "worker", surface: "six" | "code"): Promise<AgentResultFile> {
  const frozen = JSON.parse(
    await readFile(new URL("../baselines/gpt-6-luna-0.29.json", import.meta.url), "utf8"),
  ) as AgentResultFile;
  const id = "p5-known-read-routing";
  const source = frozen.trials.find((t) => t.task === id && t.repeat === 1)!;
  const file: AgentResultFile = {
    ...frozen,
    protocol: runProtocol("synthetic-selftest-pair"),
    config: {
      ...frozen.config,
      surface,
      grading: "outcome",
      tasks: [id],
      repeats: 1,
      target,
      ...(target === "worker" ? { servedGraph: { hash: "graph", inputs: 1, matchesHead: true } } : {}),
    },
    trials: [
      {
        ...structuredClone(source),
        surface,
        target,
        ...(target === "worker" ? { servedGraph: "graph" } : {}),
        runner: "codex",
        grading: "outcome",
        taskDefinitionsHash: runProtocol().taskDefinitionsHash,
        timeoutMs: ACTIVE_TASKS.find((t) => t.id === id)!.limits?.timeoutMs ?? frozen.config.timeoutMs,
        repeat: 1,
      },
    ],
  };
  delete file.regrade;
  return file;
}

/** Runner-specific fields and the served graph are part of what a comparison must match. */
export async function comparatorServedControls() {
  const fresh = fixture;
  // Eve arms compare on Eve's own version and served model, not on empty Codex fields.
  const eveArm = async (surface: "six" | "code") => {
    const file = await fresh("worker", surface);
    file.config.runner = "eve";
    file.eveVersion = "1.0.0-rc.1";
    delete file.codexVersion;
    const trial = file.trials[0]!;
    trial.runner = "eve";
    trial.eve = { ...trial.codex!, version: "1.0.0-rc.1" };
    delete trial.codex;
    return file;
  };
  const eveArmSix = await eveArm("six");
  compare(eveArmSix, await eveArm("code"));
  const otherEve = await eveArm("code");
  otherEve.eveVersion = "1.0.0-rc.2";
  otherEve.trials[0]!.eve = { ...otherEve.trials[0]!.eve!, version: "1.0.0-rc.2" };
  refused(() => compare(eveArmSix, otherEve), "Eve arms on different Eve versions compared");
  const otherServed = await eveArm("code");
  otherServed.trials[0]!.eve = { ...otherServed.trials[0]!.eve!, servedModel: "another-model" };
  try {
    compare(eveArmSix, otherServed);
    throw new Error("Eve arms with different served models compared");
  } catch (error) {
    if (!/served model for/.test(String(error)))
      throw new Error(`Eve served models were not compared: ${String(error)}`, { cause: error });
  }
  // Each arm's graph must be recorded, match its commit, and match the other arm's.
  const graphs: [string, (file: AgentResultFile) => void][] = [
    [
      "another arm's graph",
      (f) => {
        f.config.servedGraph!.hash = "other";
        f.trials[0]!.servedGraph = "other";
      },
    ],
    ["no recorded graph", (f) => delete f.config.servedGraph],
    ["a graph that differs from its commit", (f) => (f.config.servedGraph!.matchesHead = false)],
    ["a trial that served another graph", (f) => (f.trials[0]!.servedGraph = "other")],
    ["a trial with no recorded graph", (f) => delete f.trials[0]!.servedGraph],
  ];
  for (const [label, change] of graphs) {
    const six = await fresh("worker", "six"),
      code = await fresh("worker", "code");
    change(code);
    refused(() => compare(six, code), `Comparison accepted ${label}`);
    const batch = await fresh("worker", "six");
    change(batch);
    if (label.startsWith("a trial") && !batchFailures(batch).some((problem) => problem.includes("served graph")))
      throw new Error(`A batch accepted ${label}`);
  }
}

/** Node and worker results pair only as a diagnostic, and only from measured, consistent batches. */
export async function comparatorTargetControls() {
  const fresh = fixture;
  if (!crossTarget(await fresh("node", "six"), await fresh("worker", "six")).startsWith("CROSS-TARGET DIAGNOSTIC"))
    throw new Error("Measured node and worker batches did not compare as a diagnostic");
  for (const allowMismatch of [false, true]) {
    const node = await fresh("node", "six"),
      worker = await fresh("worker", "code");
    refused(() => compare(node, worker, { allowMismatch }), "Comparison paired node and worker arms");
  }
  if (!compare(await fresh("worker", "six"), await fresh("worker", "code")).includes("target worker"))
    throw new Error("Two worker arms did not compare as worker");
  // A check's name may contain "unknown"; an unknown model or runner field still may not.
  const named = async (surface: "six" | "code") => {
    const file = await fresh("worker", surface);
    file.trials[0]!.checks.push({ id: "unknown-no-replay", description: "", pass: true, kind: "outcome" });
    return file;
  };
  compare(await named("six"), await named("code"));
  const unknownModel = await named("six");
  unknownModel.trials[0]!.codex = { ...unknownModel.trials[0]!.codex!, servedModel: "unknown" };
  refused(() => compare(unknownModel, unknownModel), "Comparison accepted an unknown served model");
  const mutations: [string, (file: AgentResultFile) => void][] = [
    ["a node trial in a worker batch", (f) => (f.trials[0]!.target = "node")],
    ["a missing protocol", (f) => delete f.protocol],
    ["a missing source tree", (f) => (f.meta.git.srcTree = "unknown")],
    ["a dirty source", (f) => (f.meta.git.dirty = true)],
    ["an offline regrade", (f) => (f.regrade = { source: "x", meta: f.meta })],
    ["an unknown target", (f) => ((f.config as { target: string }).target = "edge")],
  ];
  // Every shared batch setting must match across targets, as it must across arms.
  const settings: [string, (file: AgentResultFile) => void][] = [
    ["concurrency", (f) => (f.config.concurrency = 32)],
    ["MCP output limit", (f) => (f.config.mcpOutputTokens = 25_000)],
    ["effort", (f) => (f.config.effort = "xhigh")],
    ["maxBudgetUsd", (f) => (f.config.maxBudgetUsd = 2)],
    [
      "timeoutMs",
      (f) => {
        f.config.timeoutMs = 60_000;
        for (const trial of f.trials) trial.timeoutMs = 60_000;
      },
    ],
    ["repeats", (f) => (f.config.repeats = 2)],
    ["model set", (f) => f.config.models.push("another-model")],
    ["task set", (f) => f.config.tasks.push("p5-result-paging")],
    ["CLI version", (f) => (f.codexVersion = "codex-cli 0.0.1")],
    ["pairId", (f) => (f.protocol!.pairId = "another-pair")],
    ["source commit", (f) => (f.meta.git.commit = "0".repeat(40))],
    ["source srcTree", (f) => (f.meta.git.srcTree = "0".repeat(40))],
    ["packageVersion", (f) => (f.meta.packageVersion = "0.0.1")],
    ["node", (f) => (f.meta.node = "v1.0.0")],
    ["platform", (f) => (f.meta.platform = "plan9")],
    [
      "served model",
      (f) => {
        const metadata = f.trials[0]!.codex as { servedModel?: string } | undefined;
        if (metadata) metadata.servedModel = "another-model";
      },
    ],
  ];
  for (const [label, mutate] of settings) {
    const node = await fresh("node", "six"),
      worker = await fresh("worker", "six");
    mutate(worker);
    let message = "";
    try {
      crossTarget(node, worker);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    if (!message.includes(`Targets must use the same ${label}`))
      throw new Error(`Cross-target diagnostic did not refuse a different ${label}: ${message || "accepted"}`);
  }
  // A trial contradicting its batch's target is refused even as a provenance diagnostic.
  const inconsistent = new Set(["a node trial in a worker batch", "an unknown target"]);
  for (const [label, mutate] of mutations) {
    // Both files carry the defect, so no cross-file inequality can be what refuses it.
    const node = await fresh("node", "six"),
      worker = await fresh("worker", "six");
    mutate(worker);
    if (!inconsistent.has(label)) mutate(node);
    refused(() => crossTarget(node, worker), `Cross-target diagnostic accepted ${label}`);
    const six = await fresh("worker", "six"),
      code = await fresh("worker", "code");
    mutate(six);
    if (!inconsistent.has(label)) mutate(code);
    refused(() => compare(six, code), `Comparison accepted ${label}`);
    if (inconsistent.has(label))
      refused(() => compare(six, code, { allowMismatch: true }), `Diagnostic comparison accepted ${label}`);
  }
}

/**
 * Opt-in injection (#1173 item 0.4): latency reaches the fakes, injected
 * connectors join every pool, a hung server cannot hold a world open, a D1
 * batch is one delayed round trip, and differing injection never pairs.
 */
export async function injectionControls() {
  // Latency is delivered on the fake's side and released with the world.
  const timed = async (injection: Injection) => {
    const world = new World({}, injection);
    await world.start();
    try {
      const started = performance.now();
      await (await fetch(world.service("tracker").url)).body?.cancel();
      return performance.now() - started;
    } finally {
      await world.stop();
    }
  };
  const [plain, delayed] = [await timed(NO_INJECTION), await timed({ ...NO_INJECTION, latencyMs: 300 })];
  if (delayed < 300) throw new Error(`Latency not delivered: ${plain} ms plain, ${delayed} ms at 300`);

  // Both real deployment targets traverse the shared fake-side delay exactly
  // once for every physical HTTP request, including MCP setup requests.
  const task = ACTIVE_TASKS.find((candidate) => candidate.id === "p5-known-read-routing")!;
  for (const target of ["node", "worker"] as const) {
    await playReference(
      task,
      { mode: "reference", target, injection: { ...NO_INJECTION, latencyMs: 25 } },
      ({ world, trace }) => {
        const failed = gradeTask(task, { world, trace }, "six", "outcome").filter(
          (check) => !check.pass && !check.advisory,
        );
        if (failed.length)
          throw new Error(`${target} latency probe failed its journey: ${failed.map((check) => check.id).join(", ")}`);
        let requests = 0;
        for (const service of world.services.values()) {
          const stats = servedDelayStats(service.url);
          const physical = world.ledger.requests.filter((request) => request.service === service.name).length;
          if (!stats || stats.ms !== 25 || stats.requests < physical || stats.waits !== stats.requests)
            throw new Error(
              `${target}/${service.name}: each physical request must wait once: ${JSON.stringify(stats)} vs ${physical}`,
            );
          requests += physical;
        }
        if (!requests) throw new Error(`${target} latency probe dispatched no requests`);
      },
    );
  }

  // Disabled injection contributes neither connectors nor pool membership.
  for (const options of [{}, { quickbooks: true }] as WorldOptions[]) {
    const world = new World(options, NO_INJECTION);
    await world.start();
    try {
      if (
        world.injected.ids().length ||
        world.connectorSpecs().some((spec) => ["stalled", "revoked"].includes(spec.id))
      )
        throw new Error("Disabled fault injection contributed connectors");
      const config = evalConfig(
        {
          connectors: world.connectorSpecs(),
          extra: {},
          fixtures: { alice: "alice@example.com", accountA: "a", shopZone: "z" },
          readOnly: false,
          everyPool: world.injected.ids(),
        },
        { storage: undefined as never, executor: undefined as never, publicUrl: "http://127.0.0.1:1" },
      );
      if (
        config.connectors.some((connector) => ["stalled", "revoked"].includes(connector.id)) ||
        Object.values(config.pools ?? {}).some((pool) => pool.tools.some((id) => ["stalled", "revoked"].includes(id)))
      )
        throw new Error("Disabled fault injection reached the deployment configuration");
      if ([...world.services.values()].some((service) => servedDelayStats(service.url) !== undefined))
        throw new Error("Disabled latency injection installed a timer");
    } finally {
      await world.stop();
    }
  }

  // Injected connectors join every pool, the task's own and QuickBooks' included.
  const faults = { ...NO_INJECTION, hungConnector: true, unauthorizedConnector: true };
  for (const options of [{}, { quickbooks: true }] as WorldOptions[]) {
    const world = new World(options, faults);
    await world.start();
    try {
      const ids = world.injected.ids();
      if (JSON.stringify(ids) !== JSON.stringify(["stalled", "revoked"]))
        throw new Error(`Unexpected injected connectors ${ids.join(", ")}`);
      const revoked = world.connectorSpecs().find((spec) => spec.id === "revoked");
      if (!revoked?.credential?.value) throw new Error("The 401 connector has no saved credential to reject");
      const config = evalConfig(
        {
          connectors: world.connectorSpecs(),
          extra: { pools: { programs: { tools: ["tracker"], members: ["agent:eval-machine"] } } },
          fixtures: { alice: "alice@example.com", accountA: "a", shopZone: "z" },
          readOnly: false,
          everyPool: ids,
        },
        { storage: undefined as never, executor: undefined as never, publicUrl: "http://127.0.0.1:1" },
      );
      const pools = Object.entries(config.pools ?? {});
      if (!pools.length || pools.some(([, pool]) => !ids.every((id) => pool.tools.includes(id))))
        throw new Error(`An injected connector is missing from a pool: ${JSON.stringify(config.pools)}`);
      if (!ids.every((id) => config.connectors.some((connector) => connector.id === id)))
        throw new Error("An injected connector is missing from the configuration");
      const status = await fetch(revoked.url, { method: "POST" }).then((r) => r.status);
      if (status !== 401) throw new Error(`The 401 connector answered ${status}`);
    } finally {
      await world.stop();
    }
  }

  // A request held open by the hung server cannot keep its world from stopping.
  const hung = new World({}, { ...NO_INJECTION, hungConnector: true });
  await hung.start();
  const pending = fetch(hung.connectorSpecs().find((spec) => spec.id === "stalled")!.url, { method: "POST" }).then(
    () => "answered",
    () => "closed",
  );
  const listening = hung.connectorSpecs().map((spec) => spec.url);
  const arrivalDeadline = Date.now() + 5_000;
  while (!hung.injected.hungRequests) {
    if (Date.now() >= arrivalDeadline) {
      await hung.stop();
      throw new Error("Hung request never reached its server");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = await Promise.race([
    hung.stop().then(() => "stopped"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 5_000);
    }),
  ]).finally(() => clearTimeout(timer));
  if (stopped !== "stopped" || (await pending) !== "closed")
    throw new Error("The hung connector's server outlived its world");
  for (const endpoint of listening) {
    await new Promise<void>((resolve, reject) => {
      const url = new URL(endpoint);
      const socket = connectNet({ host: url.hostname, port: Number(url.port) });
      socket.setTimeout(1_000, () => {
        socket.destroy();
        reject(new Error("Stopped fake socket probe timed out"));
      });
      socket.once("connect", () => {
        socket.destroy();
        reject(new Error(`Stopped world still listens at ${url.origin}`));
      });
      socket.once("error", (error: NodeJS.ErrnoException) =>
        error.code === "ECONNREFUSED" ? resolve() : reject(error),
      );
    });
  }

  // One D1 batch is one delayed round trip carrying the original statements.
  const delay = 50;
  // A timer can fire just under its delay as performance.now() measures it.
  const atLeastDelay = delay - 1;
  const inner = { bind: (...values: unknown[]) => ({ ...inner, values }), all: async () => ({ results: [] }) };
  let batched: unknown[] = [];
  const db = {
    prepare: () => ({ ...inner }),
    batch: async (statements: unknown[]) => ((batched = statements), []),
    exec: async () => ({}),
  } as unknown as D1Database;
  const wrapped = withD1Latency(db, delay);
  const statements = [1, 2, 3].map((n) => wrapped.prepare(`SELECT ${n}`).bind(n));
  let started = performance.now();
  await wrapped.batch(statements);
  const batchMs = performance.now() - started;
  if (batchMs < atLeastDelay) throw new Error(`A 3-statement batch took ${batchMs} ms, not one round trip`);
  if (batched.length !== 3 || batched.some((statement) => (statement as { values?: unknown[] }).values === undefined))
    throw new Error("The batch did not receive the bound inner statements");
  started = performance.now();
  await wrapped.prepare("SELECT 1").bind(1).all();
  if (performance.now() - started < atLeastDelay) throw new Error("A statement round trip was not delayed");

  // Count waits instead of imposing an upper wall-clock bound on a busy host.
  let waits = 0;
  const countWait = async () => {
    waits++;
  };
  const one = {
    bind: (...values: unknown[]) => ({ ...one, values }),
    all: async () => ({}),
    run: async () => ({}),
    first: async () => null,
    raw: async () => [],
  };
  const countedDb = {
    prepare: () => ({ ...one }),
    batch: async (statements: D1PreparedStatement[]) => Promise.all(statements.map((statement) => statement.all())),
    exec: async () => ({}),
  } as unknown as D1Database;
  const counted = withD1Latency(countedDb, delay, countWait);
  await counted.batch([1, 2, 3].map((n) => counted.prepare(`SELECT ${n}`).bind(n)));
  if (waits !== 1) throw new Error(`D1 batch waited ${waits} times instead of once`);
  for (const method of ["all", "run", "first", "raw"] as const) {
    waits = 0;
    const statement = counted.prepare("SELECT 1").bind(1);
    await (statement[method] as () => Promise<unknown>).call(statement);
    if (waits !== 1) throw new Error(`D1 ${method} waited ${waits} times instead of once`);
  }
  waits = 0;
  await counted.exec("SELECT 1");
  if (waits !== 1) throw new Error(`D1 exec waited ${waits} times instead of once`);

  // Differing injection never pairs, in either comparison; equal injection does.
  const injected = async (target: "node" | "worker", surface: "six" | "code", injection: Partial<Injection>) => {
    const file = await fixture(target, surface);
    file.config.injection = { ...NO_INJECTION, ...injection };
    return file;
  };
  if (!compare(await injected("node", "six", {}), await fixture("node", "code")).includes("Paired batch"))
    throw new Error("Recorded zero injection did not pair with a file that predates injection");
  for (const injection of [
    { latencyMs: 500 },
    { hungConnector: true },
    { unauthorizedConnector: true },
    { d1LatencyMs: 20 },
  ] as Partial<Injection>[]) {
    const six = await fixture("node", "six"),
      code = await injected("node", "code", injection);
    for (const allowMismatch of [false, true])
      refused(
        () => compare(six, code, { allowMismatch }),
        `Comparison paired different injection ${JSON.stringify(injection)}`,
      );
    if (!compare(await injected("node", "six", injection), code).includes("Paired batch"))
      throw new Error(`Equal injection ${JSON.stringify(injection)} did not pair`);
    const node = await fixture("node", "six"),
      worker = await injected("worker", "six", injection);
    refused(() => crossTarget(node, worker), `Cross-target paired different injection ${JSON.stringify(injection)}`);
    if (!injection.d1LatencyMs && !crossTarget(await injected("node", "six", injection), worker).startsWith("CROSS"))
      throw new Error(`Cross-target refused equal injection ${JSON.stringify(injection)}`);
  }
  refused(() => parseInjection(flags(["--latency-ms", "-1"])), "Negative latency accepted");
  refused(() => parseInjection(flags(["--hung-connector", "stalled"])), "A toggle accepted a value");
  if (isInjected(parseInjection(flags([])))) throw new Error("Injection is not off by default");
}

/** Force a candidate to be occupied by another listener, then recover before serving. */
/**
 * Agent trials serve a frozen snapshot, so a source edit in this checkout must not
 * reach one, and a reload that does happen must be reported as a reload. Smokes keep
 * Wrangler's bundler and watcher, so build hooks that rewrite identical bytes would
 * reload them. Every edited file here is this control's own; hooks must not write.
 */
export async function workerReloadControls() {
  if (stopsBatch(WORKER_RELOADED) || /authentication/i.test(WORKER_RELOADED))
    throw new Error("A Worker reload must read as its own infrastructure error");
  const hooks = () => {
    for (const script of ["generate-version", "build-operator-ui"]) {
      const { status } = spawnSync(process.execPath, [join(ROOT, "scripts", `${script}.mjs`)], { stdio: "inherit" });
      if (status !== 0) throw new Error(`${script} failed`);
    }
  };
  hooks();
  const dir = await mkdtemp(join(tmpdir(), "connecta-worker-reload-"));
  const entry = join(dir, "worker.ts");
  const dep = join(dir, "dep.ts");
  // Module state resets on reload. Random values are refused at global scope.
  await writeFile(
    entry,
    `import { revision } from "./dep.ts";
import { CONNECTA_VERSION } from ${JSON.stringify(join(ROOT, "src", "version.ts"))};
import * as ui from ${JSON.stringify(join(ROOT, "src", "operator-ui", "generated.ts"))};
let instance;
export default { fetch: () => new Response(JSON.stringify({ instance: (instance ??= crypto.randomUUID()), revision, version: CONNECTA_VERSION, ui: Object.keys(ui).length })) };
`,
  );
  const v1 = `export const revision = 1;\n`;
  await writeFile(dep, v1);
  const served = async (origin: string) =>
    (await (await fetch(origin)).json()) as { instance: string; revision: number };
  let settleMs = 5_000;
  let smoke: Awaited<ReturnType<typeof wranglerDev>> | undefined;
  let trial: Awaited<ReturnType<typeof wranglerDev>> | undefined;
  const world = new World();
  let deployment: Awaited<ReturnType<typeof startWorkerDeployment>> | undefined;
  try {
    // The smoke shape. Prove the watcher is live with real edits first, repeated
    // because a watcher still starting misses a write, then require the hooks to do nothing.
    smoke = await wranglerDev({ name: "connecta-worker-reload-smoke", main: entry });
    const before = await served(smoke.origin);
    let revision = 1;
    const calibrating = Date.now();
    let lastWrite = 0;
    for (;;) {
      if (Date.now() - calibrating > 90_000) throw new Error("Editing a bundle input did not reload a smoke Worker");
      if (Date.now() - lastWrite > 5_000) {
        await writeFile(dep, `export const revision = ${++revision};\n`);
        lastWrite = Date.now();
      }
      if ((await served(smoke.origin).catch(() => before)).instance !== before.instance) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // Scale later negative waits to the latency just measured on this machine.
    settleMs = Math.max(settleMs, (Date.now() - lastWrite) * 3);
    // A write already on its way would read as a reload below, so let it land.
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const reloaded = await served(smoke.origin);
    hooks();
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    if ((await served(smoke.origin)).instance !== reloaded.instance)
      throw new Error("Rerunning build hooks reloaded a Worker under Wrangler's bundler");
    await smoke.close();
    smoke = undefined;
    console.log("ok   rerunning the build hooks leaves a Worker under Wrangler's bundler alone");

    // The agent-trial shape: the same edit never reaches its frozen snapshot.
    trial = await wranglerDev({ name: "connecta-worker-reload-trial", main: entry, freeze: true });
    const snapshot = join(trial.persist, "snapshot", "worker.mjs");
    const bytes = await readFile(snapshot, "utf8");
    const frozen = await served(trial.origin);
    await writeFile(dep, `export const revision = ${++revision};\n`);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const after = await served(trial.origin);
    if (
      after.instance !== frozen.instance ||
      after.revision !== frozen.revision ||
      (await readFile(snapshot, "utf8")) !== bytes
    )
      throw new Error("A source edit reached a running trial's snapshot");
    await trial.close();
    trial = undefined;
    console.log("ok   a source edit leaves a running trial's snapshot and module instance unchanged");

    // Reload detection, through the real deployment and its real token rotation.
    await world.start();
    deployment = await startWorkerDeployment(world.connectorSpecs());
    const initialize = () =>
      fetch(deployment!.mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deployment!.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "reload-control", version: "1" },
          },
        }),
      });
    const failure = async () =>
      trialInfraFailure(
        await deployment!.reloaded!(),
        await connectionLost(deployment!.mcpUrl, deployment!.token),
        "the conversation's own failure",
      );
    hooks();
    if (await deployment.reloaded!()) throw new Error("Rerunning build hooks reloaded a live trial");
    if ((await initialize()).status !== 200) throw new Error("The issued token stopped working without a reload");
    if ((await failure()) !== "the conversation's own failure")
      throw new Error("A healthy deployment must leave the conversation's own failure in place");
    await deployment.processControl!.restart();
    if ((await initialize()).status !== 401) throw new Error("A reloaded Worker should refuse the earlier token");
    if (!(await connectionLost(deployment.mcpUrl, deployment.token))?.includes("rejected"))
      throw new Error("A reload's rejected token must look like a lost connection to that check alone");
    if ((await failure()) !== WORKER_RELOADED)
      throw new Error("A reload must be reported instead of a lost connection");
    await deployment.processControl!.stop();
    if (await deployment.reloaded!()) throw new Error("A stopped Worker must not read as reloaded");
    if (!(await failure())?.includes("unreachable"))
      throw new Error("A stopped Worker must be reported as an unreachable deployment");
    console.log("ok   a restarted Worker reports a reload; a stopped one reports a lost connection");
  } finally {
    await smoke?.close();
    await trial?.close();
    await deployment?.close();
    await world.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A batch serves one graph, however sources move around it. Editing between two boots
 * proves the hazard: a boot that bundles for itself serves the edit under the same
 * clean label. Files here are this control's own, in throwaway checkouts.
 */
export async function workerGraphControls() {
  const dir = await mkdtemp(join(tmpdir(), "connecta-worker-graph-"));
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync(
      "git",
      ["-c", "user.name=eval", "-c", "user.email=eval@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8" },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const checkout = async (name: string, revision: number) => {
    const root = join(dir, name);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "worker.ts"),
      `import { revision } from "./dep.ts";\nexport default { fetch: () => new Response(String(revision)) };\n`,
    );
    await writeFile(join(root, "dep.ts"), `export const revision = ${revision};\n`);
    await writeFile(join(root, ".gitignore"), "generated.ts\n");
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "seed");
    return { root, entry: join(root, "worker.ts"), dep: join(root, "dep.ts") };
  };
  const served = async (origin: string) => await (await fetch(origin)).text();
  const armed: { close(): Promise<void> }[] = [];
  const boot = async (options: Parameters<typeof wranglerDev>[0]) => {
    const dev = await wranglerDev(options);
    armed.push(dev);
    return dev;
  };
  try {
    const first = await checkout("first", 1);
    const graph = await freezeWorkerGraph(first.entry, first.root);
    if (!graph.matchesHead) throw new Error("A clean checkout's graph must match its commit");
    refuseMislabelledGraph(graph, { commit: git(first.root, "rev-parse", "--short=12", "HEAD"), dirty: false });

    const before = await boot({ name: "connecta-graph-before", main: first.entry, graph });
    await writeFile(first.dep, `export const revision = 2;\n`);
    const after = await boot({ name: "connecta-graph-after", main: first.entry, graph });
    const perBoot = await boot({ name: "connecta-graph-per-boot", main: first.entry, freeze: true });
    if ((await served(perBoot.origin)) !== "2") throw new Error("The hazard control did not reach the edited source");
    if ((await served(before.origin)) !== "1" || (await served(after.origin)) !== "1")
      throw new Error("A source edit split one batch's graph across its trials");
    for (const dev of [before, after])
      if ((await dev.servedGraph()) !== graph.hash) throw new Error("A trial did not report its batch's graph");
    await writeFile(join(after.persist, "snapshot", "worker.mjs"), "// altered\n");
    if ((await after.servedGraph()) === graph.hash)
      throw new Error("An altered snapshot still read as the batch's graph");
    console.log("ok   a source edit between trials cannot split a batch's one frozen graph");

    // The edit also has to stop a batch from claiming the commit it no longer serves.
    const edited = await freezeWorkerGraph(first.entry, first.root);
    if (edited.hash === graph.hash || edited.matchesHead) throw new Error("An edited graph read as the commit");
    const head = git(first.root, "rev-parse", "--short=12", "HEAD");
    refused(
      () => refuseMislabelledGraph(edited, { commit: head, dirty: false }),
      "A clean label covered an edited graph",
    );
    refuseMislabelledGraph(edited, { commit: head, dirty: true });
    refused(
      () => refuseMislabelledGraph(graph, { commit: "000000000000", dirty: false }),
      "A batch labelled another commit than its graph",
    );
    // An ignored input isn't in the commit, so it needs its own proof. A generated file
    // must match its generator, using the real path and script name; installed packages
    // are pinned by the lockfile; any other ignored or untracked source is dirty.
    const stray = await checkout("stray", 1);
    const generated = join(stray.root, "src", "operator-ui", "generated.ts");
    await mkdir(join(stray.root, "src", "operator-ui"), { recursive: true });
    await mkdir(join(stray.root, "scripts"), { recursive: true });
    await mkdir(join(stray.root, "node_modules", "pinned"), { recursive: true });
    await writeFile(
      join(stray.root, "scripts", "build-operator-ui.mjs"),
      `import { readFileSync } from "node:fs";\nprocess.exit(readFileSync("src/operator-ui/generated.ts", "utf8") === "export default 1;\\n" ? 0 : 1);\n`,
    );
    await writeFile(join(stray.root, "node_modules", "pinned", "index.js"), "export default 0;\n");
    await writeFile(generated, "export default 1;\n");
    await writeFile(join(stray.root, "other-generated.ts"), "export default 0;\n");
    await writeFile(
      join(stray.root, ".gitignore"),
      "node_modules/\nsrc/operator-ui/generated.ts\nother-generated.ts\n",
    );
    const entryUsing = (...imports: string[]) =>
      `${imports.map((path, index) => `import extra${index} from ${JSON.stringify(path)};`).join("\n")}\nimport { revision } from "./dep.ts";\nexport default { fetch: () => new Response(String(revision + ${imports.map((_, index) => `extra${index}`).join(" + ")})) };\n`;
    await writeFile(stray.entry, entryUsing("./src/operator-ui/generated.ts", "./node_modules/pinned/index.js"));
    git(stray.root, "add", "-A");
    git(stray.root, "commit", "-qm", "use generated");
    const generatedGraph = await freezeWorkerGraph(stray.entry, stray.root);
    if (!generatedGraph.matchesHead) throw new Error("A generated input matching its generator read as dirty");
    await writeFile(generated, "export default 2;\n");
    const stale = await freezeWorkerGraph(stray.entry, stray.root);
    if (stale.hash === generatedGraph.hash) throw new Error("A stale generated input kept its graph's identity");
    if (stale.matchesHead) throw new Error("A stale generated input read as the commit");
    const staleHead = git(stray.root, "rev-parse", "--short=12", "HEAD");
    refused(
      () => refuseMislabelledGraph(stale, { commit: staleHead, dirty: false }),
      "A clean label covered stale generated code",
    );
    await writeFile(generated, "export default 1;\n");
    await writeFile(stray.entry, entryUsing("./src/operator-ui/generated.ts", "./other-generated.ts"));
    git(stray.root, "add", "-A");
    git(stray.root, "commit", "-qm", "use an ignored file no generator covers");
    if ((await freezeWorkerGraph(stray.entry, stray.root)).matchesHead)
      throw new Error("An ignored input with no generator read as the commit");
    await writeFile(stray.dep, `export { default as revision } from "./untracked.ts";\n`);
    await writeFile(join(stray.root, "untracked.ts"), "export default 3;\n");
    await writeFile(stray.entry, entryUsing("./src/operator-ui/generated.ts"));
    git(stray.root, "add", "dep.ts", "worker.ts");
    git(stray.root, "commit", "-qm", "use untracked");
    if ((await freezeWorkerGraph(stray.entry, stray.root)).matchesHead)
      throw new Error("An untracked source read as the commit");
    // The real generator keeps the interface this relies on.
    const realGenerator = spawnSync(process.execPath, [join(ROOT, "scripts", "build-operator-ui.mjs"), "--check"], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (realGenerator.status !== 0) throw new Error("The operator UI generator's --check mode failed");
    console.log("ok   a clean label refuses any Worker graph that differs from its commit");

    // Arms from separate worktrees agree on sources, wherever each checkout lives.
    const same = await checkout("elsewhere/same", 1);
    const other = await checkout("elsewhere/other", 7);
    const sameGraph = await freezeWorkerGraph(same.entry, same.root);
    const otherGraph = await freezeWorkerGraph(other.entry, other.root);
    if (sameGraph.hash !== graph.hash) throw new Error("Identical sources in two worktrees differ in identity");
    if (otherGraph.hash === graph.hash) throw new Error("Different sources in two worktrees share an identity");
    const pairs = join(dir, "pairs");
    await claimPairGraph("pair/one", graph.hash, pairs);
    await claimPairGraph("pair/one", sameGraph.hash, pairs);
    await rejects(
      () => claimPairGraph("pair/one", otherGraph.hash, pairs),
      /Batch refused/,
      "An arm with different sources joined a pair",
    );
    await claimPairGraph("pair/two", otherGraph.hash, pairs);
    console.log("ok   arms from separate worktrees share one graph identity, and a mismatch refuses");
  } finally {
    await Promise.allSettled(armed.map((dev) => dev.close()));
    await rm(dir, { recursive: true, force: true });
  }
}

export async function portCollisionControls() {
  const competitor = await serveFetch(async () => new Response("competitor"));
  const port = competitor.port;
  let attempts = 0;
  let served: Awaited<ReturnType<typeof serveFetch>> | undefined;
  try {
    served = await retryBind(async () => {
      attempts++;
      return serveFetch(async () => new Response("trial"), attempts === 1 ? port : 0);
    });
    if (attempts !== 2 || (await (await fetch(served.url)).text()) !== "trial")
      throw new Error("Port collision did not recover with a fresh listener");
    let failures = 0;
    await rejects(
      () =>
        retryBind(async () => {
          failures++;
          throw new Error("EADDRINUSE");
        }),
      /EADDRINUSE/,
      "Repeated collisions must fail boundedly",
    );
    if (failures !== 3) throw new Error("Collision retries were not bounded");
    // fetch refuses the port below the draw floor, so a Worker there could never pass /health.
    const refusal = await fetch(`http://127.0.0.1:${FIRST_EVAL_PORT - 1}/`).catch((error: Error) => error);
    if (!(refusal instanceof Error) || !/bad port/.test(String(refusal.cause)))
      throw new Error("The eval port floor no longer sits just above fetch's blocked ports");
    // A claimed port stays unavailable to other evals until its owner dies or releases it.
    const claimed = 9_999;
    await releasePortClaim(claimed);
    if (!(await claimPort(claimed, process.ppid))) throw new Error("A free port claim was refused");
    if (await claimPort(claimed)) throw new Error("A live process's port claim was overridden");
    await releasePortClaim(claimed);
    const dead = spawnSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).stdout.trim();
    if (!(await claimPort(claimed, Number(dead)))) throw new Error("A free port claim was refused");
    if (!(await claimPort(claimed))) throw new Error("A dead process's stale port claim blocked its port");
    await releasePortClaim(claimed);
    // A restart keeps its public port: a brief holder delays it instead of failing it.
    const restartDir = await mkdtemp(join(tmpdir(), "connecta-restart-collision-"));
    let restarting: Awaited<ReturnType<typeof wranglerDev>> | undefined;
    // Refuse each probe at once, so health checks see a closed port and close() can finish.
    const holder = createNetServer((socket) => socket.destroy());
    try {
      const entry = join(restartDir, "worker.js");
      await writeFile(entry, 'export default { fetch: () => new Response("ok") };\n');
      restarting = await wranglerDev({ name: "connecta-restart-collision", main: entry });
      const live = restarting;
      const { origin } = live;
      await live.stop();
      const booted = live.transcripts().length;
      await new Promise<void>((resolve) => holder.listen(Number(new URL(origin).port), "127.0.0.1", () => resolve()));
      let released = false;
      const release = (async () => {
        const deadline = Date.now() + 90_000;
        while (
          !live
            .transcripts()
            .slice(booted)
            .some((text) => /EADDRINUSE|address already in use/i.test(text))
        ) {
          if (Date.now() > deadline) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        released = true;
        await new Promise<void>((resolve) => holder.close(() => resolve()));
      })();
      await live.restart();
      await release;
      if (!released || live.transcripts().length < booted + 2) throw new Error("A restart collision did not retry");
      if (live.origin !== origin || !(await fetch(`${origin}/health`)).ok)
        throw new Error("A retried restart lost its public origin");
      console.log("ok   a restart waits out a brief holder of its public port and keeps its origin");
    } finally {
      await restarting?.close();
      if (holder.listening) await new Promise<void>((resolve) => holder.close(() => resolve()));
      await rm(restartDir, { recursive: true, force: true });
    }
    // Steal the inspector after its availability probe. Landlock requires an
    // explicit port, so this remaining reservation race must recover natively.
    const netClose = NetServer.prototype.close;
    const nativeDir = await mkdtemp(join(tmpdir(), "connecta-inspector-collision-"));
    const inspectorSquatter = createNetServer();
    let probes = 0;
    let stolen = false;
    let dev: Awaited<ReturnType<typeof wranglerDev>> | undefined;
    NetServer.prototype.close = function (callback) {
      const address = this.address();
      if (this instanceof HttpServer || !address || typeof address === "string" || ++probes !== 2)
        return netClose.call(this, callback);
      return netClose.call(this, (error) => {
        if (error) return callback?.(error);
        inspectorSquatter.listen(address.port, "127.0.0.1", () => {
          stolen = true;
          callback?.();
        });
      });
    };
    try {
      const main = join(nativeDir, "worker.js");
      await writeFile(main, 'export default { fetch: () => new Response("ok") };\n');
      dev = await wranglerDev({ name: "connecta-inspector-collision", main });
      if (
        !stolen ||
        dev.transcripts().length !== 2 ||
        !/EADDRINUSE|address already in use/i.test(dev.transcripts()[0]!)
      )
        throw new Error("Inspector collision did not retry native startup exactly once");
      if (!dev.process().output().includes("Landlock ABI="))
        throw new Error("Recovered native startup lacks Landlock evidence");
      console.log("ok   reserved inspector collision retries native startup under Landlock");
    } finally {
      NetServer.prototype.close = netClose;
      await dev?.close();
      if (inspectorSquatter.listening) await new Promise<void>((resolve) => inspectorSquatter.close(() => resolve()));
      await rm(nativeDir, { recursive: true, force: true });
    }
    const task = ACTIVE_TASKS.find((task) => task.id === "cross-connector-join")!;
    // Reproduce #1303 at the old freePort close callback, before startup
    // resumes. With port 0 there is no reservation release to intercept.
    const close = HttpServer.prototype.close;
    const squatters: ReturnType<typeof createNetServer>[] = [];
    HttpServer.prototype.close = function (callback) {
      const address = this.address();
      if (this.listenerCount("request") || !address || typeof address === "string") return close.call(this, callback);
      return close.call(this, (error) => {
        if (error) {
          callback?.(error);
          return;
        }
        const squatter = createNetServer();
        squatters.push(squatter);
        squatter.listen(address.port, "127.0.0.1", () => callback?.());
      });
    };
    try {
      await playReference(task, { mode: "reference" }, ({ world, trace }) => {
        const failures = gradeTask(task, { world, trace }, "six", "outcome").filter(
          (check) => !check.pass && !check.advisory,
        );
        if (failures.length) throw new Error(`Collision trial failed: ${failures.map((check) => check.id)}`);
      });
    } finally {
      HttpServer.prototype.close = close;
      await Promise.all(squatters.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    }
    const calls: string[] = [];
    await rejects(
      () =>
        task.reference({
          world: new World(),
          answer: () => {},
          call: async (tool) => {
            calls.push(tool);
            return { isError: true, text: "interrupted read", structured: undefined, content: [] };
          },
          nextTurn: async () => true,
        }),
      /read failed: interrupted read/,
      "Reference must surface the read failure",
    );
    if (calls.length !== 1) throw new Error("Reference posted after its failed read");
  } finally {
    await served?.close();
    await competitor.close();
  }
}
