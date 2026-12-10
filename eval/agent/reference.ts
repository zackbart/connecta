import { get as httpGet } from "node:http";
import type { Deployment } from "../deploy/node.js";
import { observedPrograms, startDeployment, type Target } from "../deploy/targets.js";
import { World } from "../fakes/world.js";
import type { Injection } from "../fakes/injection.js";
import { connectMcp, type McpSession } from "../support/mcp.js";
import type { ActiveTask } from "../tasks/types.js";
import { startAuthHost } from "./auth-host.js";
import { assertSurface, type Surface } from "./surface.js";
import { parseTrace, type AgentTrace, type StreamEvent, type ToolUse, type TranscriptEntry } from "./trace.js";

function scriptedTrace(toolUses: ToolUse[], finalAnswer = "", transcript: TranscriptEntry[] = []): AgentTrace {
  const turns = Math.max(1, ...toolUses.map((u) => u.turn), ...transcript.map((e) => e.turn));
  const completions: TranscriptEntry[] = Array.from({ length: turns }, (_, i) => ({
    kind: "turn_end",
    turn: i + 1,
    subtype: "success",
    isError: false,
  }));
  return {
    finalAnswer,
    transcript: [...transcript, ...completions],
    toolUses,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    costUsd: undefined,
    apiMs: 0,
    modelTurns: 0,
    permissionDenials: [],
    resultSubtypes: Array.from({ length: turns }, () => "success"),
    model: undefined,
    claudeCodeVersion: undefined,
    loadedTools: [],
    rateLimit: undefined,
  };
}

export interface Played {
  world: World;
  trace: AgentTrace;
  deployment: Deployment;
}

interface PlayOptions {
  mode: "reference" | "noop";
  deploy?(world: World): Promise<Deployment>;
  target?: Target;
  injection?: Injection;
  surface?: Surface;
  before?(ctx: { session: McpSession; world: World; toolUses: ToolUse[] }): Promise<void>;
}

export async function playReference<T>(
  task: ActiveTask,
  options: PlayOptions,
  inspect: (played: Played) => T | Promise<T>,
): Promise<T> {
  const surface = options.surface ?? "six";
  const world = new World(task.world, options.injection);
  let deployment: Deployment | undefined;
  let host: Awaited<ReturnType<typeof startAuthHost>> | undefined;
  let session: McpSession | undefined;
  try {
    await world.start();
    for (const { service, fault } of task.faults ?? []) world.service(service).faults.push(fault);
    deployment = options.deploy
      ? await options.deploy(world)
      : await startDeployment(options.target ?? "node", world, task, surface);
    const hostEvents: StreamEvent[] = [];
    host = task.host ? await startAuthHost(deployment, task.host.urlElicitation, (e) => hostEvents.push(e)) : undefined;
    session = await connectMcp(host?.mcpUrl ?? deployment.mcpUrl, { Authorization: `Bearer ${deployment.token}` });
    if (!task.world?.oauth && !/^cta_[A-Za-z0-9_-]{43}$/.test(deployment.token)) {
      throw new Error("Node eval did not provision a managed machine token");
    }
    for (const headers of [{}, { Authorization: "Bearer eval-provisioning" }]) {
      const response = await fetch(deployment.mcpUrl, { headers });
      await response.body?.cancel();
      if (response.status !== 401) throw new Error("Node eval admitted an unprovisioned client");
    }
    assertSurface(
      (await session.listTools()).map((t) => t.name),
      surface,
      deployment.mcpUrl,
    );
    const live = session;
    const toolUses: ToolUse[] = [];
    const transcript: TranscriptEntry[] = [];
    let turn = 1;
    let finalAnswer = "";
    await options.before?.({ session: live, world, toolUses });
    if (options.mode === "reference") {
      await task.reference({
        world,
        surface,
        answer: (text) => {
          finalAnswer = text;
          transcript.push({ kind: "assistant", turn, text });
        },
        call: async (tool, args) => {
          if (world.options.granola) {
            await new Promise<void>((resolve, reject) => {
              const probe = httpGet(world.fakes.granola.url, (response) => {
                response.resume();
                response.on("end", resolve);
              });
              probe.on("error", reject);
            });
          }
          let native;
          if (
            (surface === "native" || surface === "native-no-code") &&
            ["call_tool", "call_destructive_tool"].includes(tool)
          ) {
            native = (await live.listTools()).find((listed) => listed.address === args.address);
            if (!native) throw new Error(`Reference native tool is unavailable: ${String(args.address)}`);
            tool = native.name;
            args = args.args as Record<string, unknown>;
          }
          const result = await live.call(tool, args);
          toolUses.push({
            id: `ref-${toolUses.length + 1}`,
            turn,
            tool,
            input: args,
            ...(native?.address ? { native: { address: native.address, readOnly: native.readOnly } } : {}),
            isError: result.isError,
            resultText: result.text,
            resultBlocks: result.content,
          });
          transcript.push({
            kind: "tool_result",
            turn,
            id: toolUses.at(-1)!.id,
            isError: result.isError,
            text: result.text,
            chars: result.text.length,
          });
          return result;
        },
        nextTurn: async () => {
          const followUp = task.followUps?.[turn - 1];
          turn += 1;
          const proceed = await followUp?.before?.({
            world,
            deployment: deployment!,
            trace: scriptedTrace(toolUses, finalAnswer, transcript),
            note: () => {},
          });
          return proceed !== false;
        },
      });
    }
    world.programs = await observedPrograms(deployment);
    const trace = scriptedTrace(toolUses, finalAnswer, transcript);
    trace.urlElicitations = parseTrace(hostEvents, [], []).urlElicitations ?? [];
    return await inspect({ world, trace, deployment });
  } finally {
    await Promise.allSettled([session?.close(), host?.close(), deployment?.close(), world.stop()]).then((cleanup) => {
      const failed = cleanup.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    });
  }
}
