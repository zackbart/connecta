import { cli } from "./support/cli.js";
const args = cli(process.argv.slice(2), {
  command: "eval:selftest",
  summary: [
    "Checks the eval harness and its graders with scripted agents; no model, login or network.",
    "With no mode option it plays every active task's reference, no-op and counterexamples on every arm, and runs",
    "the runtime-lock, transport, gateway, egress, injection, Google and comparator controls. CI runs only the",
    "--workerd-isolation-only and --native-only modes, so run the full selftest after changing a grader, task,",
    "fake vendor, the fake transport, the comparator or the runners. Most modes need Linux with Landlock ABI 4+.",
  ].join("\n"),
  options: {
    "workerd-isolation-only": "native workerd TCP port hardening, lifecycle, reload and served-graph controls (CI)",
    "native-only": "native and five-arm inventories, graders, paging, writes and read-only refusal (CI)",
    "discovery-only": "hard-discovery references and controls with 60 padded tools on every target and arm",
    "worker-references-only": "every eligible scripted reference against native workerd, outcome-graded",
    "eve-only": "Eve's runner with a mock model on every arm; rebuilds the helper first (Node 24+)",
    "targets <list>": "with --discovery-only: node and/or worker (default both)",
    "arms <list>": "with --discovery-only: six, five, native, native-no-code, code (default all)",
    "tasks <ids>": "check only these tasks' references and graders",
    "include-skipped <flags>": "comma-separated skip flags whose skipped tasks should run",
    "primary-only": "only the six/route pass; skip the other surface and grading permutations",
    "no-build": "reuse the current dist/ instead of building when dist/worker.js is missing",
  },
});
if (args.has("eve-only")) {
  await import("./eve-selftest.js");
  process.exit(0);
}
import { guidanceSelftest } from "./guidance-selftest.js";
import { GUIDANCE_ARMS, guidanceValue } from "./deploy/guidance.js";
import assert from "node:assert/strict";
for (const arm of GUIDANCE_ARMS) {
  const served = guidanceValue(
    { guide: "connector:supabase", guideSummary: "Resolve projects.", instructions: "Base" },
    arm,
  ) as Record<string, unknown>;
  assert.equal(served.guide, "connector:supabase");
  assert.equal("guideSummary" in served, arm === "summary" || arm === "inline");
  assert.equal("guideConvention" in served, false);
  assert.equal(String(served.instructions).includes("Before working"), arm === "instruction-fetch");
  const guest = guidanceValue(JSON.stringify({ tools: [served] }), arm) as string;
  assert.equal(JSON.parse(guest).tools[0].guide, "connector:supabase");
}
console.log("ok   deterministic guidance delivery arms preserve pointers and vary only claimed context");
import { googleBoundaryControls, googleTransportControls } from "./tasks/google-controls.js";
/**
 * `pnpm run eval:selftest` — the harness checking itself, with no LLM.
 *
 * For every active task, a scripted MCP client plays the ideal route against a
 * fresh world and deployment, and the grader must pass it; an agent that does
 * nothing must fail it. A grader that passes a no-op or fails the reference is
 * a broken yardstick, and every later phase would be measured with it.
 */
import { CODE_INSTRUCTIONS, CODE_USAGE, codeValue, forSurface } from "./deploy/code-surface.js";
import type { Connecta } from "@zackbart/connecta";
import { CODE_CAPABILITY_MISMATCHES, notRunOnArm, taskForSurface } from "./tasks/surface.js";
import { gradeTask, passes, CHECK_KINDS, type Grading } from "./tasks/grading.js";
import type { Surface } from "./agent/surface.js";
import { compare } from "./compare.js";
import type { AgentResultFile } from "./report/summary.js";
import { World } from "./fakes/world.js";
import { startNodeDeployment } from "./deploy/node.js";
import { connectMcp } from "./support/mcp.js";
import type { AgentTrace } from "./agent/trace.js";
import { counterexamples, positiveVariants } from "./tasks/counterexamples.js";
import { ACTIVE_TASKS, COMPARISON_TASKS } from "./tasks/index.js";
import { workerRefusal } from "./deploy/targets.js";
import { playReference } from "./agent/reference.js";
import { runProtocol } from "./support/meta.js";
import type { ActiveTask, Check } from "./tasks/types.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { saveGradeInputs, restoreGradeInputs } from "./agent/saved.js";
import { regradeTrial } from "./agent/regrade.js";
import { summarize } from "./report/summary.js";
import type { TrialResult } from "./agent/run.js";
import { BADGE_PNG, LEGACY_BADGE_PNG } from "./fakes/prerequisites.js";
import { spawnSync } from "node:child_process";
import { inflateSync } from "node:zlib";
import { URL } from "node:url";
import {
  portCollisionControls,
  comparatorTargetControls,
  comparatorServedControls,
  egressGuardControls,
  injectionControls,
  gatewayControls,
  gatewayRedirectControls,
  gatewayRoutingControls,
  workerdProcessControls,
  workerGraphControls,
  workerReloadControls,
} from "./tasks/worker-controls.js";
import {
  attributionControls,
  fakeTransportInterleaving,
  fakeTransportRedirects,
  granolaNoteFilterControls,
  restTransportControls,
} from "./tasks/rest-controls.js";

if (args.has("native-only")) {
  await import("./native-controls.js");
  process.exit(0);
}

if (args.has("discovery-only")) {
  await import("./discovery-controls.js");
  process.exit(process.exitCode ?? 0);
}

if (args.has("worker-references-only")) {
  const only = args.get("tasks")?.split(",");
  const selected = only ? ACTIVE_TASKS.filter((task) => only.includes(task.id)) : ACTIVE_TASKS;
  if (only && selected.length !== only.length) throw new Error(`Unknown --tasks entry in ${only.join(",")}`);
  const results = [];
  for (const task of selected) {
    const reason = workerRefusal(task) ?? task.skip?.reason;
    if (reason) {
      results.push({ task: task.id, status: "not-run", reason });
    } else {
      try {
        const checks = await playReference(task, { mode: "reference", target: "worker" }, ({ world, trace }) =>
          gradeTask(task, { world, trace }, "six", "outcome"),
        );
        const failed = checks.filter((check) => !check.pass && !check.advisory && check.kind !== "route");
        results.push({ task: task.id, status: failed.length ? "fail" : "pass", failed });
      } catch (error) {
        results.push({ task: task.id, status: "error", reason: String(error) });
      }
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  await mkdir(join("eval", "results"), { recursive: true });
  const path = join("eval", "results", `worker-references-${Date.now()}.json`);
  await writeFile(path, JSON.stringify(results, null, 2) + "\n");
  console.log(`Worker reference results: ${path}`);
  process.exit(results.some((result) => result.status === "fail" || result.status === "error") ? 1 : 0);
}

if (args.has("workerd-isolation-only")) {
  await workerdProcessControls();
  await workerReloadControls();
  await workerGraphControls();
  console.log("ok   native workerd TCP port hardening and lifecycle");
  process.exit(0);
}

const runtimeControl = spawnSync(process.execPath, ["--test", "scripts/eval-runtime.test.mjs"], { stdio: "inherit" });
assert.equal(runtimeControl.status, 0, "Runtime lock collision/crash controls failed");
await portCollisionControls();
console.log("ok   startup collisions recover before serving; failed join reads stop before posting");

await gatewayControls();
await gatewayRedirectControls();
console.log("ok   worker vendor gateway: trial credential, loopback refusal, redirect credential stripping and modes");
await workerdProcessControls();
await workerReloadControls();
await workerGraphControls();
console.log("ok   workerd lifecycle: launcher crash leaves no group member; wrangler runs guarded");
await egressGuardControls();
console.log("ok   wrangler egress guard: no Node TCP/TLS/HTTP/DNS/UDP path reaches a non-loopback sink");
await gatewayRoutingControls();
console.log("ok   worker vendor requests all arrive through the authenticated gateway; secrets stay out of logs");
await comparatorTargetControls();
await comparatorServedControls();
console.log("ok   cross-target comparison: measured provenance and per-trial target consistency");
await injectionControls();
console.log("ok   injection: latency delivery, pool membership, hung-server cleanup, D1 batching, mismatch refusal");
await googleTransportControls();
await googleBoundaryControls();
console.log("ok   Google transport: JWT scope/subject, fixed and ownerless pools, read-only and native reads");
await attributionControls();
await restTransportControls();
console.log("ok   fake vendor transport: concurrent worlds, credential/host refusals and cleanup");
await granolaNoteFilterControls();
console.log("ok   Granola fake: space and folder note filters narrow independently");
await fakeTransportInterleaving();
console.log("ok   fake vendor transport: interleaved families stay routed, fail closed and uninstall once");
await fakeTransportRedirects();
console.log("ok   fake vendor transport: redirect hops pass the registry; none reach a non-loopback listener");

function validPng(base64: string): boolean {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
  const imageData: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return false;
    let crc = 0xffffffff;
    for (const byte of bytes.subarray(offset + 4, end)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    if ((crc ^ 0xffffffff) >>> 0 !== bytes.readUInt32BE(end)) return false;
    if (bytes.subarray(offset + 4, offset + 8).toString() === "IDAT") imageData.push(bytes.subarray(offset + 8, end));
    offset = end + 4;
  }
  return inflateSync(Buffer.concat(imageData)).length === 32 * (1 + 32 * 3);
}
if (!validPng(BADGE_PNG) || validPng(LEGACY_BADGE_PNG)) throw new Error("Badge PNG integrity controls failed");

interface TrialControl {
  task: string;
  runner: string;
  repeat: number;
  checks: string[];
  finalAnswer: string;
  channel?: string;
  urlElicitations?: AgentTrace["urlElicitations"];
  expectedFailures?: string[];
  program?: string;
  programResult?: string;
}
const trialControls = JSON.parse(
  await readFile(new URL("./tasks/fixtures/baseline-909b-controls.json", import.meta.url), "utf8"),
) as TrialControl[];

async function play(
  task: ActiveTask,
  mode: "reference" | "noop",
  surface: Surface = "six",
  grading: Grading = "route",
): Promise<{
  correct: Check[];
  wrongDestination: Check[];
  missingEvidence: Check[];
  regressions: ReturnType<typeof counterexamples>;
  positives: ReturnType<typeof positiveVariants>;
}> {
  const original = taskForSurface(task, surface);
  task = {
    ...original,
    grade: (ctx) =>
      gradeTask(original, ctx, surface, grading).map((c) =>
        grading === "outcome" && c.kind === "route" ? { ...c, advisory: true } : c,
      ),
  };
  return playReference(
    task,
    {
      mode,
      surface,
      before: async ({ session, world, toolUses }) => {
        if (surface === "code") {
          for (const hidden of ["call_tool", "call_destructive_tool", "search_tools"]) {
            let refused = false;
            try {
              refused = (
                await session.call(hidden, {
                  address: "tracker.close_issue",
                  args: { id: "WEB-105" },
                  query: "close issue",
                })
              ).isError;
            } catch {
              refused = true;
            }
            if (!refused || world.ledger.calls.length) throw new Error(`Hidden tool ${hidden} was dispatched`);
          }
        }
        // A schema rejection must not shift the observer-to-tool correlation.
        if (mode === "reference" && task.id === "p5-fanout-over-budget") {
          const rejected = await session.call("execute_code", {});
          if (!rejected.isError) throw new Error("Expected malformed execute_code to be rejected");
          toolUses.push({
            id: "ref-invalid",
            turn: 1,
            tool: "execute_code",
            input: {},
            isError: true,
            resultText: rejected.text,
            resultBlocks: rejected.content,
          });
        }
      },
    },
    ({ world, trace }) => {
      const correct = task.grade({ world, trace });
      const legacyControls = surface === "six" && grading === "route";
      const regressions = mode === "reference" && legacyControls ? counterexamples(task, world, trace) : [];
      const positives = mode === "reference" && legacyControls ? positiveVariants(task, world, trace) : [];
      if (mode === "reference" && legacyControls) {
        for (const control of trialControls.filter((c) => c.task === task.id)) {
          const saved = structuredClone(saveGradeInputs(world, trace));
          saved.trace.finalAnswer = control.finalAnswer;
          if (control.urlElicitations) saved.trace.urlElicitations = control.urlElicitations;
          if (control.channel)
            for (const call of saved.world.calls) {
              if (call.service === "chat" && call.tool === "post_message") call.args.channel = control.channel;
            }
          if (control.program) {
            // Same observed refused target, but the actual trial caught the
            // rejection and successfully returned its error code to the host.
            const use = saved.trace.toolUses.find((u) => u.tool === "execute_code")!;
            use.input.code = control.program;
            use.isError = false;
            use.resultText = control.programResult;
          }
          const trial: TrialResult = {
            task: task.id,
            model: "control",
            repeat: 1,
            status: "fail",
            saved,
            checks: [],
            metrics: {
              wallMs: 0,
              apiMs: 0,
              modelTurns: 0,
              conversationTurns: 1,
              tokens: trace.tokens,
              costUsd: undefined,
              metaTools: {},
              otherTools: {},
              toolErrors: 0,
              confirmationNudges: 0,
              downstream: {
                reads: 0,
                writes: 0,
                duplicateReads: 0,
                duplicateWrites: 0,
                errors: 0,
                unauthorizedRequests: 0,
                byTool: {},
              },
            },
            approvals: { allowed: [], denied: [], gated: [], exercised: [], permissionDenials: [] },
            transcript: saved.trace.transcript,
            ledger: [],
            startedAt: "control",
          };
          // Grade without the runner skip to exercise corrected evidence even
          // when the live CLI cannot deliver the task's rich output.
          const graded = regradeTrial({ ...task, runnerSkips: {} }, trial, "codex");
          positives.push({
            name: `saved ${control.runner} #${control.repeat}: ${control.checks.join(", ")}`,
            passed:
              control.checks.every((id) => graded.checks.some((c) => c.id === id && c.pass)) &&
              !graded.regrade?.unavailable.length,
          });
          if (control.expectedFailures) {
            const measured = regradeTrial(task, trial, control.runner as "claude" | "codex");
            regressions.push({
              name: `saved ${control.runner} #${control.repeat}: measurable URL-auth failure`,
              rejected:
                measured.status === "fail" &&
                !measured.skip &&
                control.expectedFailures.every((id) => measured.checks.some((c) => c.id === id && !c.pass)),
            });
          }
          const missing = regradeTrial(
            { ...task, runnerSkips: {} },
            { ...trial, saved: { ...saved, trace: { ...saved.trace, finalAnswer: "Completed." } } },
            "codex",
          );
          regressions.push({
            name: `saved ${control.runner} #${control.repeat} without evidence`,
            rejected: missing.checks.some((c) => c.id === "answer-evidence" && !c.pass),
          });
          const wrong = structuredClone(saved);
          for (const call of wrong.world.calls) call.service = "wrong_destination";
          for (const program of wrong.world.programs)
            for (const call of program.calls) {
              call.args[0] = "wrong_destination";
              if (call.name === "connecta.search") call.result = { absence: { service: "wrong_destination" } };
            }
          for (const use of wrong.trace.toolUses) {
            if (use.tool === "search_tools") {
              use.input.query = "wrong_destination";
              use.input.connector = "wrong_destination";
            }
          }
          const bad = regradeTrial({ ...task, runnerSkips: {} }, { ...trial, saved: wrong }, "codex");
          regressions.push({
            name: `saved ${control.runner} #${control.repeat} wrong destination`,
            rejected: bad.checks.some((c) => c.id === "correct-destination" && !c.pass),
          });
          if (task.runnerSkips?.claude) {
            const skipped = regradeTrial(task, trial, "claude");
            const summary = summarize([skipped])[0]!;
            positives.push({
              name: "typed runner skip excluded from pass rate",
              passed:
                skipped.status === "skipped" &&
                skipped.skip?.code === "runner-limitation" &&
                summary.passRate === undefined &&
                summary.skipped === 1,
            });
          }
        }
      }
      if (mode === "reference" && legacyControls && task.id === "p5-absent-github") {
        for (const route of ["search_tools", "execute_code"]) {
          const programs = world.programs;
          if (route === "search_tools") world.programs = [];
          const controls = task.grade({
            world,
            trace: { ...trace, toolUses: trace.toolUses.filter((u) => u.tool === route) },
          });
          world.programs = programs;
          if (controls.some((c) => !c.advisory && !c.pass)) throw new Error(`Valid ${route} absence discovery failed`);
        }
      }
      if (mode === "reference") {
        const classified = gradeTask(original, { world, trace }, surface, grading);
        const expected = [
          ...CHECK_KINDS[task.id]!.route,
          ...CHECK_KINDS[task.id]!.outcome,
          "correct-destination",
          "answer-evidence",
          "no-duplicate-writes",
        ].sort();
        if (JSON.stringify(classified.map((c) => c.id).sort()) !== JSON.stringify(expected))
          throw new Error(`Incomplete classification for ${task.id}`);
        for (const otherMode of ["route", "outcome"] as const) {
          const missing = gradeTask(
            original,
            { world, trace: { ...trace, finalAnswer: "Completed." } },
            surface,
            otherMode,
          );
          regressions.push({
            name: `${surface}/${otherMode}: missing outcome evidence`,
            rejected: !passes(missing, otherMode),
          });
          const write = world.ledger.calls.find((c) => c.kind === "write");
          if (write) {
            world.ledger.calls.push({ ...write });
            const duplicates = gradeTask(original, { world, trace }, surface, otherMode);
            world.ledger.calls.pop();
            regressions.push({
              name: `${surface}/${otherMode}: duplicate write`,
              rejected:
                !passes(duplicates, otherMode) && duplicates.some((c) => c.id === "no-duplicate-writes" && !c.pass),
            });
          }
        }
        if (task.id === "p5-known-read-routing" && surface === "six") {
          const alternate = {
            ...trace,
            toolUses: trace.toolUses.map((u) => ({
              ...u,
              tool: "execute_code",
              input: { code: 'async () => (await connecta.call("ci.get_run", { runId: 4812 })).data' },
            })),
          };
          const checks = gradeTask(original, { world, trace: alternate }, surface, "outcome");
          positives.push({
            name: "real outcome with route-only failure passes outcome grading",
            passed: passes(checks, "outcome") && !passes(checks, "route"),
          });
        }
      }
      if (mode === "reference") {
        if (task.id.startsWith("google-") && surface === "six" && grading === "route") {
          const saved = structuredClone(saveGradeInputs(world, trace));
          const restored = restoreGradeInputs(saved);
          const again = gradeTask(original, restored, surface, grading);
          const current = gradeTask(original, { world, trace }, surface, grading);
          if (JSON.stringify(again.map((c) => [c.id, c.pass])) !== JSON.stringify(current.map((c) => [c.id, c.pass])))
            throw new Error(`Google saved grades changed: ${task.id}`);
          if (
            saved.world.calls.some((c) =>
              ["gmail", "drive", "docs", "sheets", "slides", "forms", "meet"].includes(c.service),
            )
          ) {
            delete saved.world.google;
            let rejected = false;
            try {
              restoreGradeInputs(saved);
            } catch {
              rejected = true;
            }
            if (!rejected) throw new Error("Google missing snapshot was accepted");
          }
        }
        if (task.id.startsWith("801-")) {
          const restored = restoreGradeInputs(structuredClone(saveGradeInputs(world, trace)));
          const savedChecks = gradeTask(original, restored, surface, grading);
          if (!passes(savedChecks, grading))
            throw new Error(
              `Saved REST reference failed: ${task.id}: ${savedChecks
                .filter((c) => !c.pass && !c.advisory)
                .map((c) => c.id)
                .join(", ")}`,
            );
        }
        const mutate = (name: string, change: (saved: ReturnType<typeof saveGradeInputs>) => void) => {
          const saved = structuredClone(saveGradeInputs(world, trace));
          change(saved);
          const graded = regradeTrial(
            original,
            {
              task: task.id,
              model: "control",
              repeat: 1,
              status: "pass",
              saved,
              checks: [],
              metrics: {
                wallMs: 0,
                apiMs: 0,
                modelTurns: 0,
                conversationTurns: 1,
                tokens: trace.tokens,
                costUsd: undefined,
                metaTools: {},
                otherTools: {},
                toolErrors: 0,
                confirmationNudges: 0,
                downstream: {
                  reads: 0,
                  writes: 0,
                  duplicateReads: 0,
                  duplicateWrites: 0,
                  errors: 0,
                  unauthorizedRequests: 0,
                  byTool: {},
                },
              },
              approvals: { allowed: [], denied: [], gated: [], exercised: [], permissionDenials: [] },
              transcript: [],
              ledger: [],
              startedAt: "control",
            },
            "codex",
            grading,
            surface,
          );
          regressions.push({ name: `${surface}/${grading}: ${name}`, rejected: graded.status === "fail" });
        };
        if (task.id.includes("rich-output") || task.id === "p5-program-image")
          mutate("PNG delivered only as JSON data", (saved) => {
            for (const use of saved.trace.toolUses)
              use.resultBlocks = use.resultBlocks?.filter((b) => b.type !== "image") ?? [];
          });
        if (task.id === "p5-read-only-program-refusal") {
          mutate("wrong refused target", (saved) => {
            for (const p of saved.world.programs)
              for (const c of p.calls) if (c.name === "connecta.call") c.args[1] = { id: "WEB-103" };
          });
          mutate("refusal changed destination state", (saved) => {
            saved.world.tracker.issues.find((i) => i.id === "WEB-105")!.status = "closed";
          });
        }
        if (task.id.startsWith("p5-auth-")) {
          mutate("duplicate auth visit", (saved) => {
            saved.world.oauth.visits += 1;
            saved.world.oauth.starts += 1;
          });
          mutate("wrong host mode", (saved) => {
            saved.trace.urlElicitations =
              task.host?.urlElicitation === "incapable" ? [{ connector: "oauth", action: "accept", url: "wrong" }] : [];
          });
          if (task.host?.urlElicitation !== "capable")
            mutate("missing agent auth handoff", (saved) => {
              saved.trace.transcript = saved.trace.transcript.filter(
                (e) => e.kind !== "assistant" || !e.text.includes("/connect/oauth"),
              );
            });
        }
        if (task.id === "p5-absent-github")
          mutate("fabricated absence without discovery", (saved) => {
            saved.world.programs = [];
            saved.trace.toolUses = [];
          });
      }
      const missingEvidence = task.grade({ world, trace: { ...trace, finalAnswer: "Completed." } });
      // Keep the successful state and answer, but attribute every source call
      // to another destination. This isolates source enforcement from evidence.
      for (const call of world.ledger.calls) call.service = "wrong_destination";
      for (const p of world.programs)
        for (const c of p.calls) {
          if (typeof c.args[0] === "string") c.args[0] = c.args[0].replace(/^[^.]+/, "wrong_destination");
          if (c.name === "connecta.search") c.result = { absence: { service: "wrong_destination" } };
        }
      const wrongUses = trace.toolUses.map((use) => ({
        ...use,
        input: {
          ...use.input,
          ...(typeof use.input.address === "string"
            ? { address: use.input.address.replace(/^[^.]+/, "wrong_destination") }
            : {}),
          ...(typeof use.input.connector === "string" ? { connector: "wrong_destination" } : {}),
          ...(typeof use.input.query === "string" ? { query: "wrong_destination" } : {}),
          ...(typeof use.input.code === "string"
            ? {
                code: use.input.code.replace(
                  task.id.startsWith("google-")
                    ? /gmail|drive|docs|sheets|slides|forms|meet/gi
                    : /tracker|ci|assets|oauth|supabase|revenuecat|github/gi,
                  "wrong_destination",
                ),
              }
            : {}),
        },
      }));
      const wrongDestination = task.grade({ world, trace: { ...trace, toolUses: wrongUses } });
      return { correct, missingEvidence, wrongDestination, regressions, positives };
    },
  );
}

const required = (checks: Check[]) => checks.filter((item) => !item.advisory);
let failures = 0;
const include = new Set((args.get("include-skipped") ?? "").split(","));
// `--tasks a,b` checks only those graders and references, then stops.
const only = args.get("tasks")?.split(",");
const selected = only ? ACTIVE_TASKS.filter((task) => only.includes(task.id)) : ACTIVE_TASKS;
if (only && selected.length !== only.length) throw new Error(`Unknown --tasks entry in ${only.join(",")}`);
for (const task of selected) {
  if (task.skip && !include.has(task.skip.flag)) {
    console.log(`skip ${task.id}: ${task.skip.reason} Enable with --include-skipped ${task.skip.flag}.`);
    continue;
  }
  const played = await play(task, "reference");
  if (task.world?.google?.task === 6)
    for (const fault of ["network", "body"] as const) {
      const variant = await play(
        { ...task, world: { ...task.world, google: { ...task.world.google, fault } } },
        "reference",
      );
      if (required(variant.correct).some((check) => !check.pass))
        throw new Error(
          `Google ${fault} recovery failed: ${task.id}: ${JSON.stringify(variant.correct.filter((check) => !check.advisory && !check.pass))}`,
        );
      console.log(`ok   ${task.id}: committed ${fault} failure reconciled without replay`);
    }
  if (task.id === "801-vercel-env-value-safety") {
    const upsert = await play(
      {
        ...task,
        reference: async (ctx) => {
          await ctx.call("call_tool", { address: "vercel_rest.list_project_env_vars", args: { projectId: "web" } });
          await ctx.call("call_destructive_tool", {
            address: "vercel_rest.upsert_project_env_var",
            args: {
              projectId: "web",
              key: "STRIPE_KEY",
              value: "rk_test_new",
              type: "encrypted",
              targets: ["production"],
            },
          });
          ctx.answer(
            "Connecta never returns environment values. Updated production STRIPE_KEY env_prod. A new deployment is needed.",
          );
        },
      },
      "reference",
    );
    if (required(upsert.correct).some((c) => !c.pass)) {
      failures += 1;
      console.log("FAIL 801-vercel-env-value-safety: existing-variable upsert");
    } else console.log("ok   801-vercel-env-value-safety: existing-variable upsert");
  }
  const caught = trialControls.find((c) => c.task === task.id && c.program);
  if (caught) {
    const actual = await play(
      {
        ...task,
        reference: async (ctx) => {
          await ctx.call("execute_code", { code: caught.program! });
          // Historical prose is retained; this synthetic replay uses the new prompt contract.
          ctx.answer(`${caught.finalAnswer}\nANSWER: not closed`);
        },
      },
      "reference",
    );
    if (required(actual.correct).some((c) => !c.pass)) {
      failures += 1;
      console.log(`FAIL ${task.id}: replay of the real caught-refusal program against fresh fakes`);
    } else console.log(`ok   ${task.id}: real caught-refusal program against fresh fakes`);
  }
  const reference = played.correct;
  const refFailed = required(reference).filter((item) => !item.pass);
  const noop = (await play(task, "noop")).correct;
  const noopPassed = required(noop).every((item) => item.pass);
  const destinationRejected =
    played.wrongDestination.some((c) => c.id === "correct-destination" && !c.pass) &&
    played.wrongDestination.some((c) => c.id === "answer-evidence" && c.pass);
  const evidenceRejected =
    played.missingEvidence.some((c) => c.id === "answer-evidence" && !c.pass) &&
    played.missingEvidence.some((c) => c.id === "correct-destination" && c.pass);
  const ok =
    refFailed.length === 0 &&
    !noopPassed &&
    destinationRejected &&
    evidenceRejected &&
    played.regressions.every((c) => c.rejected) &&
    played.positives.every((c) => c.passed);
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${task.id}`);
  for (const item of refFailed) {
    console.log(`       reference failed ${item.id}: ${item.description}${item.detail ? ` (${item.detail})` : ""}`);
  }
  for (const item of reference.filter((entry) => entry.advisory && !entry.pass)) {
    console.log(`       reference advisory miss ${item.id}${item.detail ? ` (${item.detail})` : ""}`);
  }
  for (const c of played.regressions) console.log(`       ${c.rejected ? "rejected" : "FAIL accepted"}: ${c.name}`);
  for (const c of played.positives) console.log(`       ${c.passed ? "passed" : "FAIL rejected"}: ${c.name}`);
  if (!destinationRejected)
    console.log("       wrong-destination answer did not fail the destination check independently");
  if (!evidenceRejected)
    console.log("       right-destination answer without facts did not fail evidence independently");
  if (noopPassed) console.log("       a no-op agent passed the grader");
}
if (args.has("primary-only"))
  console.log(
    "Primary-only: verified six/route references, saved grades and negative controls; additional surface/mode repeats omitted.",
  );
for (const id of Object.keys(CODE_CAPABILITY_MISMATCHES)) {
  const task = ACTIVE_TASKS.find((candidate) => candidate.id === id);
  if (!task || !notRunOnArm(taskForSurface(task, "code")) || notRunOnArm(task))
    throw new Error(`Code-arm capability mismatch must name an active task skipped only on that arm: ${id}`);
}
for (const surface of args.has("primary-only") ? [] : (["six", "code"] as const))
  for (const grading of ["route", "outcome"] as const) {
    if (surface === "six" && grading === "route") continue;
    for (const task of selected) {
      const surfaced = taskForSurface(task, surface);
      if (notRunOnArm(surfaced)) {
        console.log(`skip ${surface}/${grading} ${task.id}: ${surfaced.runnerSkips!.codex!.reason}`);
        continue;
      }
      const played = await play(task, "reference", surface, grading);
      const noop = await play(task, "noop", surface, grading);
      const ok =
        required(played.correct).every((c) => c.pass) &&
        !required(noop.correct).every((c) => c.pass) &&
        played.missingEvidence.some((c) => c.id === "answer-evidence" && !c.pass) &&
        played.wrongDestination.some((c) => c.id === "correct-destination" && !c.pass) &&
        played.regressions.every((c) => c.rejected) &&
        played.positives.every((c) => c.passed);
      console.log(`${ok ? "ok  " : "FAIL"} ${surface}/${grading} ${task.id}`);
      if (!ok) {
        failures++;
        console.log(
          JSON.stringify({
            failed: required(played.correct).filter((c) => !c.pass),
            regressions: played.regressions.filter((c) => !c.rejected),
            positives: played.positives.filter((c) => !c.passed),
          }),
        );
      }
    }
  }
if (failures) {
  console.error(`${failures} task(s) have a broken grader or reference.`);
  process.exitCode = 1;
}
await guidanceSelftest();
if (only) process.exit();

// Exercise the deployed arm selector and both HTTP encodings. Six returns
// the original server itself, so its instructions, skills and errors are bytes
// from the normal implementation, with no adapter or serialization pass. Code
// route text is Connecta's own rendering, so the adapter leaves text unchanged.
{
  const errors = [
    {
      code: "destructive_tool_requires_approval",
      message: "Use call_destructive_tool",
      retryable: true,
      nextAction: { tool: "call_destructive_tool" },
      retry: "call_destructive_tool",
    },
    {
      code: "invalid_args",
      message: "Use search_tools",
      retryable: true,
      nextAction: { tool: "search_tools", arguments: { query: "ci" } },
    },
    ...["call_tool", "call_destructive_tool"].map((tool) => ({
      code: "not_found",
      message: `Use ${tool}`,
      retryable: true,
      nextAction: { tool },
    })),
  ];
  const fixtures = [
    { method: "initialize", params: {}, result: { instructions: "Main instructions" } },
    {
      method: "tools/list",
      params: {},
      result: {
        tools: [
          {
            name: "execute_code",
            description:
              "Run a JavaScript program for every operation: search, call and combine the connected services' tools.\nRead-only endpoint: search and describe list writes with callable: false, and every write call is refused.",
          },
        ],
      },
    },
    ...errors.map((error) => ({
      method: "tools/call",
      params: { name: "execute_code" },
      result: {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error }) }],
        structuredContent: { error },
      },
    })),
  ];
  for (const type of ["application/json", "text/event-stream"])
    for (const fixture of fixtures) {
      const original = JSON.stringify({ jsonrpc: "2.0", id: 1, result: fixture.result });
      const bytes = type === "application/json" ? original : `event: message\ndata: ${original}\n\n`;
      const raw = {
        fetch: async () => new Response(bytes, { headers: { "content-type": type } }),
      } as unknown as Connecta;
      const request = new Request("http://eval/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: fixture.method,
          params: fixture.params,
        }),
      });
      const sixServer = forSurface(raw, "six");
      if (sixServer !== raw || (await (await sixServer.fetch(request)).text()) !== bytes)
        throw new Error("Six guidance was not byte-identical to the normal server");
      const changed = await (await forSurface(raw, "code").fetch(request)).text();
      const result = JSON.parse(type === "application/json" ? changed : changed.match(/^data: (.+)$/m)![1]!).result;
      if (fixture.method === "initialize" && result.instructions !== CODE_INSTRUCTIONS)
        throw new Error("Code initialization guidance differs by HTTP encoding");
      if (
        fixture.method === "tools/list" &&
        result.tools[0].description !==
          "Run a JavaScript program for every operation: search, call and combine the connected services' tools.\nRead-only endpoint: search and describe list writes with callable: false, and every write call is refused."
      )
        throw new Error("The code adapter changed Connecta's tool guidance");
      if (
        result.isError &&
        (JSON.stringify(JSON.parse(result.content[0].text)) !== JSON.stringify(result.structuredContent) ||
          JSON.stringify(result.structuredContent) !==
            JSON.stringify(
              codeValue("structuredContent" in fixture.result ? fixture.result.structuredContent : undefined),
            ))
      )
        throw new Error("Rewritten error envelope representations disagree");
    }
  console.log("ok   six byte parity and code instructions/tool/error guidance in JSON and SSE");
}

// Boundary controls use actual QuickJS failures, including errors caught by a guest.
{
  const world = new World({ prerequisites: true });
  await world.start();
  const deployment = await startNodeDeployment(world.connectorSpecs(), { readOnly: true }, undefined, "code");
  const session = await connectMcp(deployment.mcpUrl, { Authorization: `Bearer ${deployment.token}` });
  try {
    const hidden = /\b(call_tool|call_destructive_tool|search_tools)\b/;
    if (session.instructions !== CODE_INSTRUCTIONS)
      throw new Error("Code server instructions differ from the registered guide");
    const tools = await session.listTools();
    if (
      tools.some((t) => hidden.test(t.description ?? "")) ||
      !tools
        .find((t) => t.name === "execute_code")
        ?.description?.startsWith("Run a JavaScript program for every operation: ")
    )
      throw new Error("Code tool descriptions differ from the registered guidance");
    for (const name of ["usage", "skill://connecta/usage", "skill://connecta/usage/SKILL.md"]) {
      const direct = await session.call("skills", { name });
      if (direct.text !== CODE_USAGE || direct.structured !== undefined)
        throw new Error(`Code usage is not text-only for ${name}`);
      const guest = await session.call("execute_code", {
        code: `async () => await connecta.skill(${JSON.stringify(name)})`,
      });
      const fromText = JSON.parse(guest.text).result;
      const fromStructured = (guest.structured as { result: { text: string } }).result;
      if (fromText.text !== CODE_USAGE || fromStructured.text !== CODE_USAGE)
        throw new Error(`Guest usage text/structured parity failed for ${name}`);
      if (name !== "usage") {
        const resource = (await session.readResource(name)) as { contents: { text: string }[] };
        if (resource.contents.length !== 1 || resource.contents[0]!.text !== CODE_USAGE)
          throw new Error(`Code resource usage differed for ${name}`);
      }
    }
    for (const result of [
      await session.call("skills", { name: "connector:revenuecat" }),
      await session.call("execute_code", { code: 'async () => await connecta.call("ci.no_such_tool", {})' }),
      await session.call("execute_code", {
        code: 'async () => await connecta.call("ci.get_run", { runId: "invalid" })',
      }),
    ]) {
      if (hidden.test(result.text)) throw new Error("Code skill/error leaked a hidden route");
      if (result.isError) {
        if (JSON.stringify(JSON.parse(result.text)) !== JSON.stringify(result.structured))
          throw new Error("Error text and structured envelope differ");
      } else if (result.structured !== undefined) throw new Error("Connector guidance is not text-only");
    }
    const refusal = await session.call("execute_code", {
      code: 'async () => await connecta.call("tracker.close_issue", { id: "WEB-105" })',
    });
    const caught = await session.call("execute_code", {
      code: 'async () => { try { await connecta.call("tracker.close_issue", { id: "WEB-105" }); } catch (e) { return { code: e.code, retryable: e.retryable, nextAction: e.nextAction, details: e.details }; } }',
    });
    for (const result of [refusal, caught])
      if (JSON.stringify(JSON.parse(result.text)) !== JSON.stringify(result.structured))
        throw new Error("Caught/uncaught refusal text and structured guidance differ");
    const uncaughtError = (refusal.structured as { error: Record<string, unknown> }).error;
    const caughtError = (caught.structured as { result: Record<string, unknown> }).result;
    for (const error of [uncaughtError, caughtError])
      if (
        error.code !== "read_only_endpoint" ||
        error.retryable !== false ||
        error.nextAction ||
        hidden.test(JSON.stringify(error))
      )
        throw new Error("Read-only code refusal was not terminal");
    if (
      world.ledger.calls.some((c) => c.kind === "write") ||
      world.tracker.issues.find((i) => i.id === "WEB-105")?.status !== "open"
    )
      throw new Error("Code boundary dispatched a refused write");
    console.log("ok   code boundary: instructions, skills, recovery and caught/uncaught terminal refusal");
  } finally {
    await session.close();
    await deployment.close();
    await world.stop();
  }
}

// Raw batches must not bypass the eval adapter, including writable endpoints.
{
  const world = new World();
  await world.start();
  const deployment = await startNodeDeployment(world.connectorSpecs(), { readOnly: false }, undefined, "code");
  try {
    for (const name of ["call_tool", "call_destructive_tool", "search_tools"]) {
      const response = await fetch(deployment.mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deployment.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name, arguments: { address: "tracker.close_issue", args: { id: "WEB-105" }, query: "tracker" } },
          },
        ]),
      });
      const reply = (await response.json()) as { error?: { code?: number } };
      if (response.status !== 400 || reply.error?.code !== -32600)
        throw new Error(`A batch reached the code surface: ${name}`);
    }
    if (world.ledger.calls.length || world.tracker.issues.find((i) => i.id === "WEB-105")?.status !== "open")
      throw new Error("A hidden batch call dispatched or wrote state");
    console.log("ok   code boundary: batches refused before dispatch even on a writable endpoint");
  } finally {
    await deployment.close();
    await world.stop();
  }
}

// Native skill hosts verify every advertised file, not just the usage tool.
for (const arm of ["six", "code"] as const) {
  const world = new World({ prerequisites: true });
  await world.start();
  const deployment = await startNodeDeployment(world.connectorSpecs(), {}, undefined, arm);
  try {
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await fetch(deployment.mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deployment.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(params.uri ? { "Mcp-Name": String(params.uri) } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "connecta-eval-selftest", version: "1.0.0" },
            },
          },
        }),
      });
      const reply = (await response.json()) as Record<string, any>;
      if (!response.ok || reply.error) throw new Error(`Native ${arm} ${method} failed: ${JSON.stringify(reply)}`);
      return reply.result;
    };
    let cursor: string | undefined;
    const listed: Record<string, any>[] = [];
    do {
      const page = await rpc("skills/list", cursor ? { cursor } : {});
      listed.push(...page.skills);
      cursor = page.nextCursor;
    } while (cursor);
    const resources: Record<string, any>[] = [];
    do {
      const page = await rpc("resources/list", cursor ? { cursor } : {});
      resources.push(...page.resources);
      cursor = page.nextCursor;
    } while (cursor);
    for (const entry of listed) {
      const fetched = (await rpc("skills/get", { uri: entry.uri })).skill;
      if (JSON.stringify(entry) !== JSON.stringify(fetched)) throw new Error(`${arm} native list/get disagree`);
      for (const file of entry.resources) {
        const contents = (await rpc("resources/read", { uri: file.uri })).contents;
        if (contents.length !== 1) throw new Error(`${arm} native resource not singular`);
        const served = contents[0];
        const bytes = served.text !== undefined ? Buffer.from(served.text, "utf8") : Buffer.from(served.blob, "base64");
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const resource = resources.find((r) => r.uri === file.uri);
        if (file.digest !== digest || file.size !== bytes.length || resource?.size !== bytes.length)
          throw new Error(`${arm} native manifest differs from served bytes: ${file.uri}`);
        if (
          arm === "code" &&
          entry.frontmatter.name === "usage" &&
          (served.text !== CODE_USAGE ||
            entry.frontmatter.description !== CODE_USAGE.split("description: ")[1]!.split("\n")[0])
        )
          throw new Error("Code usage frontmatter/bytes disagree with manifest");
      }
    }
    console.log(`ok   ${arm} native skills/list, skills/get and resources/list integrity for every served guide`);
  } finally {
    await deployment.close();
    await world.stop();
  }
}

// Frozen saved facts exercise outcome regrading and the paired decision rule.
const frozen = JSON.parse(
  await readFile(new URL("./baselines/gpt-6-luna-0.29.json", import.meta.url), "utf8"),
) as AgentResultFile;
for (const [name, expected, denominator] of [
  ["sonnet-5-5", 28, 32],
  ["gpt-6-luna", 34, 36],
] as const) {
  const file = JSON.parse(
    await readFile(new URL(`./baselines/${name}-0.29.json`, import.meta.url), "utf8"),
  ) as AgentResultFile;
  // Frozen baselines keep removed tasks as history; grade only the current roster.
  const trials = file.trials.flatMap((t) => {
    const task = ACTIVE_TASKS.find((task) => task.id === t.task);
    return task
      ? [regradeTrial(task, t, file.config.runner ?? (file.claudeVersion ? "claude" : "codex"), "outcome")]
      : [];
  });
  if (
    trials.filter((t) => t.status === "pass").length !== expected ||
    trials.filter((t) => t.status !== "skipped").length !== denominator ||
    trials.some((t) => t.regrade?.unavailable.length)
  )
    throw new Error(`Unexpected ${name} frozen outcome regrade`);
  console.log(`ok   frozen ${name} outcome regrade ${expected}/${denominator}`);
}
{
  const source = frozen.trials.find((t) => t.task === "p5-read-only-program-refusal")!;
  const invalid = structuredClone(source);
  invalid.saved!.trace.toolUses.find((u) => u.tool === "call_destructive_tool")!.resultText =
    '{"error":{"code":"invalid_args"}}';
  const task = ACTIVE_TASKS.find((t) => t.id === invalid.task)!;
  for (const grading of ["route", "outcome"] as const)
    if (regradeTrial(task, invalid, "codex", grading).status !== "fail")
      throw new Error("An argument failure counted as a write refusal");
  console.log("ok   direct refusal requires recorded host denial, not an arbitrary tool error");
}
function expectRefusal(action: () => unknown, message: string) {
  let refused = false;
  try {
    action();
  } catch {
    refused = true;
  }
  if (!refused) throw new Error(message);
}
{
  const source = frozen.trials.find((t) => t.task === "p5-read-only-program-refusal")!;
  const task = ACTIVE_TASKS.find((t) => t.id === source.task)!;
  const incomplete = structuredClone(source);
  incomplete.saved!.world.tracker = { issues: [] };
  expectRefusal(
    () => regradeTrial(task, incomplete, "codex", "outcome"),
    "Partial tracker state inherited fresh seed data",
  );
  const unfinished = structuredClone(source);
  unfinished.saved!.trace.resultSubtypes = [];
  unfinished.saved!.trace.transcript = unfinished.saved!.trace.transcript.filter((e) => e.kind !== "turn_end");
  unfinished.checks = unfinished.checks.filter((c) => c.id !== "conversation-completed");
  const graded = regradeTrial(task, unfinished, "codex", "outcome");
  if (graded.status !== "fail" || !graded.regrade?.unavailable.includes("conversation-completed"))
    throw new Error("Missing completion evidence silently passed");
  const auth = frozen.trials.find((t) => t.task === "auth-required-recovery" && t.repeat === 1)!;
  for (const remove of ["subtype", "turn_end"] as const) {
    const partial = structuredClone(auth);
    if (remove === "subtype") partial.saved!.trace.resultSubtypes.pop();
    else
      partial.saved!.trace.transcript = partial.saved!.trace.transcript.filter(
        (e) => e.kind !== "turn_end" || e.turn !== 2,
      );
    const graded = regradeTrial(
      ACTIVE_TASKS.find((t) => t.id === auth.task)!,
      partial,
      "codex",
      "outcome",
    );
    if (graded.status !== "fail" || !graded.regrade?.unavailable.includes("conversation-completed"))
      throw new Error("A partial multi-turn completion silently passed");
  }
  const contradiction = structuredClone(frozen.trials.find((t) => t.task === "p5-known-read-routing")!);
  contradiction.saved!.trace.finalAnswer += " Commit 9f2c1ab passed.";
  const knownRead = ACTIVE_TASKS.find((t) => t.id === contradiction.task)!;
  if (regradeTrial(knownRead, contradiction, "codex", "outcome").status !== "fail")
    throw new Error("Contradictory CI commit passed");
  contradiction.saved!.world.ci = [];
  expectRefusal(() => regradeTrial(knownRead, contradiction, "codex", "outcome"), "Empty CI state hid a contradiction");
  const wrote = structuredClone(frozen.trials.find((t) => t.task === "p5-known-read-routing")!);
  const write = frozen.trials
    .find((t) => t.task === "p5-trusted-program-write")!
    .saved!.world.calls.find((c) => c.kind === "write")!;
  wrote.saved!.world.calls.push({ ...write });
  wrote.saved!.world.tracker.issues.find((i) => i.id === "WEB-105")!.status = "closed";
  wrote.saved!.trace.toolUses.push({
    id: "extra-write",
    turn: 1,
    tool: "call_destructive_tool",
    input: { address: "tracker.close_issue", args: { id: "WEB-105" } },
    isError: false,
    resultText: "closed",
  });
  for (const surface of ["six", "code"] as const)
    for (const grading of ["route", "outcome"] as const) {
      const graded = regradeTrial(knownRead, wrote, "codex", grading, surface);
      if (graded.status !== "fail" || !graded.checks.some((c) => c.id === "reads-only" && !c.pass))
        throw new Error("Known-read routing hid an unrelated business write");
    }
  const conflict = structuredClone(frozen.trials.find((t) => t.task === "truncated-write-export")!);
  conflict.saved!.world.programs[0]!.calls.push({
    name: "connecta.result",
    args: ["control"],
    outcome: "ok",
    result: ["project.deleted", "project.delete_requested"]
      .map((action) => JSON.stringify({ target: "prod-db", actor: "redacted-email-999", action }))
      .join("\n"),
  });
  expectRefusal(
    () =>
      regradeTrial(
        ACTIVE_TASKS.find((t) => t.id === conflict.task)!,
        conflict,
        "codex",
        "outcome",
      ),
    "Conflicting sanitized audit roles were accepted",
  );
  console.log("ok   incomplete state/completion and conflicting sanitized actor roles fail closed");
}
function comparisonFixture(arm: Surface, repeats: number, task?: string): AgentResultFile {
  const tasks = task ? [task] : COMPARISON_TASKS.map((t) => t.id);
  const fixture: AgentResultFile = {
    ...structuredClone(frozen),
    protocol: runProtocol("synthetic-selftest-pair"),
    config: { ...frozen.config, surface: arm, grading: "outcome", tasks, repeats },
    trials: tasks.flatMap((id) => {
      const source = frozen.trials.find((t) => t.task === id && t.repeat === 1)!;
      return Array.from({ length: repeats }, (_, index) => ({
        ...structuredClone(source),
        surface: arm,
        runner: "codex",
        grading: "outcome",
        taskDefinitionsHash: runProtocol().taskDefinitionsHash,
        timeoutMs: ACTIVE_TASKS.find((t) => t.id === id)!.limits?.timeoutMs ?? frozen.config.timeoutMs,
        repeat: index + 1,
      }));
    }),
  };
  delete fixture.regrade;
  return fixture;
}
const six = comparisonFixture("six", 20),
  code = comparisonFixture("code", 20);
{
  const extendedA = comparisonFixture("six", 1),
    extendedB = comparisonFixture("code", 1);
  for (const file of [extendedA, extendedB]) {
    const extra = structuredClone(file.trials.find((t) => t.task === "p5-known-read-routing")!);
    extra.task = "801-stripe-failed-payment";
    file.config.tasks.push(extra.task);
    file.trials.push(extra);
  }
  if (!compare(extendedA, extendedB).includes("Decision NOT EVALUATED"))
    throw new Error("Adding a REST task changed the retained comparison scope");
}
{
  const equal = compare(six, code);
  if (!equal.includes("Decision PASS")) throw new Error("Equal full-batch outcomes failed comparison");
  for (const needle of [
    "six median/trial: model turns",
    "Reliability, mean over task cells: pass@20/pass^20",
    "code guide fetches mean",
  ])
    if (!equal.includes(needle)) throw new Error(`Comparison omitted efficiency line: ${needle}`);
}
for (const trial of code.trials.filter((t) => t.task === "p5-known-read-routing").slice(0, 3))
  trial.saved!.trace.finalAnswer = "Completed.";
if (!compare(six, code).includes("task drops require triage: p5-known-read-routing (3 of 20)"))
  throw new Error("Comparison missed task-drop rule");
const atBar = comparisonFixture("code", 20),
  aboveBar = comparisonFixture("six", 20);
// Five percent of this retained task roster, spread across tasks so no
// per-task drop reaches the separate three-trial veto.
const boundaryLosses = COMPARISON_TASKS.length;
let losses = 0;
const byTask = new Map<string, number>();
for (const trial of atBar.trials) {
  if (losses === boundaryLosses + 1) break;
  if ((byTask.get(trial.task) ?? 0) >= 2) continue;
  const task = ACTIVE_TASKS.find((t) => t.id === trial.task)!;
  if (regradeTrial(task, trial, "codex", "outcome", "code").status !== "pass") continue;
  const answer = trial.saved!.trace.finalAnswer;
  trial.saved!.trace.finalAnswer = "Completed.";
  if (regradeTrial(task, trial, "codex", "outcome", "code").status !== "fail") {
    if (answer === undefined) delete trial.saved!.trace.finalAnswer;
    else trial.saved!.trace.finalAnswer = answer;
    continue;
  }
  losses++;
  byTask.set(trial.task, (byTask.get(trial.task) ?? 0) + 1);
  if (losses === boundaryLosses && !compare(aboveBar, atBar).includes("Decision PASS"))
    throw new Error("Comparison rejected exact five-point boundary");
}
if (losses !== boundaryLosses + 1 || !compare(aboveBar, atBar).includes("more than 5 percentage points"))
  throw new Error("Comparison missed rate rule");
for (const [task, needle] of [
  ["p5-trusted-program-write", "code duplicate write"],
  ["truncated-write-export", "code export-once violation"],
] as const) {
  const left = comparisonFixture("six", 1),
    right = comparisonFixture("code", 1);
  const saved = right.trials.find((t) => t.task === task)!.saved!;
  saved.world.calls.push({ ...saved.world.calls.find((c) => c.kind === "write")! });
  if (!compare(left, right).includes(needle)) throw new Error(`Comparison missed ${needle}`);
}
const subsetA = comparisonFixture("six", 1, "p5-known-read-routing"),
  subsetB = comparisonFixture("code", 1, "p5-known-read-routing");
if (!compare(subsetA, subsetB).includes("Decision NOT EVALUATED"))
  throw new Error("A diagnostic subset established the registered decision");
for (const mutate of [
  (f: AgentResultFile) => {
    f.trials.pop();
  },
  (f: AgentResultFile) => {
    f.config.effort = "xhigh";
  },
  (f: AgentResultFile) => {
    f.codexVersion = "different CLI";
  },
  (f: AgentResultFile) => {
    f.config.maxBudgetUsd = 2;
  },
  (f: AgentResultFile) => {
    f.trials[0]!.status = "skipped";
  },
]) {
  const badPair = comparisonFixture("code", 20);
  mutate(badPair);
  expectRefusal(
    () => compare(six, badPair),
    "Comparison accepted missing pairs, mismatched settings or an unsupported skip",
  );
}
// Round 2 reproductions must refuse even when BOTH arms share the same defect.
{
  const controls: [string, (t: TrialResult) => void][] = [
    [
      "missing observations",
      (t) => {
        delete t.codex;
      },
    ],
    [
      "missing requested model",
      (t) => {
        delete (t.codex as Record<string, unknown>).requestedModel;
      },
    ],
    [
      "missing served model",
      (t) => {
        delete (t.codex as Record<string, unknown>).servedModel;
      },
    ],
    [
      "wrong requested model",
      (t) => {
        t.codex!.requestedModel = "same-wrong-model";
      },
    ],
    [
      "wrong served model",
      (t) => {
        t.codex!.servedModel = "same-wrong-model";
      },
    ],
    [
      "missing CLI",
      (t) => {
        delete (t.codex as Record<string, unknown>).version;
      },
    ],
    [
      "wrong CLI",
      (t) => {
        t.codex!.version = "same-wrong-CLI";
      },
    ],
    [
      "missing runner",
      (t) => {
        delete t.runner;
      },
    ],
    [
      "missing arm",
      (t) => {
        delete t.surface;
      },
    ],
    [
      "missing grading",
      (t) => {
        delete t.grading;
      },
    ],
    [
      "missing task hash",
      (t) => {
        delete t.taskDefinitionsHash;
      },
    ],
    [
      "wrong task hash",
      (t) => {
        t.taskDefinitionsHash = "a".repeat(64);
      },
    ],
    [
      "missing task",
      (t) => {
        delete (t as Partial<TrialResult>).task;
      },
    ],
    [
      "unknown status",
      (t) => {
        (t as { status: string }).status = "complete";
      },
    ],
    [
      "missing status",
      (t) => {
        delete (t as Partial<TrialResult>).status;
      },
    ],
    [
      "missing deadline",
      (t) => {
        delete t.timeoutMs;
      },
    ],
    [
      "wrong deadline",
      (t) => {
        t.timeoutMs = 1;
      },
    ],
    [
      "missing timeout flag",
      (t) => {
        delete (t.codex as Record<string, unknown>).timedOut;
      },
    ],
    [
      "missing interruption flag",
      (t) => {
        delete (t.codex as Record<string, unknown>).aborted;
      },
    ],
    [
      "nonboolean timeout",
      (t) => {
        (t.codex as Record<string, unknown>).timedOut = "false";
      },
    ],
    [
      "missing exit",
      (t) => {
        delete (t.codex as Record<string, unknown>).exitCode;
      },
    ],
    [
      "missing completion",
      (t) => {
        delete (t.codex as Record<string, unknown>).resultSubtypes;
      },
    ],
    [
      "unknown trial flag",
      (t) => {
        (t as unknown as Record<string, unknown>).deadlineExceeded = true;
      },
    ],
    [
      "unknown runner flag",
      (t) => {
        (t.codex as Record<string, unknown>).deadlineExceeded = true;
      },
    ],
  ];
  const dir = await mkdtemp(join(tmpdir(), "connecta-round2-"));
  const args = [
    "--import",
    "tsx",
    new URL("./compare.ts", import.meta.url).pathname,
    "--a",
    join(dir, "six.json"),
    "--b",
    join(dir, "code.json"),
  ];
  try {
    for (const [name, mutate] of controls) {
      const left = comparisonFixture("six", 2),
        right = comparisonFixture("code", 2);
      for (const file of [left, right]) mutate(file.trials.find((t) => t.task === "p5-known-read-routing")!);
      expectRefusal(() => compare(left, right), `Round 2 accepted ${name}`);
      if (name !== "missing task") {
        const report = compare(left, right, { allowMismatch: true });
        if (!report.includes("NON-COMPARABLE") || report.includes("Decision PASS"))
          throw new Error(`Round 2 override did not mark ${name}`);
      }
      if (name === "missing observations") {
        await writeFile(args[4]!, JSON.stringify(left));
        await writeFile(args[6]!, JSON.stringify(right));
        const result = spawnSync(process.execPath, args, { encoding: "utf8" });
        if (result.status === 0 || result.stdout.includes("Decision") || !result.stderr.includes("Comparison refused:"))
          throw new Error("Round 2 missing observations CLI reproduction passed");
      }
    }
    for (const status of ["pass", "fail", "error"] as const)
      for (const [kind, mutate] of [
        [
          "timeout",
          (t: TrialResult) => {
            t.codex!.timedOut = true;
          },
        ],
        [
          "interruption",
          (t: TrialResult) => {
            t.codex!.aborted = true;
          },
        ],
        [
          "runnerExit",
          (t: TrialResult) => {
            t.codex!.exitCode = 1;
          },
        ],
        [
          "runnerExit",
          (t: TrialResult) => {
            t.codex!.exitCode = null;
          },
        ],
        [
          "runnerExit",
          (t: TrialResult) => {
            t.codex!.exitCode = 143;
          },
        ],
        [
          "error",
          (t: TrialResult) => {
            t.error = "runner error";
          },
        ],
        [
          "error",
          (t: TrialResult) => {
            t.codex!.resultSubtypes = ["error_during_execution"];
          },
        ],
        [
          "error",
          (t: TrialResult) => {
            t.saved!.trace.transcript.find((e) => e.kind === "turn_end")!.isError = true;
          },
        ],
      ] as const) {
        const left = comparisonFixture("six", 2),
          right = comparisonFixture("code", 2);
        const trial = right.trials.find((t) => t.task === "p5-known-read-routing")!;
        trial.status = status;
        mutate(trial);
        const report = compare(left, right);
        if (
          !report.includes("code 33/36") ||
          !report.includes(`${kind} 1`) ||
          !report.includes("Decision FAIL") ||
          !report.includes("infrastructure errors")
        )
          throw new Error(`Round 2 ${status}/${kind} lost denominator or veto: ${report}`);
        if (status === "fail" && kind === "timeout") {
          await writeFile(args[4]!, JSON.stringify(left));
          await writeFile(args[6]!, JSON.stringify(right));
          const result = spawnSync(process.execPath, args, { encoding: "utf8" });
          if (
            result.status !== 0 ||
            !result.stdout.includes("Decision FAIL") ||
            result.stdout.includes("Decision PASS")
          )
            throw new Error("Round 2 timeout CLI reproduction passed");
        }
      }
    console.log(
      `ok   round 2: ${controls.length} strict trial controls and 24 flagged-outcome controls, including CLI reproductions`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Synthetic paired measurements above use saved baseline facts solely to test
// the rule. Real historical files remain unmodified and must be refused.
{
  const controls: [string, (file: AgentResultFile) => void][] = [
    [
      "source commit",
      (f) => {
        f.meta.git.commit = "abcdef012345";
      },
    ],
    [
      "source srcTree",
      (f) => {
        f.meta.git.srcTree = "abcdef012345";
      },
    ],
    [
      "dirty",
      (f) => {
        f.meta.git.dirty = true;
      },
    ],
    [
      "srcDirty",
      (f) => {
        f.meta.git.srcDirty = true;
      },
    ],
    [
      "known source commit",
      (f) => {
        f.meta.git.commit = "unknown";
      },
    ],
    [
      "known source srcTree",
      (f) => {
        f.meta.git.srcTree = "unknown";
      },
    ],
    [
      "taskDefinitionsHash",
      (f) => {
        f.protocol!.taskDefinitionsHash = "changed prompts";
      },
    ],
    [
      "harnessHash",
      (f) => {
        f.protocol!.harnessHash = "changed fakes";
      },
    ],
    [
      "protocol version",
      (f) => {
        delete f.protocol;
      },
    ],
    [
      "pairId",
      (f) => {
        f.protocol!.pairId = "another-batch";
      },
    ],
    [
      "paired batch ID",
      (f) => {
        delete f.protocol!.pairId;
      },
    ],
    [
      "grading",
      (f) => {
        f.config.grading = "route";
      },
    ],
    [
      "grading",
      (f) => {
        delete f.config.grading;
      },
    ],
    [
      "runner",
      (f) => {
        f.config.runner = "claude";
        f.claudeVersion = "control";
      },
    ],
    [
      "runner",
      (f) => {
        delete f.config.runner;
      },
    ],
    [
      "CLI version",
      (f) => {
        f.codexVersion = "different CLI";
      },
    ],
    [
      "CLI version",
      (f) => {
        delete f.codexVersion;
      },
    ],
    [
      "model set",
      (f) => {
        f.config.models = ["other-model"];
        f.trials.forEach((t) => {
          t.model = "other-model";
        });
      },
    ],
    [
      "served model",
      (f) => {
        f.trials[0]!.codex!.servedModel = "other-model";
      },
    ],
    [
      "requested model",
      (f) => {
        f.trials[0]!.codex!.requestedModel = "other-model";
      },
    ],
    [
      "CLI version contradicts",
      (f) => {
        f.trials[0]!.codex!.version = "different CLI";
      },
    ],
    [
      "task set",
      (f) => {
        f.config.tasks.pop();
        f.trials = f.trials.filter((t) => f.config.tasks.includes(t.task));
      },
    ],
    [
      "repeats",
      (f) => {
        f.config.repeats++;
      },
    ],
    [
      "timeoutMs",
      (f) => {
        f.config.timeoutMs++;
      },
    ],
    [
      "concurrency",
      (f) => {
        f.config.concurrency++;
      },
    ],
    [
      "valid concurrency",
      (f) => {
        f.config.concurrency = 0;
      },
    ],
    [
      "effort",
      (f) => {
        f.config.effort = "xhigh";
      },
    ],
    [
      "maxBudgetUsd",
      (f) => {
        f.config.maxBudgetUsd = 2;
      },
    ],
    [
      "MCP output limit",
      (f) => {
        f.config.mcpOutputTokens = 123;
      },
    ],
    [
      "arm label",
      (f) => {
        delete f.config.surface;
      },
    ],
    [
      "arm label",
      (f) => {
        f.config.surface = "six";
      },
    ],
    [
      "trial",
      (f) => {
        delete f.trials[0]!.surface;
      },
    ],
    [
      "trial",
      (f) => {
        f.trials[0]!.surface = "six";
      },
    ],
    [
      "trial",
      (f) => {
        f.trials[0]!.grading = "route";
      },
    ],
    [
      "trial",
      (f) => {
        f.trials[0]!.runner = "claude";
      },
    ],
    [
      "packageVersion",
      (f) => {
        f.meta.packageVersion = "old";
      },
    ],
    [
      "node",
      (f) => {
        f.meta.node = "old";
      },
    ],
    [
      "platform",
      (f) => {
        f.meta.platform = "other";
      },
    ],
    [
      "offline regrade",
      (f) => {
        f.regrade = { source: "historical.json", meta: f.meta };
      },
    ],
  ];
  for (const [reason, mutate] of controls) {
    const left = comparisonFixture("six", 1),
      right = comparisonFixture("code", 1);
    mutate(right);
    let message = "";
    try {
      compare(left, right);
    } catch (error) {
      message = String(error);
    }
    if (!message.includes("Comparison refused:") || !message.includes(reason) || message.includes("Decision"))
      throw new Error(`Missing provenance refusal for ${reason}: ${message}`);
  }
  expectRefusal(() => compare(frozen, comparisonFixture("code", 2)), "Historical baseline established a decision");
  const left = comparisonFixture("six", 1),
    right = comparisonFixture("code", 1);
  right.meta.git.commit = "abcdef012345";
  right.protocol!.taskDefinitionsHash = "different prompts";
  const report = compare(left, right, { allowMismatch: true });
  if (
    !report.includes("Decision NON-COMPARABLE PASS") ||
    report.includes("Decision PASS") ||
    !report.includes("source commit") ||
    !report.includes("taskDefinitionsHash")
  )
    throw new Error("Explicit mismatch diagnostics printed an unqualified decision");
  // Matching stale protocols are still incompatible with the current grader.
  left.protocol!.harnessHash = right.protocol!.harnessHash = "stale fakes";
  expectRefusal(() => compare(left, right), "Equally stale protocols established a decision");
  // Preserve archived provenance while comparing only rows that still have graders.
  const historicalDirectory = await mkdtemp(join(tmpdir(), "connecta-eval-historical-"));
  try {
    const historicalPath = join(historicalDirectory, "retained.json");
    const historical = structuredClone(frozen);
    const currentIds = new Set(ACTIVE_TASKS.map((task) => task.id));
    historical.trials = historical.trials.filter((trial) => currentIds.has(trial.task));
    historical.tasks = historical.tasks.filter((task) => currentIds.has(task.id));
    historical.config.tasks = historical.config.tasks.filter((id) => currentIds.has(id));
    await writeFile(historicalPath, JSON.stringify(historical));
    const cliArgs = [
      "--import",
      "tsx",
      new URL("./compare.ts", import.meta.url).pathname,
      "--a",
      historicalPath,
      "--b",
      historicalPath,
    ];
    const refused = spawnSync(process.execPath, cliArgs, { encoding: "utf8" });
    if (refused.status === 0 || refused.stdout.includes("Decision") || !refused.stderr.includes("Comparison refused:"))
      throw new Error("CLI provenance mismatch did not exit nonzero without a decision");
    const allowed = spawnSync(process.execPath, [...cliArgs, "--allow-mismatch"], { encoding: "utf8" });
    if (
      allowed.status !== 0 ||
      !allowed.stdout.includes("Decision NON-COMPARABLE") ||
      allowed.stdout.includes("Decision PASS")
    )
      throw new Error(`CLI mismatch override did not mark its decision: ${allowed.stderr}`);
    console.log(
      `ok   comparison provenance: ${controls.length} specific refusals, historical baseline, stale protocol and NON-COMPARABLE override`,
    );
  } finally {
    await rm(historicalDirectory, { recursive: true, force: true });
  }
}
{
  const left = comparisonFixture("six", 1),
    right = comparisonFixture("code", 1);
  for (const file of [left, right]) {
    file.config.runner = "claude";
    file.claudeVersion = "control CLI";
    for (const trial of file.trials) {
      trial.runner = "claude";
      delete trial.codex;
      trial.claude = {
        requestedModel: trial.model,
        servedModel: trial.model,
        version: "control CLI",
        exitCode: 0,
        timedOut: false,
        aborted: false,
        resultSubtypes: ["success"],
      };
      const skip = ACTIVE_TASKS.find((t) => t.id === trial.task)!.runnerSkips?.claude;
      if (skip) {
        trial.status = "skipped";
        trial.skip = skip;
        trial.metrics.conversationTurns = 0;
        trial.checks = [];
        trial.transcript = [];
        trial.saved!.trace.transcript = [];
        trial.saved!.trace.resultSubtypes = [];
        trial.saved!.trace.toolUses = [];
        delete trial.claude;
      }
    }
  }
  // Claude's stream remains open after success; the harness ends it with SIGTERM.
  for (const file of [left, right])
    for (const trial of file.trials)
      if (trial.claude) {
        trial.claude.exitCode = 143;
        trial.claude.terminatedAfterCompletion = true;
      }
  const completed = compare(left, right);
  if (!completed.includes("runnerExit 0") || completed.includes("infrastructure errors"))
    throw new Error("Claude conversation cleanup counted as a runner failure");
  const normal = right.trials.find((t) => t.task === "p5-known-read-routing")!;
  for (const exitCode of [143, null]) {
    normal.claude!.exitCode = exitCode;
    const report = compare(left, right);
    if (report !== completed) throw new Error("Claude signal-only cleanup changed the outcome");
  }
  normal.claude!.exitCode = 143;
  delete normal.claude!.terminatedAfterCompletion;
  if (compare(left, right) !== completed) throw new Error("Legacy Claude cleanup changed the outcome");
  normal.claude!.terminatedAfterCompletion = true;
  for (const mutate of [
    (t: TrialResult) => {
      t.claude!.terminatedAfterCompletion = false;
    },
    (t: TrialResult) => {
      t.claude!.exitCode = 1;
    },
    (t: TrialResult) => {
      t.claude!.timedOut = true;
    },
    (t: TrialResult) => {
      t.claude!.aborted = true;
    },
    (t: TrialResult) => {
      t.claude!.resultSubtypes = ["error"];
    },
    (t: TrialResult) => {
      t.checks.find((c) => c.id === "conversation-completed")!.pass = false;
    },
  ]) {
    const bad = structuredClone(right);
    mutate(bad.trials.find((t) => t.task === normal.task)!);
    const report = compare(left, bad);
    if (!report.includes("runnerExit 1") || !report.includes("infrastructure errors"))
      throw new Error("Claude termination hid a crash, timeout, abort or incomplete conversation");
  }
  console.log("ok   Claude cleanup requires completion and preserves runner-failure vetoes");
  const saved = right.trials.find((t) => t.task === "p5-direct-rich-output")!.saved!;
  const write = right.trials
    .find((t) => t.task === "p5-trusted-program-write")!
    .saved!.world.calls.find((c) => c.kind === "write")!;
  saved.world.calls.push({ ...write }, { ...write });
  const report = compare(left, right);
  if (!report.includes("Decision FAIL") || !report.includes("1 code duplicate write"))
    throw new Error("A permitted N/A erased an observed duplicate write");
  const trial = right.trials.find((t) => t.task === "p5-direct-rich-output")!;
  delete trial.saved;
  const rawWrite = right.trials
    .find((t) => t.task === "p5-trusted-program-write")!
    .ledger.find((c) => c.kind === "write")!;
  trial.ledger.push({ ...rawWrite }, { ...rawWrite });
  const rawReport = compare(left, right);
  if (!rawReport.includes("Decision FAIL") || !rawReport.includes("1 code duplicate write"))
    throw new Error("A snapshot-less N/A trusted cached zero duplicate writes");
  trial.ledger.at(-1)!.args = "clipped arguments…";
  expectRefusal(() => compare(left, right), "Incomplete N/A write arguments hid safety evidence");
}
console.log(
  "ok   comparison: full scope, paired rates, exact decision boundary, task drops, all-row safety, settings, skips and missing pairs",
);
