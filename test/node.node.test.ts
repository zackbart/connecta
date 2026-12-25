// Node-only: exercises native Node HTTP sockets and a separately bundled workerd isolate.
import { createRequire } from "node:module";
import { build } from "esbuild";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { spawnSync } from "node:child_process";
import { Server, request as httpRequest } from "node:http";
import { fileURLToPath, URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/connectors/api.js";
import { listen, type ListenOptions } from "../src/node.js";
import { quickJsExecutor } from "../src/executors/quickjs.js";
import type { Connecta } from "../src/index.js";
import type { Executor } from "../src/types.js";
import { createTestConnecta, required } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const refusedAtListen = (option: string) =>
  expect.objectContaining({ name: "ConfigError", message: expect.stringMatching(new RegExp(`^listen: ${option} `)) });

describe("Node listen adapter", () => {
  it("INV-7 INV-11: bounds the pre-auth buffer at the core's 4 MiB default over real sockets", async () => {
    const core = createTestConnecta({ connectors: [], admission: { requests: { maxBodyBytes: 8 * 1024 * 1024 } } });
    expect((await core.describeConfig()).limits.requests.maxBodyBytes.value).toBe(8 * 1024 * 1024);
    const forwarded: number[] = [];
    const app = {
      ...core,
      fetch: async (request: Request) => {
        forwarded.push((await request.arrayBuffer()).byteLength);
        return new Response("forwarded");
      },
    };
    const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    try {
      for (const [size, status] of [
        [4 * 1024 * 1024, 200],
        [4 * 1024 * 1024 + 1, 413],
      ]) {
        const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
          method: "POST",
          body: " ".repeat(size!),
        });
        expect(response.status).toBe(status);
        await response.text();
      }
      expect(forwarded).toEqual([4 * 1024 * 1024]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await core.close();
    }
  });

  describe("in-flight body capacity", () => {
    const withServer = async (
      run: (port: number, release: () => void) => Promise<void>,
      options: { hold?: boolean } = {},
    ) => {
      const core = createTestConnecta({ connectors: [] });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const app = {
        ...core,
        fetch: async (request: Request) => {
          const { byteLength } = await request.arrayBuffer();
          if (options.hold && byteLength === 900) await held;
          return new Response(String(byteLength));
        },
      };
      const server = listen(app, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        maxBodyBytes: 1024,
        maxInFlightBodyBytes: 1500,
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      try {
        await run(address.port, release);
      } finally {
        release();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    };
    const post = async (port: number, size: number) => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: " ".repeat(size) });
      await response.text();
      return response;
    };
    const partial = (port: number, declared: number, sent: number, path = "/mcp") => {
      const socket: Socket = connect(port, "127.0.0.1");
      let received = "";
      socket.on("data", (data) => {
        received += String(data);
      });
      socket.on("error", () => {});
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: connecta.example\r\nContent-Length: ${declared}\r\n\r\n${" ".repeat(sent)}`,
      );
      return { socket, received: () => received };
    };
    const refused = (port: number) => vi.waitFor(async () => expect((await post(port, 700)).status).toBe(503));
    const admitted = (port: number) => vi.waitFor(async () => expect((await post(port, 700)).status).toBe(200));

    it("answers 503 past the aggregate cap, to a client still uploading, and frees bytes on completion", async () => {
      await withServer(async (port) => {
        const first = partial(port, 1000, 900);
        await refused(port);

        const second = partial(port, 1000, 700);
        await vi.waitFor(() => expect(second.received()).toMatch(/^HTTP\/1\.1 503 /));
        expect(second.received()).toMatch(/retry-after: 1\r\n/i);
        expect(second.received()).toMatch(/connection: close\r\n/i);

        expect((await post(port, 600)).status).toBe(200);

        first.socket.write(" ".repeat(100));
        await vi.waitFor(() => expect(first.received()).toMatch(/^HTTP\/1\.1 200 /));
        first.socket.destroy();
        second.socket.destroy();
        await admitted(port);
      });
    });

    it("holds a request's bytes until its response finishes", async () => {
      await withServer(
        async (port, release) => {
          const pending = post(port, 900);
          await refused(port);
          release();
          expect((await pending).status).toBe(200);
          await admitted(port);
        },
        { hold: true },
      );
    });

    it("frees a departed client's bytes", async () => {
      await withServer(async (port) => {
        const { socket } = partial(port, 1000, 900);
        await refused(port);
        socket.destroy();
        await admitted(port);
      });
    });

    it.each([false, true])("releases disconnected metadata streams once when cancel settles: %s", async (settles) => {
      let finishCancel = () => {};
      const cancellation = new Promise<void>((resolve) => {
        finishCancel = resolve;
      });
      const cancel = vi.fn(() => (settles ? Promise.resolve() : cancellation));
      const path = "/.well-known/oauth-protected-resource";
      const core = createTestConnecta({
        connectors: [],
        maintainers: [{ namespace: "custom", id: "alice" }],
        auth: [
          {
            kind: "custom",
            activityActorNamespace: "custom",
            authorize: () => ({ ok: false, response: new Response(null, { status: 401 }) }),
            handleMetadata: (request) =>
              new URL(request.url).pathname === `${path}/held`
                ? new Response(
                    new ReadableStream({
                      start(controller) {
                        controller.enqueue(new TextEncoder().encode("started"));
                      },
                      cancel,
                    }),
                  )
                : new Response("probe"),
          },
        ],
      });
      const server = listen(core, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        maxBodyBytes: 1024,
        maxInFlightBodyBytes: 1500,
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const probe = async (size: number) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${path}/probe`, {
          method: "POST",
          body: " ".repeat(size),
        });
        await response.text();
        return response.status;
      };
      const sockets: Socket[] = [];
      try {
        for (let attempt = 1; attempt <= 3; attempt++) {
          const held = partial(address.port, 900, 900, `${path}/held`);
          sockets.push(held.socket);
          await vi.waitFor(() => expect(held.received()).toContain("started"));
          expect(await probe(700)).toBe(503);
          expect(await probe(600)).toBe(200);
          held.socket.destroy();
          await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(attempt));
          expect(await probe(700)).toBe(200);
          const upload = partial(address.port, 1000, 900, `${path}/probe`);
          sockets.push(upload.socket);
          await vi.waitFor(async () => expect(await probe(700)).toBe(503));
          expect(await probe(600)).toBe(200);
          expect(await probe(700)).toBe(503);
          upload.socket.destroy();
          await vi.waitFor(async () => expect(await probe(700)).toBe(200));
        }
        const pipelined = connect(address.port, "127.0.0.1");
        sockets.push(pipelined);
        await once(pipelined, "connect");
        const message = (size: number) =>
          `POST ${path}/held HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${size}\r\n\r\n${" ".repeat(size)}`;
        pipelined.write(message(600) + message(900));
        await vi.waitFor(async () => expect(await probe(1)).toBe(503));
        pipelined.destroy();
        await vi.waitFor(async () => expect(await probe(1024)).toBe(200));
      } finally {
        for (const socket of sockets) socket.destroy();
        finishCancel();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    });

    it("answers 413 to a client still uploading once its body passes maxBodyBytes, and closes the connection", async () => {
      await withServer(async (port) => {
        const upload = partial(port, 4096, 1025);
        await vi.waitFor(() => expect(upload.received()).toMatch(/^HTTP\/1\.1 413 /), { timeout: 10_000 });
        expect(upload.received()).toMatch(/connection: close\r\n/i);
        upload.socket.destroy();
      });
    });

    it("defaults the aggregate cap to 64 MiB when maxBodyBytes is smaller", async () => {
      const core = createTestConnecta({ connectors: [] });
      const app = {
        ...core,
        fetch: async (request: Request) => new Response(String((await request.arrayBuffer()).byteLength)),
      };
      const server = listen(app, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        maxBodyBytes: 40 * 1024 * 1024,
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const held = partial(address.port, 40 * 1024 * 1024, 40 * 1024 * 1024 - 1);
      const room = 67_108_864 - (40 * 1024 * 1024 - 1);
      try {
        await vi.waitFor(async () => expect((await post(address.port, room + 1024)).status).toBe(503), {
          timeout: 30_000,
        });
        expect((await post(address.port, room)).status).toBe(200);
        expect((await post(address.port, room + 1)).status).toBe(503);
      } finally {
        held.socket.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    }, 60_000);

    it("keeps the per-request 413 ahead of the aggregate cap", async () => {
      await withServer(async (port) => {
        expect((await post(port, 1024)).status).toBe(200);
        expect((await post(port, 1025)).status).toBe(413);
      });
    });

    it.each([null, 0, -1, 1.5, Number.NaN, 1023])(
      "refuses maxInFlightBodyBytes %s at listen",
      (maxInFlightBodyBytes) => {
        const core = createTestConnecta({ connectors: [] });
        expect(() =>
          listen(core, {
            port: 0,
            gracefulShutdown: false,
            maxBodyBytes: 1024,
            maxInFlightBodyBytes: maxInFlightBodyBytes as number,
          }),
        ).toThrow(/maxInFlightBodyBytes/);
      },
    );

    it.each([0, -1, Number.NEGATIVE_INFINITY, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1024"])(
      "INV-11: refuses maxBodyBytes %o at listen, whatever maxInFlightBodyBytes allows",
      (maxBodyBytes) => {
        const core = createTestConnecta({ connectors: [] });
        const signalHandlers = process.listenerCount("SIGTERM");
        expect(() =>
          listen(core, {
            port: 0,
            maxBodyBytes: maxBodyBytes as number,
            maxInFlightBodyBytes: 32 * 1024 * 1024,
          }),
        ).toThrow(refusedAtListen("maxBodyBytes"));
        expect(process.listenerCount("SIGTERM")).toBe(signalHandlers);
      },
    );

    it("accepts maxBodyBytes and maxInFlightBodyBytes of 1, serving a 1-byte body and refusing a 2-byte one", async () => {
      const core = createTestConnecta({ connectors: [] });
      const forwarded: number[] = [];
      const app = {
        ...core,
        fetch: async (request: Request) => {
          forwarded.push((await request.arrayBuffer()).byteLength);
          return new Response("forwarded");
        },
      };
      const server = listen(app, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        maxBodyBytes: 1,
        maxInFlightBodyBytes: 1,
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      try {
        expect((await post(address.port, 1)).status).toBe(200);
        expect((await post(address.port, 2)).status).toBe(413);
        expect(forwarded).toEqual([1]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    });

    it("defaults to at least one full body when maxBodyBytes is larger than 64 MiB", async () => {
      const core = createTestConnecta({ connectors: [] });
      const server = listen(core, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        maxBodyBytes: 128 * 1024 * 1024,
      });
      await once(server, "listening");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await core.close();
    });
  });

  describe("idle keep-alive connections", () => {
    const serve = async (keepAliveTimeoutMs?: number) => {
      const core = createTestConnecta({ connectors: [] });
      const server = listen(core, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        ...(keepAliveTimeoutMs === undefined ? {} : { keepAliveTimeoutMs }),
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const stop = async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      };
      return { server, port: address.port, stop };
    };
    const health = async (socket: Socket) => {
      let head = "";
      const onData = (chunk: Buffer) => (head += chunk.toString("latin1"));
      socket.on("data", onData);
      socket.write("GET /health HTTP/1.1\r\nHost: connecta.example\r\n\r\n");
      await vi.waitFor(() => expect(head).toMatch(/\r\n\r\n[\s\S]*\S/));
      socket.removeListener("data", onData);
      return head;
    };

    it("outlasts the 90 s idle pools of common clients, so they close first", async () => {
      const { server, port, stop } = await serve();
      try {
        expect(server.keepAliveTimeout).toBe(100_000);
        expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
        const socket = connect(port, "127.0.0.1");
        await once(socket, "connect");
        expect(await health(socket)).toMatch(/^Keep-Alive: timeout=100\r$/m);
        socket.destroy();
      } finally {
        await stop();
      }
    });

    it("reuses a socket within keepAliveTimeoutMs and closes it once idle past that", async () => {
      const { server, port, stop } = await serve(200);
      try {
        expect(server.keepAliveTimeout).toBe(200);
        const socket = connect(port, "127.0.0.1");
        await once(socket, "connect");
        const closed = once(socket, "close");
        expect(await health(socket)).toMatch(/^HTTP\/1\.1 200 /);
        expect(await health(socket)).toMatch(/^HTTP\/1\.1 200 /);
        await closed;
      } finally {
        await stop();
      }
    });

    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { opened, open };
    };
    const closingServer = async () => {
      const core = createTestConnecta({ connectors: [] });
      const held = gate();
      const responseReady = gate();
      const firstChunk = gate();
      const streamEnd = gate();
      const arrived = new Set<string>();
      let briefs = 0;
      let requests = 0;
      const requestSeen = new Set<() => void>();
      const laterRequest = (after: number) =>
        new Promise<void>((resolve) => {
          const check = () => {
            if (requests <= after) return;
            requestSeen.delete(check);
            resolve();
          };
          requestSeen.add(check);
          check();
        });
      const app = {
        ...core,
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          arrived.add(path);
          if (path === "/brief") {
            briefs += 1;
            const index = requests;
            return new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  controller.enqueue(new TextEncoder().encode("first"));
                  await laterRequest(index);
                  controller.close();
                },
              }),
            );
          }
          if (path === "/held") {
            await held.opened;
            return new Response("held");
          }
          if (path === "/after") return new Response("after");
          if (path === "/delayed") await responseReady.opened;
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                if (path === "/delayed") await firstChunk.opened;
                controller.enqueue(new TextEncoder().encode("first"));
                await streamEnd.opened;
                controller.close();
              },
            }),
          );
        },
      };
      const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
      server.prependListener("request", () => {
        requests += 1;
        for (const check of requestSeen) check();
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const open = async () => {
        const socket = connect(address.port, "127.0.0.1");
        await once(socket, "connect");
        let received = "";
        socket.on("data", (chunk: Buffer) => (received += chunk.toString("latin1")));
        socket.on("error", () => {});
        const closed = new Promise((resolve) => socket.once("close", resolve));
        const send = (path: string) => {
          if (socket.writable) socket.write(`GET ${path} HTTP/1.1\r\nHost: connecta.example\r\n\r\n`);
        };
        return { socket, closed, send, received: () => received };
      };
      const responses = (received: string) => received.split(/(?=^HTTP\/1\.1 )/m);
      const refusedAfterClose = (response: string | undefined) => {
        expect(response).toMatch(/^HTTP\/1\.1 503 /);
        expect(response).toMatch(/^Retry-After: 1\r$/m);
        expect(response).toMatch(/^Connection: close\r$/m);
        expect(response).toMatch(/\r\n\r\nService Unavailable$/);
      };
      const close = () => {
        const started = Date.now();
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        return { closed, started };
      };
      const stop = async () => {
        server.closeAllConnections();
        await core.close();
      };
      return {
        arrived,
        briefs: () => briefs,
        requests: () => requests,
        held,
        responseReady,
        firstChunk,
        streamEnd,
        open,
        close,
        stop,
        responses,
        refusedAfterClose,
      };
    };

    it("closes keep-alive connections whose responses finish after close() instead of idling them", async () => {
      const { arrived, held, streamEnd, open, close, stop } = await closingServer();
      try {
        const waiting = await open();
        waiting.send("/held");
        const streaming = await open();
        streaming.send("/streaming");
        await vi.waitFor(() => expect(arrived).toEqual(new Set(["/held", "/streaming"])));
        await vi.waitFor(() => expect(streaming.received()).toMatch(/first/));
        expect(streaming.received()).toMatch(/^Connection: keep-alive\r$/m);

        const closing = close();
        held.open();
        streamEnd.open();
        await Promise.all([waiting.closed, streaming.closed, closing.closed]);

        expect(Date.now() - closing.started).toBeLessThan(5_000);
        expect(waiting.received()).toMatch(/^HTTP\/1\.1 200 /);
        expect(waiting.received()).toMatch(/\r\nheld\r\n0\r\n\r\n$/);
        expect(streaming.received()).toMatch(/\r\nfirst\r\n0\r\n\r\n$/);
      } finally {
        await stop();
      }
    });

    it("completes admitted pipelined responses behind unsent headers and refuses requests pipelined after close()", async () => {
      const {
        arrived,
        requests,
        responseReady,
        firstChunk,
        streamEnd,
        open,
        close,
        stop,
        responses,
        refusedAfterClose,
      } = await closingServer();
      try {
        const peer = await open();
        peer.send("/delayed");
        peer.send("/after");
        await vi.waitFor(() => expect(arrived).toEqual(new Set(["/delayed", "/after"])));

        const closing = close();
        responseReady.open();
        await new Promise((resolve) => setImmediate(resolve));
        peer.send("/late");
        await vi.waitFor(() => expect(requests()).toBe(3));
        firstChunk.open();
        streamEnd.open();
        await Promise.all([peer.closed, closing.closed]);

        expect(Date.now() - closing.started).toBeLessThan(5_000);
        expect(arrived).toEqual(new Set(["/delayed", "/after"]));
        const answers = responses(peer.received());
        expect(answers).toHaveLength(3);
        expect(answers[0]).toMatch(/^HTTP\/1\.1 200 [\s\S]*\r\nfirst\r\n0\r\n\r\n$/);
        expect(answers[0]).not.toMatch(/^Connection: close\r$/m);
        expect(answers[1]).toMatch(/^HTTP\/1\.1 200 [\s\S]*\r\nafter\r\n0\r\n\r\n$/);
        refusedAfterClose(answers[2]);
      } finally {
        await stop();
      }
    });

    it("bounds close() on a client that keeps pipelining onto a busy socket", async () => {
      const { briefs, requests, open, close, stop, responses, refusedAfterClose } = await closingServer();
      try {
        const peer = await open();
        let answered = 0;
        peer.socket.on("data", () => {
          const started = responses(peer.received()).filter((response) => response.startsWith("HTTP/1.1 ")).length;
          for (; answered < started; answered++) peer.send("/brief");
        });
        peer.send("/brief");
        peer.send("/brief");
        await vi.waitFor(() => expect(briefs()).toBeGreaterThan(5));

        const closing = close();
        const admitted = briefs();
        await Promise.all([peer.closed, closing.closed]);

        expect(Date.now() - closing.started).toBeLessThan(5_000);
        expect(briefs()).toBe(admitted);
        expect(requests()).toBeGreaterThan(admitted);
        const answers = responses(peer.received());
        expect(answers).toHaveLength(admitted + 1);
        for (const answer of answers.slice(0, -1)) {
          expect(answer).toMatch(/^HTTP\/1\.1 200 [\s\S]*\r\nfirst\r\n0\r\n\r\n$/);
        }
        refusedAfterClose(answers.at(-1));
      } finally {
        await stop();
      }
    });

    it("accepts a keepAliveTimeoutMs of exactly one day", async () => {
      const { server, stop } = await serve(86_400_000);
      try {
        expect(server.keepAliveTimeout).toBe(86_400_000);
      } finally {
        await stop();
      }
    });

    it.each([0, -1, 1.5, Number.NaN, 24 * 60 * 60 * 1000 + 1])(
      "refuses keepAliveTimeoutMs %s",
      (keepAliveTimeoutMs) => {
        const core = createTestConnecta({ connectors: [] });
        expect(() => listen(core, { port: 0, gracefulShutdown: false, keepAliveTimeoutMs })).toThrow(
          /keepAliveTimeoutMs/,
        );
      },
    );
  });

  describe("port", () => {
    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 65_536, "8080", null, undefined])(
      "INV-11: refuses port %o at listen",
      (port) => {
        const core = createTestConnecta({ connectors: [] });
        const signalHandlers = process.listenerCount("SIGTERM");
        expect(() => listen(core, { port: port as number })).toThrow(refusedAtListen("port"));
        expect(process.listenerCount("SIGTERM")).toBe(signalHandlers);
      },
    );

    it("binds port 65535", () => {
      const bind = vi.spyOn(Server.prototype, "listen").mockReturnThis();
      listen(createTestConnecta({ connectors: [] }), { port: 65_535, host: "127.0.0.1", gracefulShutdown: false });
      expect(bind.mock.calls).toEqual([[65_535, "127.0.0.1"]]);
    });
  });

  describe("request URL validation", () => {
    const send = async (
      port: number,
      options: { host?: string; proto?: string; path?: string; method?: string; body?: string },
    ) =>
      await new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        const request = httpRequest(
          {
            port,
            host: "127.0.0.1",
            setHost: false,
            method: options.method ?? "GET",
            path: options.path ?? "/mcp",
            headers: {
              Host: options.host ?? "connecta.example",
              ...(options.proto !== undefined ? { "X-Forwarded-Proto": options.proto } : {}),
            },
          },
          (response) => {
            response.resume();
            response.once("end", () =>
              resolve({ status: response.statusCode ?? 0, connection: response.headers.connection }),
            );
          },
        );
        request.once("error", reject);
        request.end(options.body);
      });

    const withServer = async (run: (port: number, seen: string[]) => Promise<void>) => {
      const core = createTestConnecta({ connectors: [], publicUrl: "https://connecta.example" });
      const seen: string[] = [];
      const app = {
        ...core,
        fetch: async (request: Request) => {
          seen.push(request.url);
          return new Response("forwarded");
        },
      };
      const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      try {
        await run(address.port, seen);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    };

    it.each([
      ["a Host with a path", { host: "connecta.example/health?" }],
      ["a Host with a query", { host: "connecta.example?x=" }],
      ["a Host with a fragment", { host: "connecta.example#x" }],
      ["a Host with userinfo", { host: "user@connecta.example" }],
      ["a Host with a backslash", { host: "connecta.example\\x" }],
      ["a Host list", { host: "connecta.example,other.example" }],
      ["an empty Host", { host: "" }],
      ["a Host with a named port", { host: "connecta.example:http" }],
      ["a Host with an empty port", { host: "connecta.example:" }],
      ["a Host with an out-of-range port", { host: "connecta.example:70000" }],
      ["a Host with an invalid IPv4 address", { host: "256.256.256.256" }],
      ["a Host with an invalid IPv6 literal", { host: "[::zz]:8787" }],
      ["an unbracketed IPv6 Host", { host: "::1" }],
      ["an unknown X-Forwarded-Proto", { proto: "javascript" }],
      ["an empty X-Forwarded-Proto", { proto: "" }],
      ["an X-Forwarded-Proto list", { proto: "https,http" }],
      ["an X-Forwarded-Proto carrying a URL", { proto: "https://other.example/" }],
      ["an absolute-form request target", { path: "http://other.example/mcp" }],
      ["an asterisk-form request target", { method: "OPTIONS", path: "*" }],
    ])("answers %s 400 without reaching core", async (_name, options) => {
      await withServer(async (port, seen) => {
        expect(await send(port, options)).toEqual({ status: 400, connection: "close" });
        expect(await send(port, { ...options, method: "POST", body: "{}" })).toMatchObject({ status: 400 });
        expect(seen).toEqual([]);
      });
    });

    it.each([
      [{ host: "connecta.example" }, "http://connecta.example/mcp"],
      [{ host: "CONNECTA.example:8443" }, "http://connecta.example:8443/mcp"],
      [{ host: "connecta_app:8787" }, "http://connecta_app:8787/mcp"],
      [{ host: "127.0.0.1:8787" }, "http://127.0.0.1:8787/mcp"],
      [{ host: "[::1]:8787" }, "http://[::1]:8787/mcp"],
      [{ host: "connecta.example.", proto: "https" }, "https://connecta.example./mcp"],
      [{ proto: "http" }, "http://connecta.example/mcp"],
      [{ proto: "HTTPS" }, "https://connecta.example/mcp"],
      [{ proto: "https", path: "/mcp/pool?x=1&y=/a?b" }, "https://connecta.example/mcp/pool?x=1&y=/a?b"],
      [{ path: "//other.example/mcp" }, "http://connecta.example//other.example/mcp"],
      [{ path: "/\\other.example/mcp" }, "http://connecta.example//other.example/mcp"],
    ])("forwards %j with the URL it names", async (options, url) => {
      await withServer(async (port, seen) => {
        expect((await send(port, options)).status).toBe(200);
        expect(seen).toEqual([url]);
      });
    });
  });

  it.each([undefined, 256])(
    "INV-7: preserves the lower of core and Node adapter body bounds (%s)",
    async (maxBodyBytes) => {
      const core = createTestConnecta({ connectors: [], admission: { requests: { maxBodyBytes: 512 } } });
      const server = listen(core, {
        port: 0,
        host: "127.0.0.1",
        gracefulShutdown: false,
        ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      try {
        const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + " ".repeat(512),
        });
        expect(response.status).toBe(413);
        if (maxBodyBytes === undefined) {
          expect(await response.json()).toEqual({
            jsonrpc: "2.0",
            error: { code: -33006, message: "MCP request body too large." },
          });
        } else expect(await response.text()).toBe("Payload Too Large");
        const health = (await (await core.fetch(new Request("http://127.0.0.1/health"))).json()) as {
          admission: { requests: { active: number } };
        };
        expect(health.admission.requests.active).toBe(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await core.close();
      }
    },
  );

  it("shuts down after auth, adoption, rotation and doctor with an unused socket and live sandbox (INV-7)", () => {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./fixtures/node-shutdown.ts", import.meta.url))],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    expect(child.stdout).toContain("admitted program answered\nadmission closed; sandbox children reaped");
    expect(`${child.stdout}${child.stderr}`).not.toContain("shutdown timed out");
    expect(Number(child.stdout.match(/shutdown ms ([\d.]+)/)?.[1])).toBeLessThan(10_000);
    for (const pid of child.stdout.matchAll(/sandbox pid (\d+)/g)) {
      expect(() => process.kill(Number(pid[1]), 0)).toThrow();
    }
  }, 65_000);

  it("leaves no sandbox child running once the process has exited while a guest spins", async () => {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("./fixtures/node-exit-spinning-sandbox.ts", import.meta.url))],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(1);
    expect(child.stdout).toContain("exiting while the guest spins");
    const pids = [...child.stdout.matchAll(/sandbox pid (\d+)/g)].map((match) => Number(match[1]));
    expect(pids.length).toBeGreaterThan(0);
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 5_000, interval: 50 });
  }, 40_000);

  it.each([
    ["short", 1_500, 0],
    ["long", 6_000, 0],
    ["sse", 1_500, 0],
    ["pipeline", 1_500, 0],
    ["unused", 0, 0],
    ["partial", 0, 0],
    ["error", 1_500, 0],
    ["deadline", 350, 1],
  ] as const)(
    "INV-7: drains %s with a non-closing keepalive peer in a bounded time",
    (mode, duration, code) => {
      const child = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./fixtures/node-response-drain.ts", import.meta.url)), mode],
        { encoding: "utf8", timeout: 20_000 },
      );
      expect(child.error, child.stderr).toBeUndefined();
      expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(code);
      expect(child.stdout).toContain(`peer verified ${mode}`);
      const result = JSON.parse(child.stdout.split("\n").find((line) => line.startsWith('{"mode"'))!);
      console.info("shutdown observation", result);
      expect(result).toMatchObject({ mode, code });
      expect(result.elapsed).toBeLessThan(duration + 1_500);
      if (duration) expect(result.elapsed).toBeGreaterThanOrEqual(duration - 100);
      expect(child.stderr.includes("shutdown timed out")).toBe(mode === "deadline");
      expect(`${child.stdout}${child.stderr}`).not.toContain("PRIVATE_STREAM_FAILURE");
    },
    25_000,
  );

  it("logs an application failure before its response starts and answers 500 without its message", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = {
      fetch: async () => {
        throw new Error("PRIVATE_APPLICATION_FAILURE");
      },
      close: async () => {},
    } as unknown as Connecta;
    const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
      expect(error.mock.calls.map(([message]) => message)).toEqual(["[connecta] request failed"]);
      expect(JSON.stringify(error.mock.calls)).not.toContain("PRIVATE_APPLICATION_FAILURE");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends each Set-Cookie of a response as its own header line, in order, beside its other headers", async () => {
    const cookies: Record<string, string[]> = {
      "/none": [],
      "/one": ["__session=abc; Path=/; HttpOnly"],
      "/two": ["__session=abc; Path=/; HttpOnly", "__client_uat=123; Path=/"],
      "/three": ["a=1; Path=/", "b=2; Path=/; Secure", "c=3; Path=/; SameSite=Lax"],
      "/expires": ["gone=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/", "kept=yes; Max-Age=60"],
    };
    const app = {
      fetch: async (request: Request) => {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("vary", "accept");
        for (const cookie of cookies[new URL(request.url).pathname]!) headers.append("set-cookie", cookie);
        headers.append("vary", "origin");
        headers.append("cache-control", "no-store");
        headers.append("cache-control", "private");
        return new Response("ok", { headers });
      },
      close: async () => {},
    } as unknown as Connecta;
    const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const lines = (path: string) =>
      new Promise<Array<[string, string]>>((resolve, reject) => {
        httpRequest({ host: "127.0.0.1", port, path, agent: false }, (response) => {
          response.resume();
          const raw = response.rawHeaders;
          const pairs: Array<[string, string]> = [];
          for (let index = 0; index < raw.length; index += 2) pairs.push([raw[index]!.toLowerCase(), raw[index + 1]!]);
          response.once("end", () =>
            resolve(
              pairs.filter(
                ([name]) => !["date", "connection", "keep-alive", "transfer-encoding", "content-length"].includes(name),
              ),
            ),
          );
        })
          .once("error", reject)
          .end();
      });
    try {
      for (const [path, sent] of Object.entries(cookies)) {
        const received = await lines(path);
        expect(
          received.filter(([name]) => name === "set-cookie").map(([, value]) => value),
          path,
        ).toEqual(sent);
        expect(
          received.filter(([name]) => name !== "set-cookie"),
          path,
        ).toEqual([
          ["cache-control", "no-store, private"],
          ["content-type", "text/plain"],
          ["vary", "accept, origin"],
        ]);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("a response body that fails while it streams", () => {
    type BodyEnd =
      | "fails-before-first-chunk"
      | "fails-after-first-chunk"
      | "client-leaves-after-first-chunk"
      | "fails-because-the-client-left";

    async function streamBody(end: BodyEnd): Promise<{ received: string; logged: unknown[][] }> {
      const logged: unknown[][] = [];
      for (const level of ["error", "warn", "info", "log", "debug"] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push([level, ...args]));
      }
      let failBody!: () => void;
      const bodyFails = new Promise<void>((resolve) => {
        failBody = resolve;
      });
      let markCancelled!: () => void;
      const bodyCancelled = new Promise<void>((resolve) => {
        markCancelled = resolve;
      });
      const app = {
        fetch: async (request: Request) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                if (end === "fails-before-first-chunk") {
                  controller.error(new RangeError("PRIVATE_STREAM_FAILURE"));
                  return;
                }
                controller.enqueue(new TextEncoder().encode("first-chunk"));
                if (end === "fails-because-the-client-left") {
                  request.signal.addEventListener("abort", () => {
                    controller.error(new RangeError("PRIVATE_STREAM_FAILURE"));
                    markCancelled();
                  });
                  return;
                }
                void bodyFails.then(() => controller.error(new RangeError("PRIVATE_STREAM_FAILURE")));
              },
              cancel: () => markCancelled(),
            }),
            { headers: { "content-type": "text/plain" } },
          ),
        close: async () => {},
      } as unknown as Connecta;
      const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
      const serverSocketClosed = new Promise<void>((resolve) => {
        server.once("connection", (serverSocket: Socket) => serverSocket.once("close", () => resolve()));
      });
      await once(server, "listening");
      const { port } = server.address() as { port: number };
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.setEncoding("utf8");
      let received = "";
      socket.on("data", (chunk: string) => {
        received += chunk;
        if (!received.includes("first-chunk")) return;
        if (end === "client-leaves-after-first-chunk" || end === "fails-because-the-client-left") socket.destroy();
        else failBody();
      });
      socket.write("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      try {
        await Promise.all([once(socket, "close"), serverSocketClosed]);
        if (end !== "fails-before-first-chunk" && end !== "fails-after-first-chunk") await bodyCancelled;
        await new Promise((resolve) => setImmediate(resolve));
        return { received, logged };
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    it("logs one request failure at error and closes the connection after the chunk already sent", async () => {
      const { received, logged } = await streamBody("fails-after-first-chunk");
      expect(received.startsWith("HTTP/1.1 200 OK\r\n")).toBe(true);
      expect(received.endsWith("\r\n\r\nb\r\nfirst-chunk\r\n")).toBe(true);
      expect(received).not.toContain("PRIVATE_STREAM_FAILURE");
      expect(logged).toEqual([["error", "[connecta] request failed", { errorClass: "RangeError" }]]);
    });

    it("logs one request failure at error and closes the connection when no chunk was sent", async () => {
      const { received, logged } = await streamBody("fails-before-first-chunk");
      expect(received).toBe("");
      expect(logged).toEqual([["error", "[connecta] request failed", { errorClass: "RangeError" }]]);
    });

    it("logs nothing when the client leaves while the body streams", async () => {
      const { received, logged } = await streamBody("client-leaves-after-first-chunk");
      expect(received.endsWith("\r\n\r\nb\r\nfirst-chunk\r\n")).toBe(true);
      expect(logged).toEqual([]);
    });

    it("logs nothing when the body fails because the client left", async () => {
      const { received, logged } = await streamBody("fails-because-the-client-left");
      expect(received.endsWith("\r\n\r\nb\r\nfirst-chunk\r\n")).toBe(true);
      expect(logged).toEqual([]);
    });
  });

  describe("graceful shutdown by default", () => {
    afterEach(() => vi.useRealTimers());

    const deferred = <T = void>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => (resolve = settle));
      return { promise, resolve };
    };
    const executeCode = (code: string) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "execute_code", arguments: { code } },
      });
    const post = (port: number, body: string) =>
      new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/mcp",
            agent: false,
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "Content-Length": Buffer.byteLength(body),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
          },
        )
          .on("error", reject)
          .end(body);
      });
    const chunkedBody = (message: string) => {
      let rest = message.slice(message.indexOf("\r\n\r\n") + 4);
      let body = "";
      for (let size = parseInt(rest, 16); size > 0; size = parseInt(rest, 16)) {
        const start = rest.indexOf("\r\n") + 2;
        body += rest.slice(start, start + size);
        rest = rest.slice(start + size + 2);
      }
      return body;
    };
    const admissionOf = async (connecta: Connecta) =>
      ((await (await connecta.fetch(new Request("http://127.0.0.1/health"))).json()) as { admission: any }).admission;
    const holdConnector = (handler: (step: number) => Promise<unknown>) =>
      api("hold", {
        description: "Hold a step until the test releases it",
        callAdmission: { rules: [{ maxConcurrency: 1 }] },
        tools: [
          {
            name: "read",
            description: "Read one step",
            annotations: { readOnlyHint: true },
            inputSchema: { type: "object", properties: { step: { type: "number" } } },
            handler: (args) => handler((args as { step: number }).step),
          },
        ],
      });
    const listenForSignals = (app: Connecta, options: Partial<ListenOptions> = {}) => {
      const handlers = new Map<string, () => void>();
      const on = vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
        handlers.set(event, handler);
        return process;
      }) as typeof process.on);
      const exited = deferred<unknown>();
      const exit = vi.spyOn(process, "exit").mockImplementation(((code?: unknown) => {
        exited.resolve(code);
      }) as typeof process.exit);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const server = listen(app, { port: 0, host: "127.0.0.1", ...options });
      on.mockRestore();
      return {
        server,
        exit,
        exited: exited.promise,
        info,
        warn,
        signal: (name: "SIGTERM" | "SIGINT") => required(handlers.get(name))(),
      };
    };

    it.each(["SIGTERM", "SIGINT"] as const)(
      "INV-7: on %s lets an admitted QuickJS program finish its tool work and later calls, then closes admission and exits 0",
      async (first) => {
        const started = deferred();
        const release = deferred();
        const steps: number[] = [];
        const connecta = createTestConnecta({
          connectors: [
            holdConnector(async (step) => {
              steps.push(step);
              if (step === 1) {
                started.resolve();
                await release.promise;
              }
              return { step, value: `answer ${step}` };
            }),
          ],
          auth: [],
          publicUrl: "http://127.0.0.1",
          executor: quickJsExecutor({ concurrency: 1 }),
        });
        const { server, exit, exited, info, signal } = listenForSignals(connecta);
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        const answer = post(
          port,
          executeCode(
            'async () => [await connecta.call("hold.read", { step: 1 }), await connecta.call("hold.read", { step: 2 })]',
          ),
        );
        await started.promise;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const closed = once(server, "close");
        signal(first);
        signal("SIGTERM");
        signal("SIGINT");
        await vi.advanceTimersByTimeAsync(9_999);
        const draining = await admissionOf(connecta);
        const exitsBeforeRelease = [...exit.mock.calls];
        release.resolve();
        const { status, body } = await answer;
        expect(status).toBe(200);
        const { structuredContent } = JSON.parse(body).result;
        expect(structuredContent.error).toBeUndefined();
        expect(structuredContent.result).toEqual([
          { data: { step: 1, value: "answer 1" }, format: "json" },
          { data: { step: 2, value: "answer 2" }, format: "json" },
        ]);
        expect(steps).toEqual([1, 2]);
        expect(exitsBeforeRelease).toEqual([]);
        expect(draining).toMatchObject({
          requests: { closed: true },
          code: { closed: false },
          downstreamCalls: { aggregate: { closed: false } },
        });
        await closed;
        expect(await exited).toBe(0);
        expect(await admissionOf(connecta)).toMatchObject({
          requests: { closed: true },
          code: { closed: true, active: 0 },
          downstreamCalls: { aggregate: { closed: true } },
        });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(exit.mock.calls).toEqual([[0]]);
        expect(info.mock.calls).toEqual([[`[connecta] ${first} received, draining`]]);
      },
      30_000,
    );

    it("INV-7: admits a downstream call an admitted program makes after SIGTERM, answers 503 to a request sent after it, and closes admission only once deferred work settles", async () => {
      const running = deferred();
      const proceed = deferred();
      const deferredWork = deferred();
      const executor: Executor = {
        async execute(_code, providers) {
          running.resolve();
          await proceed.promise;
          const call = required(providers.find((provider) => provider.name === "connecta")!.fns.call);
          return { result: await call("hold.read", { step: 7 }) };
        },
      };
      const connecta = createTestConnecta({
        connectors: [holdConnector(async (step) => ({ step, value: "downstream answer" }))],
        auth: [],
        publicUrl: "http://127.0.0.1",
        executor,
      });
      const { server, exit, exited, signal } = listenForSignals({
        ...connecta,
        fetch: (request, env, ctx) => {
          (ctx as { waitUntil(promise: Promise<unknown>): void }).waitUntil(deferredWork.promise);
          return connecta.fetch(request, env, ctx);
        },
      });
      await once(server, "listening");
      const { port } = server.address() as { port: number };
      const closed = once(server, "close");
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      socket.setEncoding("utf8");
      let received = "";
      socket.on("data", (chunk: string) => (received += chunk));
      const body = executeCode("async () => 0");
      socket.write(
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
          `Accept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      await running.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      signal("SIGTERM");
      const later = once(server, "request");
      socket.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      await later;
      await vi.advanceTimersByTimeAsync(9_999);
      proceed.resolve();
      await once(socket, "close");
      const [admitted, refused, ...rest] = received.split(/(?=HTTP\/1\.1 \d{3} )/);
      expect(rest).toEqual([]);
      expect(admitted).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
      const { structuredContent } = JSON.parse(chunkedBody(required(admitted))).result;
      expect(structuredContent.error).toBeUndefined();
      expect(structuredContent.result).toEqual({ data: { step: 7, value: "downstream answer" }, format: "json" });
      expect(refused).toMatch(/^HTTP\/1\.1 503 Service Unavailable\r\n/);
      expect(refused).toContain("\r\nRetry-After: 1\r\n");
      expect(refused).toContain("\r\nConnection: close\r\n");
      expect(refused!.endsWith("\r\n\r\nService Unavailable")).toBe(true);
      await closed;
      await vi.advanceTimersByTimeAsync(0);
      expect(exit).not.toHaveBeenCalled();
      expect(await admissionOf(connecta)).toMatchObject({
        requests: { closed: true },
        code: { closed: false },
        downstreamCalls: { aggregate: { closed: false } },
      });
      deferredWork.resolve();
      expect(await exited).toBe(0);
      expect(await admissionOf(connecta)).toMatchObject({
        code: { closed: true },
        downstreamCalls: { aggregate: { closed: true } },
      });
    });

    it.each([
      ["the app createConnecta returns", (app: Connecta) => app],
      ["a copy with its own close", (app: Connecta) => ({ ...app, close: () => app.close() })],
      ["a copy with a bound close", (app: Connecta) => ({ ...app, close: app.close.bind(app) })],
    ])(
      "INV-7: answers a queued request 503 at once on SIGTERM while the admitted one finishes, for %s",
      async (_shape, shape) => {
        const running = deferred();
        const proceed = deferred();
        const executor: Executor = {
          async execute() {
            running.resolve();
            await proceed.promise;
            return { result: "admitted answer" };
          },
        };
        const connecta = createTestConnecta({
          connectors: [],
          auth: [],
          publicUrl: "http://127.0.0.1",
          executor,
          admission: { requests: { concurrency: 1, maxQueueSize: 1, queueTimeoutMs: 60_000 } },
        });
        const { server, exited, signal } = listenForSignals(shape(connecta));
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        const admitted = post(port, executeCode("async () => 0"));
        await running.promise;
        const waiting = [post(port, executeCode("async () => 1")), post(port, executeCode("async () => 2"))];
        const overflow = await Promise.race(waiting);
        expect(overflow.status).toBe(503);
        expect(JSON.parse(overflow.body).error.data.code).toBe("server_overloaded");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        signal("SIGTERM");
        expect((await admissionOf(connecta)).requests).toMatchObject({
          active: 1,
          queued: 0,
          closed: true,
          totals: { admitted: 1, queued: 1, closed: 1 },
        });
        const [first, second] = await Promise.all(waiting);
        const queued = first === overflow ? second : first;
        expect(queued).toEqual({
          status: 503,
          body: JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -33002,
              message: "Server is shutting down.",
              data: { code: "server_shutting_down", retryable: false },
            },
          }),
        });
        proceed.resolve();
        const answer = await admitted;
        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.body).result.structuredContent.result).toBe("admitted answer");
        expect(await exited).toBe(0);
        expect((await admissionOf(connecta)).code).toMatchObject({ closed: true });
      },
    );

    it("INV-7: ends at shutdownTimeoutMs with exit 1 when an admitted program never finishes", async () => {
      const started = deferred();
      const connecta = createTestConnecta({
        connectors: [
          holdConnector(() => {
            started.resolve();
            return new Promise(() => {});
          }),
        ],
        auth: [],
        publicUrl: "http://127.0.0.1",
        executor: quickJsExecutor({ concurrency: 1 }),
      });
      const { server, exit, warn, signal } = listenForSignals(connecta, { shutdownTimeoutMs: 500 });
      await once(server, "listening");
      const { port } = server.address() as { port: number };
      const answer = post(port, executeCode('async () => connecta.call("hold.read", { step: 1 })')).catch(
        (error: unknown) => error,
      );
      await started.promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      signal("SIGTERM");
      try {
        await vi.advanceTimersByTimeAsync(499);
        expect(exit).not.toHaveBeenCalled();
        expect((await admissionOf(connecta)).code).toMatchObject({ active: 1, closed: false });
        await vi.advanceTimersByTimeAsync(1);
        expect(exit.mock.calls).toEqual([[1]]);
        expect(warn.mock.calls).toEqual([["[connecta] shutdown timed out, exiting"]]);
      } finally {
        vi.useRealTimers();
        const drained = new Promise<void>((resolve) =>
          exit.mockImplementation((() => resolve()) as typeof process.exit),
        );
        server.closeAllConnections();
        await connecta.close();
        await answer;
        await drained;
      }
    });

    it.each([
      ["rejects", () => Promise.reject(new Error("close failed")), 0],
      [
        "throws",
        () => {
          throw new Error("close failed");
        },
        0,
      ],
      ["never settles", () => new Promise<void>(() => {}), 1],
    ] as const)("INV-7: exits exactly once when the app's close() %s after the drain", async (_name, close, code) => {
      const app = { fetch: async () => new Response("ok"), close: vi.fn(close) } as unknown as Connecta;
      const { server, exit, signal } = listenForSignals(app);
      await once(server, "listening");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closed = once(server, "close");
      signal("SIGTERM");
      await closed;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(app.close).toHaveBeenCalledTimes(1);
      expect(exit.mock.calls).toEqual(code === 0 ? [[0]] : []);
      await vi.advanceTimersByTimeAsync(20_001);
      expect(exit.mock.calls).toEqual([[code]]);
    });

    it("INV-7: drains and exits 0 once when the signal arrives before the server is listening", async () => {
      const connecta = createTestConnecta({ connectors: [], auth: [], publicUrl: "http://127.0.0.1" });
      const { exited, signal } = listenForSignals(connecta);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      signal("SIGTERM");
      expect(await exited).toBe(0);
      expect(await admissionOf(connecta)).toMatchObject({ requests: { closed: true }, code: { closed: true } });
    });

    it("INV-7: close() called directly refuses new requests and ends a running QuickJS program at once", async () => {
      const started = deferred();
      const connecta = createTestConnecta({
        connectors: [
          holdConnector(() => {
            started.resolve();
            return new Promise(() => {});
          }),
        ],
        auth: [],
        publicUrl: "http://127.0.0.1",
        executor: quickJsExecutor({ concurrency: 1 }),
      });
      const mcp = (code: string) =>
        connecta.fetch(
          new Request("http://127.0.0.1/mcp", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: executeCode(code),
          }),
        );
      const running = mcp('async () => connecta.call("hold.read", { step: 1 })');
      await started.promise;
      await connecta.close();
      const ended = (await (await running).json()) as any;
      expect(ended.result.structuredContent.error).toMatchObject({ code: "executor_closed" });
      const refused = await mcp("async () => 1");
      expect(refused.status).toBe(503);
      expect(((await refused.json()) as any).error.data).toEqual({ code: "server_shutting_down", retryable: false });
      expect(await admissionOf(connecta)).toMatchObject({
        requests: { closed: true },
        code: { closed: true, active: 0 },
        downstreamCalls: { aggregate: { closed: true } },
      });
      await connecta.close();
    });

    it.each(["SIGTERM", "SIGINT"] as const)(
      "INV-7: on %s exits 0 only once deferred work settles, and otherwise forces exit at the 10 s default",
      async (signal) => {
        const handlers = new Map<string, () => void>();
        vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
          handlers.set(event, handler);
          return process;
        }) as typeof process.on);
        const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
        vi.spyOn(console, "info").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const shutDown = async (settle: boolean) => {
          let settleDeferred!: () => void;
          const app = {
            fetch: async (_request: Request, _env: unknown, ctx: { waitUntil(promise: Promise<unknown>): void }) => {
              ctx.waitUntil(new Promise<void>((resolve) => (settleDeferred = resolve)));
              return new Response("ok");
            },
            close: async () => {},
          } as unknown as Connecta;
          handlers.clear();
          exit.mockClear();
          const server = listen(app, { port: 0, host: "127.0.0.1" });
          await once(server, "listening");
          const { port } = server.address() as { port: number };
          const status = await new Promise<number | undefined>((resolve, reject) => {
            httpRequest({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode));
            })
              .on("error", reject)
              .end();
          });
          expect(status).toBe(200);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const closed = once(server, "close");
          required(handlers.get(signal))();
          await closed;
          await vi.advanceTimersByTimeAsync(9_999);
          expect(exit).not.toHaveBeenCalled();
          if (settle) settleDeferred();
          await vi.advanceTimersByTimeAsync(settle ? 0 : 1);
          expect(exit.mock.calls).toEqual([[settle ? 0 : 1]]);
          await vi.advanceTimersByTimeAsync(20_000);
          expect(exit.mock.calls).toEqual([[settle ? 0 : 1]]);
          vi.useRealTimers();
        };
        await shutDown(true);
        await shutDown(false);
      },
    );

    it.each([1, 86_400_000])("forces exit at a shutdownTimeoutMs of %s and not before", async (shutdownTimeoutMs) => {
      const handlers = new Map<string, () => void>();
      vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
        handlers.set(event, handler);
        return process;
      }) as typeof process.on);
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const app = { fetch: async () => new Response("ok"), close: () => new Promise<void>(() => {}) };
      const server = listen(app as unknown as Connecta, { port: 0, host: "127.0.0.1", shutdownTimeoutMs });
      await once(server, "listening");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closed = once(server, "close");
      required(handlers.get("SIGTERM"))();
      await closed;
      await vi.advanceTimersByTimeAsync(shutdownTimeoutMs - 1);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit.mock.calls).toEqual([[1]]);
    });

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 86_400_001, "10000"])(
      "INV-11: refuses shutdownTimeoutMs %o at listen, with or without graceful shutdown",
      (shutdownTimeoutMs) => {
        const core = createTestConnecta({ connectors: [] });
        const signalHandlers = process.listenerCount("SIGTERM");
        for (const gracefulShutdown of [true, false]) {
          expect(() =>
            listen(core, { port: 0, gracefulShutdown, shutdownTimeoutMs: shutdownTimeoutMs as number }),
          ).toThrow(refusedAtListen("shutdownTimeoutMs"));
        }
        expect(process.listenerCount("SIGTERM")).toBe(signalHandlers);
      },
    );
  });

  describe("the response ceiling on Node", () => {
    const stalled = () => {
      let calls = 0;
      const connector = api("slow", {
        description: "Never answers",
        tools: [
          {
            name: "write",
            description: "Hang",
            annotations: { readOnlyHint: false },
            inputSchema: { type: "object" },
            handler: () => {
              calls++;
              return new Promise(() => {});
            },
          },
        ],
      });
      const connecta = createTestConnecta({
        connectors: [connector],
        auth: [],
        publicUrl: "http://127.0.0.1",
        execute: { watchdogMs: 2_000 },
      });
      return { connecta, calls: () => calls };
    };
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "call_destructive_tool",
        arguments: { address: "slow.write", args: {}, timeoutMs: 600_000 },
      },
    });
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

    it("counts a slow upload, so the answer still beats the client's timer", async () => {
      const { connecta } = stalled();
      const server = listen(connecta, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listen address.");
      try {
        const request = httpRequest({
          host: "127.0.0.1",
          port: address.port,
          method: "POST",
          path: "/mcp",
          headers: { ...headers, "Content-Length": Buffer.byteLength(call) },
        });
        const answered = once(request, "response");
        request.write(call.slice(0, 10));
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const uploaded = Date.now();
        request.end(call.slice(10));
        const [response] = (await answered) as [NodeJS.ReadableStream];
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk as Buffer);
        expect(Date.now() - uploaded).toBeLessThan(1_500);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        expect(body.result.structuredContent.error).toMatchObject({ code: "write_outcome_unknown", retryable: false });
      } finally {
        await connecta.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("INV-4: takes arrival from the host's context, never from the request", async () => {
      const { connecta, calls } = stalled();
      const mcp = (extra: Record<string, string> = {}) =>
        new Request("http://127.0.0.1/mcp", { method: "POST", headers: { ...headers, ...extra }, body: call });
      const longAgo = Date.now() - 60_000;
      const context = { waitUntil: () => {}, requestArrivedAt: longAgo };
      const refused = (await (await connecta.fetch(mcp(), undefined, context)).json()) as any;
      expect(refused.result.structuredContent.error).toMatchObject({
        code: "timeout",
        retryable: true,
        details: { stage: "response ceiling" },
      });
      expect(calls()).toBe(0);
      const forged = connecta.fetch(mcp({ requestArrivedAt: String(longAgo), "request-arrived-at": String(longAgo) }));
      const body = (await (await forged).json()) as any;
      expect(body.result.structuredContent.error.code).toBe("write_outcome_unknown");
      expect(calls()).toBe(1);
      await connecta.close();
    });

    it("INV-4: never extends the response ceiling for a host arrival stamp in the future", async () => {
      const { connecta, calls } = stalled();
      const started = Date.now();
      const context = { waitUntil: () => {}, requestArrivedAt: started + 60_000 };
      const request = new Request("http://127.0.0.1/mcp", { method: "POST", headers, body: call });
      const body = (await (await connecta.fetch(request, undefined, context)).json()) as any;
      expect(body.result.structuredContent.error.code).toBe("write_outcome_unknown");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(calls()).toBe(1);
      await connecta.close();
    });
  });

  it("propagates a real MCP socket disconnect into execute_code host calls", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const connector = api("slow", {
      description: "Slow read-only operation",
      tools: [
        {
          name: "wait",
          description: "Wait until cancelled",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object" },
          handler: (_args, ctx) => {
            observedSignal = ctx.signal;
            markStarted();
            return new Promise((_, reject) => {
              ctx.signal?.addEventListener("abort", () => reject(ctx.signal?.reason), { once: true });
            });
          },
        },
      ],
    });
    const executor: Executor = {
      async execute(_code, providers) {
        const value = await required(providers.find((provider) => provider.name === "connecta")!.fns.call)(
          "slow.wait",
          {},
        );
        return { result: value };
      },
    };
    const connecta = createTestConnecta({
      connectors: [connector],
      auth: [],
      executor,
      publicUrl: "http://127.0.0.1",
    });
    const server = listen(connecta, {
      port: 0,
      host: "127.0.0.1",
      gracefulShutdown: false,
    });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP listen address.");
    }
    const request = httpRequest({
      host: "127.0.0.1",
      port: address.port,
      method: "POST",
      path: "/mcp",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    request.on("error", () => {});
    request.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "execute_code",
          arguments: { code: 'async () => connecta.call("slow.wait", {})' },
        },
      }),
    );
    await started;
    request.destroy();
    await viWaitForAbort(() => observedSignal?.aborted === true);
    expect(observedSignal?.reason).toBeInstanceOf(Error);
    await viWaitForAbort(async () => {
      const health = await connecta.fetch(new Request("http://127.0.0.1/health"));
      const body = (await health.json()) as any;
      return body.admission.requests.active === 0 && body.admission.code.active === 0;
    });
    await connecta.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errorLog).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });
});

async function viWaitForAbort(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Request signal was not aborted.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

it("INV-7: a body-held permit hands native I/O to its queued workerd request", async () => {
  const requireWrangler = createRequire(import.meta.resolve("wrangler"));
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = requireWrangler("miniflare");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/router-queue-worker.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser", "import"],
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2025-01-01",
      compatibilityFlags: [
        "nodejs_compat",
        "enable_request_signal",
        "enable_weak_ref",
        "unhandled_rejection_after_microtask_checkpoint",
      ],
      log: new Log(LogLevel.NONE),
      outboundService: (request: Request) => new Response("native:" + new URL(request.url).pathname),
    }),
  );
  try {
    // Upstream: https://github.com/nodejs/undici/blob/v7.30.2/lib/web/fetch/body.js#L29-L34 cancels an unread body once its Response is collected, and Miniflare's dispatchFetch drops that Response for a copy sharing the body
    const heldText = (await worker.dispatchFetch("https://connecta.test/mcp")).text();
    let settled = false;
    const waiting = worker
      .dispatchFetch("https://connecta.test/mcp", {
        method: "POST",
        headers: { "x-queue-waiter": "yes" },
        body: "waiter-owned",
      })
      .then(async (response: Response) => {
        settled = true;
        return { status: response.status, body: await response.text() };
      });
    const state = async () =>
      (await (await worker.dispatchFetch("https://connecta.test/queue-state")).json()) as {
        secondReads: number;
        waiterArrived: boolean;
      };
    await expect.poll(async () => (await state()).waiterArrived).toBe(true);
    expect(settled).toBe(false);
    expect(await state()).toEqual({ secondReads: 0, waiterArrived: true });
    await (await worker.dispatchFetch("https://connecta.test/queue-release")).text();
    expect(await heldText).toBe("held");
    expect(await waiting).toEqual({ status: 401, body: "native:/waiter-owned" });
    expect(await state()).toEqual({ secondReads: 1, waiterArrived: true });
  } finally {
    await worker.dispose();
  }
}, 30_000);

it("INV-7: a refused credential save raises no unhandled rejection on workerd that reports one before adoption", async () => {
  const requireWrangler = createRequire(import.meta.resolve("wrangler"));
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = requireWrangler("miniflare");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/credential-refusal-worker.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser", "import"],
    external: ["node:*"],
    write: false,
    logLevel: "silent",
  });
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat", "no_unhandled_rejection_after_microtask_checkpoint"],
      log: new Log(LogLevel.NONE),
    }),
  );
  try {
    expect(await (await worker.dispatchFetch("https://connecta.test/")).json()).toEqual({
      refusals: ['Credential field "value" cannot be empty', "Credential cannot exceed 16384 bytes"],
      reported: ["adopted after the gap"],
    });
  } finally {
    await worker.dispose();
  }
}, 30_000);

it("a rejected waitUntil promise leaves no unhandled rejection and the server keeps serving", async () => {
  const core = createTestConnecta({ connectors: [] });
  const reasons: unknown[] = [];
  const onRejection = (reason: unknown) => reasons.push(reason);
  process.on("unhandledRejection", onRejection);
  const app = {
    ...core,
    fetch: async (request: Request, _env?: unknown, ctx?: unknown) => {
      const lifetime = ctx as { waitUntil(promise: Promise<unknown>): void };
      if (new URL(request.url).pathname === "/fail")
        lifetime.waitUntil(Promise.reject(new Error("deferred work failed")));
      return new Response("ok");
    },
  };
  const server = listen(app, { port: 0, host: "127.0.0.1", gracefulShutdown: false });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  try {
    expect((await fetch(`http://127.0.0.1:${address.port}/fail`)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await fetch(`http://127.0.0.1:${address.port}/health`)).status).toBe(200);
    expect(reasons).toEqual([]);
  } finally {
    process.off("unhandledRejection", onRejection);
    server.close();
  }
});
