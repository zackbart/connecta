// Node-only: physical HTTP bodies through an owned undici CONNECT proxy.
import { randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import { once } from "node:events";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { Agent, RetryAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNodeGuardedTransport } from "../src/http/node-transport.js";
import {
  configureGuardedTransport,
  learnedDestination,
  type LearnedRequestInit,
  sendGuarded,
} from "../src/guarded-transport.js";
import { listen } from "../src/node.js";
import type { Connecta } from "../src/index.js";
import { connectProxy } from "./fixtures/connect-proxy.js";
import { probeRemoteAttempt } from "./fixtures/remote-mcp-attempts.js";

it("INV-9 INV-5: owned CONNECT writes have one body under 421/reset/503; reads and credentials use the tunnel", async () => {
  const proxy = await connectProxy();
  const old = getGlobalDispatcher();
  const hostile = new RetryAgent(new Agent(), { methods: ["POST"], statusCodes: [503], maxRetries: 1, minTimeout: 1 });
  setGlobalDispatcher(hostile);
  onTestFinished(async () => {
    setGlobalDispatcher(old);
    await hostile.close();
  });
  const marker = randomUUID();
  const bodies: string[] = [];
  const headers: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    if (request.headers["x-test-transport"] !== marker) {
      request.resume();
      response.writeHead(421).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    bodies.push(body);
    headers.push(request.headers);
    if (request.url === "/reset") {
      request.socket.destroy();
      return;
    }
    if (request.url === "/gzip") {
      response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("streamed"));
      return;
    }
    response.writeHead(request.url === "/421" ? 421 : 503).end("reply");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sender = createNodeGuardedTransport(proxy.url.replace("://", "://alice:proxy%3Asecret@"));
  for (const challenge of ["421", "reset", "503"]) {
    let dispatched = 0;
    const answer = sendGuarded(
      sender,
      new URL(`${base}/${challenge}`),
      {
        method: "POST",
        body: "one-physical-write",
        headers: { Authorization: "Bearer destination-secret", "x-test-transport": marker },
      },
      () => {
        dispatched++;
      },
    );
    if (challenge === "reset") await expect(answer).rejects.toMatchObject({ retryable: false });
    else expect(await (await answer).text()).toBe("reply");
    expect(dispatched).toBe(1);
    expect(bodies).toHaveLength(["421", "reset", "503"].indexOf(challenge) + 1);
  }
  expect(await (await sender.send(new URL(`${base}/gzip`), { headers: { "x-test-transport": marker } })).text()).toBe(
    "streamed",
  );
  expect(bodies).toEqual(["one-physical-write", "one-physical-write", "one-physical-write", ""]);
  expect(headers.every((header) => header["proxy-authorization"] === undefined)).toBe(true);
  expect(headers[0]!.authorization).toBe("Bearer destination-secret");
  expect(proxy.tunnels).toHaveLength(4);
  expect(
    proxy.tunnels.every(
      (tunnel) => tunnel.authorization === `Basic ${Buffer.from("alice:proxy:secret").toString("base64")}`,
    ),
  ).toBe(true);
  await expect.poll(() => proxy.sockets.size).toBe(0);
});

it("INV-7 INV-9: real SDK writes preserve JSON/SSE and cancellation through CONNECT", async () => {
  const proxy = await connectProxy();
  const old = configureGuardedTransport(createNodeGuardedTransport(proxy.url));
  onTestFinished(() => {
    configureGuardedTransport(old);
  });
  for (const mode of ["421-open", "reset", "retry-503", "json", "sse", "sse-hold"]) {
    const probe = await probeRemoteAttempt(
      mode,
      "write",
      mode === "sse-hold" ? { signal: AbortSignal.timeout(500) } : {},
    );
    expect(probe.received, mode).toHaveLength(1);
    if (["json", "sse"].includes(mode)) expect(probe.error, mode).toBeUndefined();
    else expect(probe.error, mode).toMatchObject({ retryable: false });
    await expect.poll(probe.inspect).toMatchObject({ closed: 1 });
  }
  expect(proxy.tunnels).toHaveLength(6);
  await expect.poll(() => proxy.sockets.size).toBe(0);
});

it.each(["refuse", "reset", "hold"] as const)(
  "INV-7 INV-9: CONNECT %s fails before destination dispatch and releases sockets",
  async (mode) => {
    const proxy = await connectProxy(mode);
    let dispatched = 0;
    const controller = new AbortController();
    const reason = new Error("caller canceled");
    const pending = sendGuarded(
      createNodeGuardedTransport(proxy.url),
      new URL("http://127.0.0.1:1/items"),
      {
        method: "POST",
        body: "withheld-credential",
        signal: controller.signal,
      },
      () => {
        dispatched++;
      },
    );
    if (mode === "hold") {
      await expect.poll(() => proxy.tunnels.length).toBe(1);
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    } else
      await expect(pending).rejects.toMatchObject({
        message: expect.stringContaining("was not sent"),
        retryable: false,
      });
    expect(dispatched).toBe(0);
    expect(proxy.tunnels).toHaveLength(1);
    await expect.poll(() => proxy.sockets.size).toBe(0);
  },
);

it("INV-11: listen validates explicit proxies synchronously without disclosing credentials", () => {
  for (const proxy of [
    "invalid-secret",
    "socks5://alice:private@localhost:1",
    "http://alice:private@localhost:1/path",
    "http://alice:private@localhost:1/?query",
    "http://%ZZ:secret@localhost:1",
  ]) {
    let error: Error | undefined;
    try {
      listen({} as Connecta, { port: 0, proxy, gracefulShutdown: false });
    } catch (thrown) {
      error = thrown as Error;
    }
    expect(error?.message).toMatch(/^proxy must/);
    expect(error?.message).not.toMatch(/private|secret|ZZ/);
    expect(error?.cause).toBeUndefined();
  }
});

it("INV-9: a refused CONNECT leaves the real SDK write undispatched", async () => {
  const proxy = await connectProxy("refuse");
  const old = configureGuardedTransport(createNodeGuardedTransport(proxy.url));
  onTestFinished(() => {
    configureGuardedTransport(old);
  });
  const probe = await probeRemoteAttempt("pass", "write");
  expect(probe.received).toEqual([]);
  expect(probe.error).toMatchObject({ retryable: false });
  expect(probe.error).not.toHaveProperty("writeOutcome", "unknown");
});

it(
  "INV-5 INV-9: HTTPS CONNECT to HTTPS preserves one attempt and certificate hostname checks",
  { timeout: 30_000 },
  () => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./fixtures/node-proxy-tls.mjs", import.meta.url))],
      { encoding: "utf8", timeout: 25_000 },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    expect(child.stdout).toContain('"bodyCount":3');
    expect(child.stdout).toContain("certificate hostname verification preserved");
  },
);

it.each(["127.0.0.1", "::1"])("pins learned DNS answers without resolving twice (%s)", async (address) => {
  const hosts: string[] = [];
  const server = createServer((request, response) => {
    hosts.push(request.headers.host!);
    response.end("pinned");
  });
  server.listen(0, address);
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as { port: number }).port;
  let lookups = 0;
  const sender = createNodeGuardedTransport(undefined, async () => {
    lookups++;
    return [{ address: lookups === 1 ? address : "10.0.0.1", family: address.includes(":") ? 6 : 4 }];
  });
  const target = new URL(`http://learned.localhost:${port}`);
  const init: LearnedRequestInit = { [learnedDestination]: new URL("http://localhost:1") };
  expect(await (await sender.send(target, init)).text()).toBe("pinned");
  expect(lookups).toBe(1);
  expect(hosts).toEqual([target.host]);
  await expect(sender.send(target, init)).rejects.toMatchObject({ code: "connector_call_failed", retryable: false });
  expect(hosts).toHaveLength(1);
});

it.each([
  [{ address: "10.0.0.1", family: 4 }],
  [{ address: "fd00::1", family: 6 }],
  [
    { address: "8.8.8.8", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ],
  [
    { address: "2606:4700:4700::1111", family: 6 },
    { address: "::1", family: 6 },
  ],
  [],
])("refuses every unsafe learned answer set before dispatch: %j", async (...answers) => {
  let dispatched = 0;
  const sender = createNodeGuardedTransport(undefined, async () => answers);
  const init: LearnedRequestInit = { [learnedDestination]: new URL("https://configured.test") };
  await expect(
    sender.send(new URL("https://learned.test"), init, () => {
      dispatched++;
    }),
  ).rejects.toMatchObject({ code: "connector_call_failed", retryable: false });
  expect(dispatched).toBe(0);
});

it("keeps configured origins exempt from DNS policy", async () => {
  const server = createServer((_request, response) => response.end("configured"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const url = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const sender = createNodeGuardedTransport(undefined, async () => {
    throw new Error("must not resolve");
  });
  const init: LearnedRequestInit = { [learnedDestination]: url };
  expect(await (await sender.send(url, init)).text()).toBe("configured");
});

it("cancels stalled learned DNS before dispatch and aborts its resolver", async () => {
  const controller = new AbortController();
  let resolverSignal: AbortSignal | undefined;
  let dispatched = 0;
  const sender = createNodeGuardedTransport(undefined, async (_hostname, signal) => {
    resolverSignal = signal;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const pending = sender.send(
    new URL("https://learned.test"),
    {
      [learnedDestination]: new URL("https://configured.test"),
      signal: controller.signal,
    } as LearnedRequestInit,
    () => {
      dispatched++;
    },
  );
  const reason = new Error("request ended");
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(resolverSignal?.aborted).toBe(true);
  expect(dispatched).toBe(0);
});

it("bounds stalled learned DNS without a caller deadline", async () => {
  vi.useFakeTimers();
  try {
    let resolverSignal: AbortSignal | undefined;
    let dispatched = 0;
    const sender = createNodeGuardedTransport(undefined, async (_hostname, signal) => {
      resolverSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const pending = sender.send(
      new URL("https://learned.test"),
      {
        [learnedDestination]: new URL("https://configured.test"),
      } as LearnedRequestInit,
      () => {
        dispatched++;
      },
    );
    const refused = expect(pending).rejects.toMatchObject({ retryable: false });
    await vi.advanceTimersByTimeAsync(10_000);
    await refused;
    expect(resolverSignal?.aborted).toBe(true);
    expect(dispatched).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("frames text bodies with Content-Length and decodes at most five content codings like fetch", async () => {
  const requests: Array<{ length: string | undefined; chunked: string | undefined; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ length: request.headers["content-length"], chunked: request.headers["transfer-encoding"], body });
    const codings = Number(new URL(request.url!, "http://local").searchParams.get("codings") ?? "0");
    const coding = new URL(request.url!, "http://local").searchParams.get("coding") ?? "gzip";
    let reply: Buffer = Buffer.from("decoded");
    for (let index = 0; index < codings; index++) reply = gzipSync(reply);
    response
      .writeHead(401, { "content-encoding": Array.from({ length: codings }, () => coding).join(", ") || "identity" })
      .end(reply);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sender = createNodeGuardedTransport();
  await sender.send(new URL(`${base}/text`), { method: "POST", body: "é-text" });
  await sender.send(new URL(`${base}/form`), { method: "POST", body: new URLSearchParams({ a: "é" }) });
  expect(requests).toEqual([
    { length: String(Buffer.byteLength("é-text")), chunked: undefined, body: "é-text" },
    { length: String(Buffer.byteLength("a=%C3%A9")), chunked: undefined, body: "a=%C3%A9" },
  ]);

  const five = await sender.send(new URL(`${base}/?codings=5`), {});
  expect([five.status, await five.text()]).toEqual([401, "decoded"]);
  for (const query of ["codings=6", "codings=1&coding=compress"]) {
    const unreadable = await sender.send(new URL(`${base}/?${query}`), {});
    expect(unreadable.status, query).toBe(401);
    await expect(unreadable.text(), query).rejects.toThrow("Unsupported response content encoding.");
  }
  const head = await sender.send(new URL(`${base}/?codings=1&coding=compress`), { method: "HEAD" });
  expect([head.status, head.body]).toEqual([401, null]);
});

it("reads content coding names without regard to case, alone and in a list", async () => {
  const encoders: Record<string, (input: Buffer) => Buffer> = {
    gzip: gzipSync,
    "x-gzip": gzipSync,
    deflate: deflateSync,
    br: brotliCompressSync,
    identity: (input) => input,
  };
  const server = createServer((request, response) => {
    const header = new URL(request.url!, "http://local").searchParams.get("encoding")!;
    let reply: Buffer = Buffer.from("decoded");
    for (const name of header.split(",")) {
      const encode = encoders[name.trim().toLowerCase()];
      if (encode) reply = encode(reply);
    }
    response.writeHead(200, { "content-encoding": header }).end(reply);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const sender = createNodeGuardedTransport();
  const read = async (encoding: string) => {
    const response = await sender.send(new URL(`${base}/?encoding=${encodeURIComponent(encoding)}`), {});
    return response.text();
  };
  for (const encoding of [
    "gzip",
    "GZIP",
    "Gzip",
    "x-gzip",
    "X-GZIP",
    "br",
    "Br",
    "BR",
    "deflate",
    "Deflate",
    "identity",
    "Identity",
    "IDENTITY",
    "Deflate, GZIP",
    "Br, identity, X-Gzip",
    "deflate, Br, gzip, IDENTITY, x-gzip",
  ]) {
    await expect(read(encoding), encoding).resolves.toBe("decoded");
  }
  for (const encoding of [
    "compress",
    "COMPRESS",
    "Compress",
    "GZIP, Compress",
    "Compress, gzip",
    "br, x-compress, Deflate",
  ]) {
    await expect(read(encoding), encoding).rejects.toThrow("Unsupported response content encoding.");
  }
});

it("rejects the read of a decoded body whose connection resets mid-body and raises nothing on the process", async () => {
  const raised: unknown[] = [];
  let signalRaised = () => {};
  const raisedOnce = new Promise<void>((resolve) => (signalRaised = resolve));
  const note = (error: unknown) => {
    raised.push(error);
    signalRaised();
  };
  process.on("uncaughtException", note);
  process.on("unhandledRejection", note);
  onTestFinished(() => {
    process.off("uncaughtException", note);
    process.off("unhandledRejection", note);
  });
  const encoded = gzipSync(
    Buffer.from(Array.from({ length: 200_000 }, (_, index) => `w${index % 4000}-${(index * 7919) % 65521}`).join(" ")),
  );
  const server = createServer((_, response) => {
    response.writeHead(200, { "content-encoding": "gzip" });
    response.write(encoded.subarray(0, encoded.length / 2), () =>
      setTimeout(() => response.socket?.resetAndDestroy(), 20),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const url = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  const sender = createNodeGuardedTransport();
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await sender.send(url, {});
    const read = response.text().then(
      () => "resolved",
      () => "rejected",
    );
    expect(await Promise.race([read, raisedOnce.then(() => "raised")]), `attempt ${attempt}`).toBe("rejected");
  }
  expect(raised).toEqual([]);
});

it("INV-7: a cancelled learned send settles only after its own DNS resolver drains", async () => {
  let drained = false;
  const queries: Array<() => void> = [];
  const query = () =>
    new Promise<never>((_, reject) =>
      queries.push(() => reject(Object.assign(new Error("cancelled"), { code: "ECANCELLED" }))),
    );
  vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(query as never);
  vi.spyOn(Resolver.prototype, "resolve6").mockImplementation(query as never);
  vi.spyOn(Resolver.prototype, "cancel").mockImplementation(() => {
    setTimeout(() => {
      for (const reject of queries.splice(0)) reject();
      drained = true;
    }, 20);
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const controller = new AbortController();
  const reason = new Error("request ended");
  const pending = createNodeGuardedTransport().send(new URL("https://learned.test"), {
    [learnedDestination]: new URL("https://configured.test"),
    signal: controller.signal,
  } as LearnedRequestInit);
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(drained).toBe(true);
});
