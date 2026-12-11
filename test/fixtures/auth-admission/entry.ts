import { accessTokens } from "../../../src/access-tokens.js";
import { memoryStorage } from "../../../src/storage/memory.js";
import { createConnecta, customExecutor } from "../../../src/index.js";

interface Env {
  ORIGIN: string;
  SELF: { scheduled(options: { cron: string }): Promise<unknown> };
}

let windowHeld = false;
let windowClosed = true;
let enforcing = false;
function endInvocationAfterWaitUntilAsProductionDoesAndMiniflareDoesNot(ctx: ExecutionContext) {
  if (enforcing) return;
  enforcing = true;
  const prototype = Object.getPrototypeOf(ctx) as ExecutionContext;
  const waitUntil = prototype.waitUntil;
  prototype.waitUntil = function (this: ExecutionContext, pending: Promise<unknown>) {
    if (!windowHeld) return waitUntil.call(this, pending);
    const closed = new Promise<void>((resolve) => {
      const poll = () => (windowClosed ? resolve() : void setTimeout(poll, 25));
      poll();
    });
    waitUntil.call(this, Promise.race([pending, closed]));
  };
}

const finalized = new Set<string>();
const sentinels =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<string>((name) => finalized.add(name))
    : undefined;
function collectFromTimerTaskSoTheConservativeStackScanIsShallow() {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== "function") throw new Error("workerd runs without --expose-gc");
  return new Promise<void>((resolve) => setTimeout(() => resolve(gc()), 0));
}

let origin = "";
let lookups = 0;
const storage = memoryStorage();
storage.get = async () => {
  const response = await fetch(`${origin}/binding/agent-${lookups++}`);
  await response.text();
  return null;
};
let app: Connecta | undefined;
type Connecta = ReturnType<typeof createConnecta>;
function connecta(env: Env): Connecta {
  origin = env.ORIGIN;
  app ??= createConnecta({
    readOnly: true,
    logger: "silent",
    connectors: [{ id: "notes", kind: "api", listTools: async () => [], callTool: async () => null }],
    maintainers: [{ namespace: "fixture", id: "alice" }],
    executor: customExecutor({ execute: async () => ({ result: null }) }, { lifecycle: "self-managed" }),
    auth: {
      kind: "fixture",
      interactiveOperator: true,
      async authorize(request) {
        const response = await fetch(request.headers.get("X-Auth-Upstream")!, { signal: request.signal });
        await response.text();
        return { ok: false, response: new Response(null, { status: 401 }) };
      },
    },
    accessTokens: accessTokens(storage),
    agents: ["assistant"],
    pools: { team: { tools: ["notes"], members: ["agent:assistant"] } },
  });
  return app;
}

const handler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    endInvocationAfterWaitUntilAsProductionDoesAndMiniflareDoesNot(ctx);
    return connecta(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

const agentRequest = () =>
  new Request("https://connecta.test/agent/team", {
    method: "POST",
    headers: { "Mcp-Method": "subscriptions/listen", Authorization: `Bearer cta_${"a".repeat(43)}` },
  });
let scheduled: { statuses?: number[]; done?: boolean } = {};

export default {
  ...handler,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const answered = await Promise.all([
      connecta(env).fetch(agentRequest(), env, ctx),
      connecta(env).fetch(agentRequest(), env, ctx),
    ]);
    scheduled.statuses = await Promise.all(answered.map(async (response) => (await response.text(), response.status)));
    await (await fetch(`${env.ORIGIN}/binding/scheduled-hold`)).text();
    scheduled.done = true;
  },
} satisfies ExportedHandler<Env>;

let isolate: string | undefined;
let after = 0;
export const middleware = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return Promise.resolve()
      .then(handler.fetch.bind(undefined, request, env, ctx))
      .then(async (response) => {
        const body = await response.text();
        if (new URL(request.url).pathname !== "/health") {
          await (await fetch(`${env.ORIGIN}/binding/after-${after++}`)).text();
        }
        return new Response(body, response);
      });
  },
} satisfies ExportedHandler<Env>;

export const control = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/window") {
      windowHeld = url.searchParams.has("held");
      windowClosed = !windowHeld;
    } else if (url.pathname === "/sentinel") {
      const name = url.searchParams.get("name")!;
      const sentinel = { name };
      sentinels?.register(sentinel, name);
      const held = fetch(`${env.ORIGIN}/binding/sentinel-${name}`)
        .then((response) => response.text())
        .then(() => sentinel);
      ctx.waitUntil(Promise.race([held, new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms") ?? 500)))]));
    } else if (url.pathname === "/collect") {
      await collectFromTimerTaskSoTheConservativeStackScanIsShallow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json({ finalized: [...finalized] });
    } else if (url.pathname === "/scheduled") {
      scheduled = {};
      ctx.waitUntil(env.SELF.scheduled({ cron: "* * * * *" }));
    } else if (url.pathname === "/isolate") {
      return Response.json({ isolate: (isolate ??= crypto.randomUUID()) });
    } else if (url.pathname === "/scheduled/result") {
      return Response.json(scheduled);
    }
    return new Response("{}");
  },
} satisfies ExportedHandler<Env>;
