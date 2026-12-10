import { eveVersion, type EveConnection } from "./agent/eve.js";
import { guidanceArm } from "./deploy/guidance.js";
import { parseSurface } from "./agent/surface.js";
import { parseTarget, workerRefusal } from "./deploy/targets.js";
import { describeInjection, parseInjection } from "./fakes/injection.js";
import { killAllProcesses } from "./support/workerd.js";
import { spawnSync } from "node:child_process";
import { parseGrading } from "./tasks/grading.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { claudeVersion, CLAUDE_MODELS } from "./agent/claude.js";
import { codexVersion } from "./agent/codex.js";
import { runBatch } from "./agent/run.js";
import { batchFailures } from "./agent/verdict.js";
import { renderReport } from "./report/html.js";
import { summarize, type AgentResultFile, type ResultFile } from "./report/summary.js";
import { batchEfficiency, efficiencyLines, modelTurnsLabel } from "./report/efficiency.js";
import { cli, INJECTION_OPTIONS } from "./support/cli.js";
import { ROOT, runMeta, runProtocol, stamp } from "./support/meta.js";
import { claimPairGraph, freezeWorkerGraph, refuseMislabelledGraph } from "./support/worker-graph.js";
import { ACTIVE_TASKS, PLANNED } from "./tasks/index.js";

const args = cli(process.argv.slice(2), {
  command: "eval:agent",
  summary: [
    "Runs active tasks through a signed-in Codex, Claude Code or Eve against fake vendors, then grades them.",
    "Spends model allowance: get the orchestrator's authorization first. Exits nonzero unless every",
    "declared task x model x repeat trial ran once, completed normally and passed.",
  ].join("\n"),
  options: {
    "runner <name>": "codex (default), claude or eve; each uses its existing CLI sign-in",
    "models <ids>": "comma-separated model ids (default claude-sonnet-5-5 for claude, else gpt-6-luna)",
    "tasks <ids>": "comma-separated task ids (default: every eligible active task)",
    "include-skipped <flags>": "comma-separated skip flags whose skipped tasks should run",
    "target <name>": "node (default) or worker (workerd under wrangler dev; Linux with Landlock ABI 4+)",
    "surface <arm>": "six (default), five, read, code (node only), native or native-no-code",
    "grading <mode>": "route (default) or outcome; A/B pairs use outcome",
    "pair-id <id>": "shared id for the arms of one A/B pair; refuses an arm served from a different graph",
    "repeats <n>": "trials per task x model (default 1)",
    "concurrency <n>": "parallel trials (default 1)",
    "timeout-min <n>": "per-trial deadline in minutes (default 8)",
    "effort <level>": "Codex reasoning effort",
    "max-budget-usd <n>": "Claude per-trial API-equivalent cap",
    "eve-connection <name>": "Eve connection name and tool prefix (default connecta)",
    "eve-description <text>": "Eve connection description",
    "eve-default-description": "omit the Eve description so the helper's default applies",
    ...INJECTION_OPTIONS,
    "catalog-tools <n>": "add n deterministic distractor tools across neutral connectors",
    "out <path>": "result JSON (default eval/results/agent-<time>.json)",
    "report <path>": "also write an HTML report",
    "baseline <path>": "earlier result file to compare in that report",
    "no-build": "skip the build a worker batch or Eve runner otherwise runs first",
  },
});
const surface = parseSurface(args.get("surface"));
const grading = parseGrading(args.get("grading"));
const target = parseTarget(args.get("target"));
const guidance = guidanceArm();
if (guidance && (target !== "node" || surface !== "six" || grading !== "outcome"))
  throw new Error("Guidance comparison requires node, six, outcome grading");
const injection = parseInjection(args);
if (injection.d1LatencyMs && target !== "worker") throw new Error("--d1-latency-ms needs --target worker");
const runner = args.get("runner") ?? "codex";
if (runner !== "codex" && runner !== "claude" && runner !== "eve")
  throw new Error("--runner must be codex, claude or eve");
if (runner !== "claude" && args.has("max-budget-usd")) throw new Error("--max-budget-usd is Claude-only");
const eveFlags = ["eve-connection", "eve-description", "eve-default-description"].filter((flag) => args.has(flag));
if (runner !== "eve" && eveFlags.length) throw new Error(`--${eveFlags[0]} is Eve-only`);
if (args.has("eve-description") && args.has("eve-default-description"))
  throw new Error("--eve-description and --eve-default-description conflict");
const eve: EveConnection = {
  ...(args.has("eve-connection") ? { connection: args.get("eve-connection")! } : {}),
  ...(args.has("eve-description") ? { description: args.get("eve-description")! } : {}),
  ...(args.has("eve-default-description") ? { description: null } : {}),
};
const models = (args.get("models") ?? (runner === "claude" ? CLAUDE_MODELS.join(",") : "gpt-6-luna"))
  .split(",")
  .map((model) => model.trim())
  .filter(Boolean);
const repeats = Number(args.get("repeats") ?? 1);
const concurrency = Number(args.get("concurrency") ?? 1);
const timeoutMs = Number(args.get("timeout-min") ?? 8) * 60_000;
const effort = args.get("effort");
if (runner !== "codex" && effort) throw new Error("--effort is Codex-only");
const maxBudgetUsd = args.has("max-budget-usd") ? Number(args.get("max-budget-usd")) : undefined;
if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0))
  throw new Error("--max-budget-usd must be positive");
const skipFlags = new Set((args.get("include-skipped") ?? "").split(",").filter(Boolean));
const eligible = ACTIVE_TASKS.filter((task) => !task.skip || skipFlags.has(task.skip.flag));
const skipped = ACTIVE_TASKS.filter((task) => task.skip && !skipFlags.has(task.skip.flag)).map((task) => ({
  id: task.id,
  ...task.skip!,
}));
const wanted = args
  .get("tasks")
  ?.split(",")
  .map((id) => id.trim());
const selected = wanted ? eligible.filter((task) => wanted.includes(task.id)) : eligible;
if (wanted && selected.length !== wanted.length) {
  throw new Error(
    `Unknown task in --tasks. Eligible tasks: ${eligible.map((task) => task.id).join(", ")}. Skipped tasks need --include-skipped <flag>`,
  );
}
// The worker target refuses what it cannot serve: named tasks fail the run,
// and a default batch records the refused tasks rather than running them.
const refused =
  target === "worker"
    ? selected.flatMap((task) => {
        const reason = workerRefusal(task, surface);
        return reason ? [{ id: task.id, reason }] : [];
      })
    : [];
if (wanted && refused.length)
  throw new Error(
    `The worker target refuses ${refused.length} task(s):\n${refused.map((r) => `- ${r.id}: ${r.reason}`).join("\n")}`,
  );
const tasks = selected.filter((task) => !refused.some((r) => r.id === task.id));
if (!tasks.length) throw new Error("No task to run");
if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats must be a positive integer");
if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout-min must be a finite positive number");
if (!models.length) throw new Error("--models must name at least one model");

const out = resolve(args.get("out") ?? join(ROOT, "eval", "results", `agent-${stamp()}.json`));
const version = await (runner === "eve" ? eveVersion() : runner === "claude" ? claudeVersion() : codexVersion());
if (version === "unavailable") throw new Error(`${runner} CLI is unavailable`);
const file: AgentResultFile = {
  kind: "connecta-eval/agent",
  version: 1,
  meta: runMeta(),
  protocol: runProtocol(args.get("pair-id")),
  [`${runner}Version`]: version,
  config: {
    runner,
    ...(eveFlags.length ? { eve } : {}),
    target,
    // Always recorded, zeros included, so a comparison can prove it matched.
    injection,
    surface,
    ...(guidance ? { guidanceArm: guidance } : {}),
    grading,
    models,
    repeats,
    tasks: tasks.map((task) => task.id),
    concurrency,
    timeoutMs,
    ...(effort ? { effort } : {}),
    ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
  },
  tasks: tasks.map(({ id, title, measures, introducedIn }) => ({ id, title, measures, introducedIn })),
  planned: PLANNED,
  skipped,
  ...(refused.length ? { refused } : {}),
  trials: [],
};
if (target === "worker" && !args.has("no-build")) {
  // The Worker imports the package by name, which resolves to dist/.
  console.error("[eval] pnpm run build");
  const built = spawnSync("pnpm", ["run", "build"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) throw new Error("pnpm run build failed");
}
// Freeze after the build, then label the batch from what it will actually serve.
const graph = target === "worker" ? await freezeWorkerGraph() : undefined;
if (graph) {
  file.meta = runMeta();
  file.protocol = runProtocol(args.get("pair-id"));
  refuseMislabelledGraph(graph, file.meta.git);
  file.config.servedGraph = { hash: graph.hash, inputs: graph.inputs, matchesHead: graph.matchesHead };
  if (args.has("pair-id")) await claimPairGraph(args.get("pair-id")!, graph.hash);
  console.error(`[eval] Worker graph ${graph.hash}: ${graph.inputs} inputs, frozen for every trial`);
}
for (const r of refused) console.error(`[eval] REFUSED on worker: ${r.id}: ${r.reason}`);
await mkdir(dirname(out), { recursive: true });
const save = async () => {
  const temporary = `${out}.tmp`;
  await writeFile(temporary, `${JSON.stringify(file, null, 1)}\n`);
  await rename(temporary, out);
};
await save();
console.error(
  `[eval] ${tasks.length} task(s) × ${models.length} model(s) × ${repeats} repeat(s) on ${target}, ${describeInjection(injection)}, concurrency ${concurrency}, ${version}`,
);
const interrupted = new AbortController();
// The first signal stops the batch in order; a second kills workerd and exits.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    if (!interrupted.signal.aborted) return interrupted.abort();
    killAllProcesses();
    process.exit(130);
  });
let saving = Promise.resolve();
const { trials, stopped } = await runBatch(tasks, models, repeats, {
  runner,
  ...(graph ? { graph } : {}),
  ...(eveFlags.length ? { eve } : {}),
  target,
  injection,
  surface,
  grading,
  concurrency,
  timeoutMs,
  signal: interrupted.signal,
  ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }),
  ...(effort ? { effort } : {}),
  onTrial: async (trial, done, total) => {
    file.trials.push(trial);
    saving = saving.then(save);
    await saving;
    const failed = trial.checks
      .filter((item) => !item.pass && !item.advisory && !(grading === "outcome" && item.kind === "route"))
      .map((item) => item.id);
    console.error(
      `[eval] ${done}/${total} ${trial.status.toUpperCase()} ${trial.task} ${trial.model} #${trial.repeat} ` +
        `${(trial.metrics.wallMs / 1000).toFixed(0)}s${failed.length ? ` failed: ${failed.join(",")}` : ""}` +
        `${trial.error ? ` error: ${trial.error}` : ""}`,
    );
  },
});
if (stopped) file.stopped = stopped;
await saving;
await save();
console.error(`[eval] results: ${out}`);
if (stopped) console.error(`[eval] stopped early: ${stopped}`);
for (const cell of summarize(trials)) {
  console.error(
    `[eval] ${cell.task.padEnd(28)} ${cell.model.padEnd(28)} ${cell.passed}/${cell.trials - cell.errored - cell.skipped} pass` +
      `${cell.errored ? ` (${cell.errored} error)` : ""}${cell.skipped ? ` (${cell.skipped} N/A)` : ""}`,
  );
}
{
  const efficiency = batchEfficiency(trials, repeats);
  for (const line of efficiencyLines(efficiency.models, efficiency.reliability, modelTurnsLabel(runner)))
    console.error(`[eval] ${line}`);
}
const problems = batchFailures(file);
for (const problem of problems) console.error(`[eval] FAIL ${problem}`);
console.error(
  problems.length
    ? `[eval] batch FAILED: ${problems.length} problem(s); diagnostics in ${out}`
    : `[eval] batch passed: ${file.trials.length} trial(s)`,
);
if (problems.length) process.exitCode = 1;
const reportPath = args.get("report");
if (reportPath) {
  const baselinePath = args.get("baseline");
  const baseline = baselinePath ? [JSON.parse(await readFile(resolve(baselinePath), "utf8")) as ResultFile] : [];
  await mkdir(dirname(resolve(reportPath)), { recursive: true });
  await writeFile(resolve(reportPath), renderReport({ current: [file], baseline }));
  console.error(`[eval] report: ${resolve(reportPath)}`);
}
