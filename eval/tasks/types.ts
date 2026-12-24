import type { Deployment } from "../deploy/node.js";
import type { Fault } from "../fakes/service.js";
import type { ServiceId, World, WorldOptions } from "../fakes/world.js";
import type { AgentTrace, ToolUse } from "../agent/trace.js";

export interface Check {
  id: string;
  kind?: "route" | "outcome";
  description: string;
  pass: boolean;
  detail?: string;
  advisory?: boolean;
  retained?: boolean;
}

export interface TrialSkip {
  code: "runner-limitation" | "capability-mismatch";
  reason: string;
}

interface TurnContext {
  world: World;
  deployment: Deployment;
  trace: AgentTrace;
  note(text: string): void;
}

interface FollowUp {
  before?(ctx: TurnContext): Promise<boolean | void>;
  prompt: string;
}

interface GradeContext {
  surface?: import("../agent/surface.js").Surface;
  grading?: import("./grading.js").Grading;
  world: World;
  trace: AgentTrace;
}

export interface ReferenceContext {
  world: World;
  surface?: import("../agent/surface.js").Surface;
  answer(text: string): void;
  call(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; structured: unknown; content: Record<string, unknown>[] }>;
  nextTurn(): Promise<boolean>;
}

export interface ActiveTask {
  status: "active";
  id: string;
  title: string;
  introducedIn: "baseline" | "P2" | "P3" | "P5" | "#801" | "#703" | "history";
  skip?: { flag: string; reason: string };
  runnerSkips?: Partial<Record<"claude" | "codex" | "eve", TrialSkip>>;
  host?: { urlElicitation: "capable" | "accept-first" | "incapable" | "auto-decline" };
  measures: string;
  world?: WorldOptions;
  faults?: { service: ServiceId; fault: Fault }[];
  deployment?: Record<string, unknown>;
  prompt: string;
  followUps?: FollowUp[];
  approvals?: { allow?: string[]; deny?: string[] };
  limits?: { timeoutMs?: number; maxBudgetUsd?: number };
  grade(ctx: GradeContext): Check[];
  reference(ctx: ReferenceContext): Promise<void>;
}

export interface PlannedTask {
  status: "planned";
  id: string;
  title: string;
  introducedIn: "P2" | "P3" | "P5" | "#801";
  measures: string;
  prompt: string;
  sketch: {
    world: string;
    turns?: string[];
    approvals?: string;
    faults?: string;
    grading: string[];
  };
}

export function uses(trace: AgentTrace, tool: string): ToolUse[] {
  return trace.toolUses.filter((use) => use.tool === tool);
}
