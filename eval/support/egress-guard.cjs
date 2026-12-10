"use strict";
const net = require("node:net");
const dns = require("node:dns");
const dgram = require("node:dgram");
const http2 = require("node:http2");

const CODE = "EVAL_EGRESS_REFUSED";
const LOOPBACK =
  /^(localhost|127(\.\d{1,3}){3}|::1|0:0:0:0:0:0:0:1|::ffff:127(\.\d{1,3}){3}|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0\.0\.0\.0|::)$/i;
const loopback = (host) => LOOPBACK.test(String(host).replace(/^\[|\]$/g, ""));

function refusal(what) {
  process.stderr.write(`[eval egress] refused ${what}\n`);
  return Object.assign(new Error(`Eval egress guard refused ${what}: eval runs are hermetic.`), { code: CODE });
}

function tcpTarget(args) {
  let first = args[0];
  // Upstream: https://github.com/nodejs/node/blob/v24.0.0/lib/net.js#L1233 net.connect() passes its normalized [options, callback] array
  if (Array.isArray(first)) first = first[0];
  if (first !== null && typeof first === "object") {
    if (typeof first.path === "string" && first.path !== "") return undefined;
    return { host: first.host ?? first.hostname ?? "localhost", port: first.port };
  }
  if (typeof first === "string" && first !== "" && !/^\d+$/.test(first)) return undefined;
  return { host: typeof args[1] === "string" ? args[1] : "localhost", port: first };
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const target = tcpTarget(args);
  if (target && !loopback(target.host)) {
    const error = refusal(`TCP ${target.host}:${target.port}`);
    this.connecting = true;
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};

const h2connect = http2.connect;
// Upstream: https://github.com/nodejs/node/blob/v24.0.0/lib/internal/http2/core.js#L1252 http2 wraps a handle-less socket in a JSStreamSocket that reports itself connected, so refuse the authority up front
http2.connect = function guardedHttp2Connect(authority, options, ...rest) {
  if (typeof options?.createConnection !== "function") {
    const url = typeof authority === "string" ? new URL(authority) : authority;
    const host = url?.hostname || url?.host || "localhost";
    if (!loopback(host)) throw refusal(`HTTP/2 ${host}`);
  }
  return h2connect.call(this, authority, options, ...rest);
};

const RESOLVE = Object.keys(dns).filter((name) => name.startsWith("resolve") || name === "reverse");

function guardCallback(owner, name, nameArg = 0) {
  const original = owner[name];
  if (typeof original !== "function") return;
  owner[name] = function guarded(...args) {
    const host = args[nameArg];
    if (name !== "lookup" || !loopback(host)) {
      const callback = args.findLast((arg) => typeof arg === "function");
      const error = refusal(`DNS ${name} ${host}`);
      if (callback) process.nextTick(() => callback(error));
      else throw error;
      return undefined;
    }
    return original.apply(this, args);
  };
}

function guardPromise(owner, name, nameArg = 0) {
  const original = owner[name];
  if (typeof original !== "function") return;
  owner[name] = function guarded(...args) {
    const host = args[nameArg];
    if (name !== "lookup" || !loopback(host)) return Promise.reject(refusal(`DNS ${name} ${host}`));
    return original.apply(this, args);
  };
}

for (const name of ["lookup", ...RESOLVE]) guardCallback(dns, name);
guardCallback(dns, "lookupService");
for (const name of RESOLVE) guardCallback(dns.Resolver.prototype, name);
for (const name of ["lookup", ...RESOLVE]) guardPromise(dns.promises, name);
guardPromise(dns.promises, "lookupService");
for (const name of RESOLVE) guardPromise(dns.promises.Resolver.prototype, name);

const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guardedSend(...args) {
  const address = args.slice(1).find((arg) => typeof arg === "string");
  if (address !== undefined && !loopback(address)) throw refusal(`UDP ${address}`);
  return send.apply(this, args);
};
const udpConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function guardedUdpConnect(port, address, ...rest) {
  if (typeof address === "string" && !loopback(address)) throw refusal(`UDP ${address}:${port}`);
  return udpConnect.call(this, port, address, ...rest);
};
