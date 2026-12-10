import type { Surface } from "../agent/surface.js";
import type { WorkerGraph } from "../support/worker-graph.js";
import type { World } from "../fakes/world.js";
import type { ActiveTask } from "../tasks/types.js";
import { startNodeDeployment, type Deployment } from "./node.js";
import { startWorkerDeployment } from "./worker.js";

export type Target = "node" | "worker";

export function parseTarget(value = "node"): Target {
  if (value !== "node" && value !== "worker") throw new Error("--target must be node or worker");
  return value;
}

function serializable(value: unknown): boolean {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return true;
  if (Array.isArray(value)) return value.every(serializable);
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.values(value as object).every(serializable);
  return false;
}

export function workerRefusal(task: ActiveTask, surface: Surface = "six"): string | undefined {
  if (surface === "code")
    return "the code surface arm wraps the Node deployment's fetch and QuickJS bridge (eval/deploy/code-surface.ts)";
  if (task.world?.oauth || task.host)
    return "the fake OAuth inbound auth, connector and URL-elicitation host are in-process Node objects";
  if (task.deployment && !serializable(task.deployment))
    return "its deployment passthrough holds values that cannot cross into the Worker as JSON";
  return undefined;
}

export async function startDeployment(
  target: Target,
  world: World,
  task: ActiveTask,
  surface: Surface,
  graph?: WorkerGraph,
): Promise<Deployment> {
  const everyPool = world.injected.ids();
  if (target === "node") {
    if (world.injection.d1LatencyMs)
      throw new Error("D1 latency injection applies only to the worker target; the node target stores in SQLite.");
    return startNodeDeployment(
      world.connectorSpecs(),
      task.deployment,
      task.world?.oauth ? world.oauth : undefined,
      surface,
      everyPool,
    );
  }
  const refusal = workerRefusal(task, surface);
  if (refusal) throw new Error(`Task ${task.id} is refused on the worker target: ${refusal}.`);
  return startWorkerDeployment(
    world.connectorSpecs(),
    task.deployment,
    everyPool,
    world.injection.d1LatencyMs,
    surface,
    graph,
  );
}

export async function observedPrograms(deployment: Deployment) {
  return deployment.observe ? await deployment.observe() : deployment.programs;
}
