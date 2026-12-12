import { Server } from "node:http";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Connecta } from "./index.js";
import { failureRecord, logFailure } from "./operator-record.js";
import { configureGuardedTransport } from "./guarded-transport.js";
import { createNodeGuardedTransport } from "./http/node-transport.js";
import { CONFIG_DEFAULTS } from "./config-defaults.js";
import { ConfigError } from "./config-schema.js";
import { closeRequestAdmission } from "./request-admission-close.js";

const DEFAULT_MAX_BODY_BYTES = CONFIG_DEFAULTS.admission.requests.maxBodyBytes;
const DEFAULT_MAX_IN_FLIGHT_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 100_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PORT = 65_535;

export interface ListenOptions {
  /** TCP port, a whole number from 0 to 65535; 0 binds a free port the system picks. */
  port: number;
  /** Explicit HTTP(S) CONNECT proxy for owned outbound sends. Never read from the environment. */
  proxy?: string;
  /** Interface to bind. Defaults to Node's own (all interfaces). */
  host?: string;
  /** Pre-auth buffer cap, independent of the authenticated MCP cap: a whole number of bytes, at least 1. Default 4 MiB. */
  maxBodyBytes?: number;
  /**
   * Cap on the body bytes all in-flight requests hold together, counted as
   * each arrives and released when its response finishes or its client leaves.
   * Past it a request is answered 503 with `Retry-After`. Default 64 MiB, or
   * `maxBodyBytes` when larger. May not be below `maxBodyBytes`.
   */
  maxInFlightBodyBytes?: number;
  /**
   * How long an idle keep-alive connection stays open for its next request.
   * Default 100s, longer than common client and proxy idle pools, so a pooled
   * socket is not reused just as the server closes it. Node's own 5s default
   * loses such a request as a reset. At most one day.
   */
  keepAliveTimeoutMs?: number;
  /**
   * Stop accepting connections on SIGTERM/SIGINT, let in-flight requests
   * finish, drain deferred work, then exit. Default true — Docker sends
   * SIGTERM on every `compose up` recreate and Node's default is to die
   * mid-request. Set false to install your own handlers.
   */
  gracefulShutdown?: boolean;
  /** Shutdown deadline before forcing exit, from 1 ms to one day. Default 10s (Docker's own grace). */
  shutdownTimeoutMs?: number;
}

const BODY_TOO_LARGE = Symbol("body-too-large");
const BODIES_AT_CAPACITY = Symbol("bodies-at-capacity");

const REQUEST_HOST = /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

class InvalidRequestUrl extends Error {}

function requestUrl(req: IncomingMessage): string {
  const host = req.headers.host ?? "localhost";
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  const target = req.url ?? "/";
  if (!REQUEST_HOST.test(host) || typeof proto !== "string" || !/^https?$/i.test(proto) || !target.startsWith("/")) {
    throw new InvalidRequestUrl();
  }
  try {
    return `${new URL(`${proto}://${host}`).origin}${target}`;
  } catch {
    throw new InvalidRequestUrl();
  }
}

async function toRequest(
  req: IncomingMessage,
  maxBodyBytes: number,
  holdBodyBytes: (bytes: number) => boolean,
  signal: AbortSignal,
): Promise<Request | typeof BODY_TOO_LARGE | typeof BODIES_AT_CAPACITY> {
  const url = requestUrl(req);
  const method = req.method ?? "GET";
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  let body: Uint8Array | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBodyBytes) return BODY_TOO_LARGE;
      if (!holdBodyBytes((chunk as Buffer).length)) return BODIES_AT_CAPACITY;
      chunks.push(chunk as Buffer);
    }
    if (chunks.length) body = new Uint8Array(Buffer.concat(chunks));
  }
  return new Request(url, {
    method,
    headers,
    body,
    signal,
  } as RequestInit);
}

async function writeResponse(res: ServerResponse, response: Response, onBodyError: () => void): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key !== "set-cookie") res.setHeader(key, value);
    else res.setHeader(key, response.headers.getSetCookie());
  });
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
  body.once("error", onBodyError);
  await pipeline(body, res);
}

class ClosingServer extends Server {
  readonly #onClose: () => void;

  constructor(onClose: () => void, listener: RequestListener) {
    super(listener);
    this.#onClose = onClose;
  }

  override close(callback?: (err?: Error) => void): this {
    this.#onClose();
    return super.close(callback);
  }
}

function isWholeWithin(value: number, min: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Serve a Connecta over node:http. Thin adapter: IncomingMessage → Request,
 * Response → ServerResponse, plus the process-level concerns a long-running
 * container needs (body cap, response streaming, graceful shutdown). Outbound HTTP uses an owned undici dispatcher configured here.
 */
export function listen(connecta: Connecta, portOrOptions: number | ListenOptions): Server {
  const opts: ListenOptions = typeof portOrOptions === "number" ? { port: portOrOptions } : portOrOptions;
  if (!isWholeWithin(opts.port, 0, MAX_PORT)) {
    throw new ConfigError("listen: port must be a whole number from 0 to 65535.");
  }
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!isWholeWithin(maxBodyBytes, 1)) {
    throw new ConfigError("listen: maxBodyBytes must be a whole number of bytes, at least 1.");
  }
  const maxInFlightBodyBytes =
    opts.maxInFlightBodyBytes === undefined
      ? Math.max(DEFAULT_MAX_IN_FLIGHT_BODY_BYTES, maxBodyBytes)
      : opts.maxInFlightBodyBytes;
  if (!isWholeWithin(maxInFlightBodyBytes, maxBodyBytes)) {
    throw new ConfigError("listen: maxInFlightBodyBytes must be a whole number of bytes, at least maxBodyBytes.");
  }
  const keepAliveTimeoutMs = opts.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  if (!isWholeWithin(keepAliveTimeoutMs, 1, ONE_DAY_MS)) {
    throw new ConfigError("listen: keepAliveTimeoutMs must be a whole number of milliseconds from 1 to one day.");
  }
  const shutdownTimeoutMs = opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  if (!isWholeWithin(shutdownTimeoutMs, 1, ONE_DAY_MS)) {
    throw new ConfigError("listen: shutdownTimeoutMs must be a whole number of milliseconds from 1 to one day.");
  }
  configureGuardedTransport(createNodeGuardedTransport(opts.proxy));
  let inFlightBodyBytes = 0;

  const pending = new Set<Promise<unknown>>();
  const ctx = {
    waitUntil(promise: Promise<unknown>): void {
      pending.add(promise);
      const settled = () => void pending.delete(promise);
      promise.then(settled, settled);
    },
  };

  const awaitingRequest = new Set<Socket>();
  const activeResponses = new Map<Socket, number>();
  let closing = false;
  let shuttingDown = false;
  const markClosing = (): void => {
    if (closing) return;
    closing = true;
    for (const socket of awaitingRequest) socket.destroy();
  };
  const server = new ClosingServer(markClosing, (req, res) => {
    const requestArrivedAt = Date.now();
    awaitingRequest.delete(req.socket);
    const socket = req.socket;
    activeResponses.set(socket, (activeResponses.get(socket) ?? 0) + 1);
    const finished = () => {
      res.removeListener("finish", finished);
      res.removeListener("close", finished);
      const remaining = (activeResponses.get(socket) ?? 1) - 1;
      if (remaining > 0) activeResponses.set(socket, remaining);
      else {
        activeResponses.delete(socket);
        if (closing) socket.destroySoon();
      }
    };
    res.once("finish", finished);
    res.once("close", finished);
    if (closing) {
      res.statusCode = 503;
      res.setHeader("Retry-After", "1");
      res.setHeader("Connection", "close");
      res.end("Service Unavailable");
      return;
    }
    void (async () => {
      const controller = new AbortController();
      let heldBodyBytes = 0;
      let bodyBytesReleased = false;
      const releaseBodyBytes = () => {
        if (bodyBytesReleased) return;
        bodyBytesReleased = true;
        inFlightBodyBytes -= heldBodyBytes;
        heldBodyBytes = 0;
      };
      const abortRequest = () => {
        releaseBodyBytes();
        if (!controller.signal.aborted) {
          controller.abort(new Error("HTTP client disconnected."));
        }
      };
      const abortIncompleteRequest = () => {
        if (!req.complete) abortRequest();
      };
      const abortIncompleteResponse = () => {
        if (!res.writableFinished) abortRequest();
      };
      req.once("aborted", abortRequest);
      req.once("close", abortIncompleteRequest);
      res.once("close", abortIncompleteResponse);
      res.once("finish", releaseBodyBytes);
      res.once("close", releaseBodyBytes);
      socket.once("close", abortRequest);
      const holdBodyBytes = (bytes: number): boolean => {
        if (bodyBytesReleased || inFlightBodyBytes + bytes > maxInFlightBodyBytes) return false;
        inFlightBodyBytes += bytes;
        heldBodyBytes += bytes;
        return true;
      };
      let bodyFailedBeforeClientLeft = false;
      const noteBodyError = () => {
        bodyFailedBeforeClientLeft = !controller.signal.aborted;
      };
      try {
        const request = await toRequest(req, maxBodyBytes, holdBodyBytes, controller.signal);
        if (request === BODIES_AT_CAPACITY) {
          res.statusCode = 503;
          res.setHeader("Retry-After", "1");
          res.setHeader("Connection", "close");
          res.end("Service Unavailable");
          return;
        }
        if (request === BODY_TOO_LARGE) {
          res.statusCode = 413;
          res.setHeader("Connection", "close");
          res.end("Payload Too Large");
          return;
        }
        const response = await connecta.fetch(request, undefined, { ...ctx, requestArrivedAt });
        await writeResponse(res, response, noteBodyError);
      } catch (error) {
        if (error instanceof InvalidRequestUrl) {
          res.statusCode = 400;
          res.setHeader("Connection", "close");
          res.end("Bad Request");
          return;
        }
        if (controller.signal.aborted && !bodyFailedBeforeClientLeft) return;
        logFailure(console, "request failed", failureRecord({}, error), "error");
        if (res.headersSent || res.destroyed) {
          res.destroy();
          return;
        }
        res.statusCode = 500;
        res.end("Internal Server Error");
      } finally {
        releaseBodyBytes();
        res.removeListener("finish", releaseBodyBytes);
        res.removeListener("close", releaseBodyBytes);
        socket.removeListener("close", abortRequest);
        req.removeListener("aborted", abortRequest);
        req.removeListener("close", abortIncompleteRequest);
        res.removeListener("close", abortIncompleteResponse);
      }
    })();
  });
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.on("connection", (socket: Socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    awaitingRequest.add(socket);
    socket.once("close", () => {
      awaitingRequest.delete(socket);
      activeResponses.delete(socket);
    });
  });

  if (opts.gracefulShutdown !== false) {
    const shutdown = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.info(`[connecta] ${signal} received, draining`);
      const forced = setTimeout(() => {
        console.warn("[connecta] shutdown timed out, exiting");
        process.exit(1);
      }, shutdownTimeoutMs);
      forced.unref?.();
      const exitDrained = (): void => {
        clearTimeout(forced);
        process.exit(0);
      };
      closeRequestAdmission(connecta);
      server.close(() => {
        void Promise.allSettled(pending)
          .then(() => connecta.close())
          .then(exitDrained, exitDrained);
      });
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  }

  if (opts.host) server.listen(opts.port, opts.host);
  else server.listen(opts.port);
  return server;
}
