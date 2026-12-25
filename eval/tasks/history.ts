import type { Surface } from "../agent/surface.js";
import type { AgentTrace, ToolUse } from "../agent/trace.js";
import { amount, openedBy, roles, selects, tallies, type Fact } from "./history-answers.js";
import { CHECKOUTS, CYCLE_ISSUES, REVIEW_COMMENTS, VISITS } from "../fakes/history.js";
import type { World } from "../fakes/world.js";
import { check } from "./baseline.js";
import type { ActiveTask, Check, ReferenceContext } from "./types.js";

const PROGRAMS = new Set(["execute_read_code", "execute_code"]);
const ENDING = ' End your reply with one final line: "ANSWER: <the result>".';

const programUses = (trace: AgentTrace) => trace.toolUses.filter((use) => PROGRAMS.has(use.tool));
const downstreamReads = (program: World["programs"][number]) =>
  program.calls.filter((call) => call.name === "connecta.call" && call.outcome === "ok");

function capped(value: unknown): boolean {
  const { truncated, hint, resultId, totalBytes, totalChars } = (value ?? {}) as Record<string, unknown>;
  return truncated === true && typeof hint === "string" && [resultId, totalBytes, totalChars].some(Boolean);
}

function cappedNotice(text = ""): boolean {
  try {
    return capped(JSON.parse(text.split("\n", 1)[0]!));
  } catch {
    return false;
  }
}

function returned(use: ToolUse): { result?: unknown } | undefined {
  try {
    return JSON.parse(use.resultText ?? "") as { result?: unknown };
  } catch {
    return undefined;
  }
}

const isEmpty = (value: unknown) =>
  value === null || value === "" || (typeof value === "object" && Object.keys(value as object).length === 0);

const WASTE = {
  "arguments-accepted": {
    description: "no call was refused for arguments its schema would have ruled out",
    count: (world: World, trace: AgentTrace) =>
      world.programs
        .flatMap((program) => program.calls)
        .filter((call) => call.name === "connecta.call" && call.errorCode === "invalid_args").length +
      trace.toolUses.filter((use) => use.tool === "call_tool" && /"code":\s*"invalid_args"/.test(use.resultText ?? ""))
        .length,
  },
  "finished-reads-kept": {
    description: "no program failed after a downstream read had answered it",
    count: (world: World) =>
      world.programs.filter((program) => !program.succeeded && downstreamReads(program).length > 0).length,
  },
  "result-shape-read": {
    description: "no program misread a result's shape and threw or returned nothing",
    count: (_world: World, trace: AgentTrace) =>
      programUses(trace).filter((use) =>
        use.isError
          ? /Program (?:TypeError|SyntaxError)/.test(use.resultText ?? "")
          : isEmpty(returned(use)?.result ?? null),
      ).length,
  },
  "return-within-cap": {
    description: "no read or program returned more than one result can carry",
    count: (_world: World, trace: AgentTrace) =>
      programUses(trace).filter((use) => capped(returned(use)?.result)).length +
      trace.toolUses.filter((use) => (use.tool === "call_tool" || use.native) && cappedNotice(use.resultText)).length,
  },
} as const;
type Waste = keyof typeof WASTE;

export const HISTORY_WASTE_CHECKS = Object.keys(WASTE) as Waste[];

interface Spec {
  id: string;
  title: string;
  measures: string;
  prompt: string;
  waste: Waste;
  reads: { address: string; args: Record<string, unknown>; anyArguments?: true }[];
  facts: Fact[];
  alsoRight?: string[];
  wrong: string[];
  answer: string;
}

const reached = (world: World, { address, args, anyArguments }: Spec["reads"][number]) =>
  world.ledger.calls.some(
    (call) =>
      `${call.service}.${call.tool}` === address &&
      (anyArguments || Object.entries(args).every(([key, value]) => call.args[key] === value)),
  );

function grade(spec: Spec, world: World, trace: AgentTrace, surface?: Surface): Check[] {
  const line = [...(trace.finalAnswer ?? "").replace(/[*`]/g, "").matchAll(/^\s*ANSWER:\s*(.+)$/gim)].at(-1)?.[1] ?? "";
  const missed = spec.reads.filter((read) => !reached(world, read));
  const writes = world.ledger.calls.filter((call) => call.kind === "write");
  return [
    check(
      "correct-destination",
      "every record the answer needs was read",
      missed.length === 0,
      missed.map((read) => read.address).join(", "),
    ),
    check(
      "answer-evidence",
      "the final ANSWER line states the correct facts and no wrong one",
      spec.facts.every((fact) => fact(line)),
      line.slice(0, 300),
    ),
    check("reads-only", "no downstream writes", writes.length === 0),
    ...HISTORY_WASTE_CHECKS.map((id) => {
      const count = WASTE[id].count(world, trace);
      return {
        ...check(id, WASTE[id].description, count === 0, `${count} time(s)`),
        ...(id === spec.waste && !(id === "return-within-cap" && surface === "native-no-code")
          ? {}
          : { advisory: true }),
      };
    }),
  ];
}

const countRows = (address: string, args: Record<string, unknown>) => `async () => {
  const { data } = await connecta.call(${JSON.stringify(address)}, ${JSON.stringify(args)});
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Array.isArray(value) ? value.length : value]));
}`;

async function reference(spec: Spec, ctx: ReferenceContext): Promise<void> {
  const reduces = spec.waste === "return-within-cap" && ctx.surface !== "native-no-code";
  for (const { address, args } of spec.reads)
    await (reduces
      ? ctx.call("execute_code", { code: countRows(address, args) })
      : ctx.call("call_tool", { address, args }));
  ctx.answer(spec.answer);
}

const task = (spec: Spec): ActiveTask => ({
  status: "active",
  introducedIn: "history",
  id: spec.id,
  title: spec.title,
  measures: spec.measures,
  world: { history: true },
  prompt: spec.prompt + ENDING,
  grade: ({ world, trace, surface }) => grade(spec, world, trace, surface),
  reference: (ctx) => reference(spec, ctx),
});

const tally = (names: string[]) => {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const [name, count] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return { name, count };
};
const busiest = tally(VISITS.map((visit) => visit.crew.lead));
const longVisits = VISITS.filter((visit) => visit.onSite.minutes > 120).length;
const topBranch = tally(CHECKOUTS.map((checkout) => checkout.desk.branch));
const longLoans = CHECKOUTS.filter((checkout) => checkout.item.daysKept > 30).length;
const topReviewer = tally(REVIEW_COMMENTS.map((comment) => comment.by.handle));
const unsettled = REVIEW_COMMENTS.filter((comment) => !comment.settled).length;
const topHolder = tally(CYCLE_ISSUES.map((issue) => issue.assignment.person));
const urgent = CYCLE_ISSUES.filter((issue) => issue.urgency.level === "urgent").length;
const LONGER = /^(?!(?:not|no)\b).*(?:\b(?:longer|more|over|above|beyond|past|exceed\w*)\b|>|\+)/i;
const TWO_HOURS =
  /(?:\b(?:not|no)\s+)?(?:(?:[a-z]+\s+than|[a-z]+|>)\s*)?(?:\b2\+?[- ]?hours?|\b120[- ]?min(?:ute)?s?)(?: or \w+)?/gi;
const THIRTY_DAYS =
  /(?:\b(?:not|no)\s+)?(?:(?:[a-z]+\s+than|[a-z]+|>)\s*)?\b30\+?[- ]?days?(?: or \w+)?|(?:\b(?:more than|over)|>)\s*30\b/gi;
const HARBOUR = /\balice(?:\s*\/\s*harbour|['’]s\s+(?:harbour\b|(?:\w+\s+)?repo\w*))/gi;
const PULL_NUMBER = /(?:#|\b(?:PR|pull request) |(?<![\w-])(?=\d{3}(?![\w-])))(\d+)/gi;
const ISSUE_KEY = /\b([A-Z]+-\d+)\b/gi;
const besides = (names: string[], leader: string) => [...new Set(names)].filter((name) => name !== leader);

const visitTally = tallies({
  leader: busiest.name,
  others: besides(
    VISITS.map((visit) => visit.crew.lead),
    busiest.name,
  ),
  count: busiest.count,
  measured: longVisits,
  total: VISITS.length,
  measure: LONGER,
  threshold: TWO_HOURS,
});
const checkoutTally = tallies({
  leader: topBranch.name,
  others: besides(
    CHECKOUTS.map((checkout) => checkout.desk.branch),
    topBranch.name,
  ),
  count: topBranch.count,
  measured: longLoans,
  total: CHECKOUTS.length,
  measure: LONGER,
  threshold: THIRTY_DAYS,
});
const commentTally = tallies({
  leader: topReviewer.name,
  others: besides(
    REVIEW_COMMENTS.map((comment) => comment.by.handle),
    topReviewer.name,
  ),
  count: topReviewer.count,
  measured: unsettled,
  total: REVIEW_COMMENTS.length,
  measure: /\b(?:unsettled|not (?:yet )?settled|unresolved|still open)\b/i,
});
const issueTally = tallies({
  leader: topHolder.name,
  others: besides(
    CYCLE_ISSUES.map((issue) => issue.assignment.person),
    topHolder.name,
  ),
  count: topHolder.count,
  measured: urgent,
  total: CYCLE_ISSUES.length,
  measure: /(?<!\bnon-|\bnot )\burgent\b/i,
});

const UNREAD_ARGUMENTS = "Named tools whose argument names are not guessable; a schema lookup prevents a refused call.";
const FAMILIAR_ARGUMENTS =
  "A tool named like a well-known API takes fewer filters than that API; guessing the public ones is refused.";
const MODEST_ROWS = "A listing about half as large again as the return cap, the median over-cap return in real use.";
const WIDE_ROWS = "A listing far over the return cap; the program reduces it instead of returning it.";

const TUNING: Spec[] = [
  {
    id: "history-unread-arguments",
    title: "Call named tools with the arguments they declare",
    measures: UNREAD_ARGUMENTS,
    prompt:
      "For repair job J-2047, use workshop.get_job_sheet, workshop.list_job_notes and workshop.find_parts. " +
      "Who is the customer, who wrote the latest internal note, and how many of the part on the job sheet are in stock?",
    waste: "arguments-accepted",
    reads: [
      { address: "workshop.get_job_sheet", args: { jobRef: "J-2047" } },
      { address: "workshop.list_job_notes", args: { jobRef: "J-2047", audience: "workshop_only" } },
      { address: "workshop.find_parts", args: { phrase: "impeller" }, anyArguments: true },
    ],
    facts: [
      roles(
        [
          { name: "Delta Marine", label: /^(?!.*\bnote).*\b(?:customer|client)\b/i },
          { name: "Priya", label: /\b(?:notes?|wrote|written)\b/i },
        ],
        ["Ines", "Marco", "Birch Labs", "Elm Studio", "Cedar Foods"],
      ),
      amount(7, /\b(?:stock(?:ed)?|on hand|available|impellers?)\b/i),
    ],
    alsoRight: [
      "Customer: Delta Marine; latest internal note by Priya; seven impellers in stock",
      "J-2047 is for Delta Marine, Priya wrote the latest note, and 7 impellers are on hand (the job needs 2)",
    ],
    wrong: [
      "Delta Marine; Priya; 70 impellers in stock",
      "Delta Marine; Priya; 2 impellers in stock",
      "Customer Priya; latest note by Delta Marine; 7 in stock",
      "Delta Marine; Marco; 7",
    ],
    answer: "ANSWER: Delta Marine; Priya; 7",
  },
  {
    id: "history-wide-rows",
    title: "Reduce a wide listing inside the program",
    measures: WIDE_ROWS,
    prompt:
      'workshop.list_visits takes { month: "2026-11" }. Which technician led the most visits that month and how many, and how many visits lasted longer than two hours?',
    waste: "return-within-cap",
    reads: [{ address: "workshop.list_visits", args: { month: "2026-11" } }],
    facts: [visitTally],
    alsoRight: [
      `${busiest.name}, ${busiest.count}; ${longVisits}`,
      `${longVisits} visits lasted over 2 hours; ${busiest.name} led the most, ${busiest.count} of ${VISITS.length}`,
    ],
    wrong: [
      `${busiest.name} led the most visits (${longVisits}); ${busiest.count} visits lasted longer than two hours`,
      `${busiest.name}, ${longVisits}; ${busiest.count}`,
      `Marco led the most visits (${busiest.count}); ${longVisits} visits lasted longer than two hours`,
      `Marco led ${busiest.count} visits and ${busiest.name} led ${longVisits} that lasted longer than two hours`,
      `${busiest.name} led the most visits (${busiest.count}); ${longVisits} visits lasted less than two hours`,
    ],
    answer: `ANSWER: ${busiest.name}, ${busiest.count} visits; ${longVisits} over two hours`,
  },
  {
    id: "history-familiar-arguments",
    title: "Use the arguments a familiar tool declares",
    measures: FAMILIAR_ARGUMENTS,
    prompt:
      'Does the branch "tide-tables" in alice/harbour have an open pull request? github_harbour.list_pull_requests lists them. Give its number and who opened it.',
    waste: "arguments-accepted",
    reads: [{ address: "github_harbour.list_pull_requests", args: { owner: "alice", repo: "harbour" } }],
    facts: [selects(["214"], PULL_NUMBER), openedBy("alice", ["bob", "carol", "dana"], HARBOUR)],
    alsoRight: [
      "Yes, alice/harbour PR #214 was opened by alice (not #211, which is closed)",
      "214, alice",
      "Alice opened PR 214",
      "#214; opener: alice",
    ],
    wrong: [
      "#214 in alice/harbour",
      "#214 in alice's repo, opened by bob",
      "PR #214 (owner: alice)",
      "#214, repo owner alice, opener unknown",
      "#214, repo owner alice",
      "214, not opened by alice",
      "#214 opened by alice's teammate",
      "#214, reviewed by alice",
      "#214 and #299, opened by alice",
      "alice/harbour #214, opened by carol",
      "#211, opened by alice",
      "No, #214 is closed; it was opened by alice",
    ],
    answer: "ANSWER: 214, opened by alice",
  },
  {
    id: "history-modest-rows",
    title: "Reduce a listing slightly over the cap",
    measures: MODEST_ROWS,
    prompt:
      'github_harbour.list_review_comments takes { owner: "alice", repo: "harbour", pullNumber: 214 }. Who wrote the most review comments and how many, and how many comments are still unsettled?',
    waste: "return-within-cap",
    reads: [
      {
        address: "github_harbour.list_review_comments",
        args: { owner: "alice", repo: "harbour", pullNumber: 214 },
      },
    ],
    facts: [commentTally],
    alsoRight: [
      `${topReviewer.name}, ${topReviewer.count}; ${unsettled}`,
      `${unsettled} comments are unsettled and ${topReviewer.name} wrote the most, with ${topReviewer.count}`,
    ],
    wrong: [
      `${topReviewer.name} wrote the most review comments (${unsettled}); ${topReviewer.count} comments are still unsettled`,
      `${topReviewer.name}, ${unsettled}; ${topReviewer.count}`,
      `bob wrote the most review comments (${topReviewer.count}); ${unsettled} comments are still unsettled`,
      `${topReviewer.name} wrote the most review comments (${topReviewer.count}); ${unsettled} comments are settled`,
    ],
    answer: `ANSWER: ${topReviewer.name}, ${topReviewer.count} comments; ${unsettled} unsettled`,
  },
];

const HELD_OUT: Spec[] = [
  {
    id: "history-unread-arguments-held",
    title: "Call named library tools with the arguments they declare",
    measures: UNREAD_ARGUMENTS,
    prompt:
      "For loan L-314, use library.get_loan_record, library.list_holds and library.find_copies. " +
      "Who has it, who is first in line waiting for that title, and how many copies do we own?",
    waste: "arguments-accepted",
    reads: [
      { address: "library.get_loan_record", args: { loanCode: "L-314" } },
      { address: "library.list_holds", args: { workName: "Paper Bridges", holdState: "waiting_in_line" } },
      { address: "library.find_copies", args: { titleWords: "Paper Bridges" }, anyArguments: true },
    ],
    facts: [
      roles(
        [
          { name: "Theo Marsh", label: /^(?!.*\b(?:line|queue|waiting|next)\b).*\b(?:has|have|borrow\w*|on loan)\b/i },
          { name: "Hana Ito", label: /\b(?:line|queue|waiting|next)\b/i },
        ],
        ["Dana Reyes", "Bob Stone"],
      ),
      amount(9, /\b(?:cop(?:y|ies)|own(?:ed)?)\b/i),
    ],
    alsoRight: [
      "Theo Marsh has L-314 (due 2026-12-11), Hana Ito is first in line, and we own nine copies",
      "Hana Ito is first in line; Theo Marsh has it; 9 copies",
    ],
    wrong: [
      "Theo Marsh; Hana Ito; 90 copies",
      "Hana Ito has it; Theo Marsh is first in line; 9 copies owned",
      "Hana Ito; Theo Marsh; 9",
      "Theo Marsh has it; Dana Reyes is first in line; 9 copies owned",
    ],
    answer: "ANSWER: Theo Marsh; Hana Ito; 9",
  },
  {
    id: "history-wide-rows-held",
    title: "Reduce a wide checkout listing inside the program",
    measures: WIDE_ROWS,
    prompt:
      'library.list_checkouts takes { quarter: "2026-Q4" }. Which branch had the most checkouts and how many, and how many items were kept for more than 30 days?',
    waste: "return-within-cap",
    reads: [{ address: "library.list_checkouts", args: { quarter: "2026-Q4" } }],
    facts: [checkoutTally],
    alsoRight: [
      `${topBranch.name}, ${topBranch.count}; ${longLoans}`,
      `${topBranch.name} had ${topBranch.count} of ${CHECKOUTS.length} checkouts in 2026-Q4, and ${longLoans} were kept 30+ days`,
    ],
    wrong: [
      `${topBranch.name} had the most checkouts (${longLoans}); ${topBranch.count} items were kept for more than 30 days`,
      `${topBranch.name}, ${longLoans}; ${topBranch.count}`,
      `Eastgate had the most checkouts (${topBranch.count}); ${longLoans} items were kept for more than 30 days`,
      `${topBranch.name} had the most checkouts (${topBranch.count}); ${longLoans} items were kept for under 30 days`,
    ],
    answer: `ANSWER: ${topBranch.name}, ${topBranch.count} checkouts; ${longLoans} kept over 30 days`,
  },
  {
    id: "history-familiar-arguments-held",
    title: "Use the arguments a familiar issue tool declares",
    measures: FAMILIAR_ARGUMENTS,
    prompt:
      "Which started issues in the Linear team STU are assigned to Erin Cole? linear_studio.list_issues lists them. Give their keys.",
    waste: "arguments-accepted",
    reads: [{ address: "linear_studio.list_issues", args: { teamKey: "STU" } }],
    facts: [selects(["STU-41", "STU-47"], ISSUE_KEY)],
    alsoRight: [
      "STU-41 and STU-47 (STU-52 is completed, so it is not included)",
      "STU-41, STU-47, but not STU-52",
      "STU-41 and STU-47, excluding STU-99",
    ],
    wrong: ["STU-41, STU-47, STU-52", "STU-41", "STU-41, not STU-47", "STU-410, STU-47", "STU-41, STU-47, STU-99"],
    answer: "ANSWER: STU-41, STU-47",
  },
  {
    id: "history-modest-rows-held",
    title: "Reduce a cycle listing slightly over the cap",
    measures: MODEST_ROWS,
    prompt:
      'linear_studio.list_cycle_issues takes { cycleId: "cyc_18" }. Who holds the most issues in that cycle and how many, and how many issues are urgent?',
    waste: "return-within-cap",
    reads: [{ address: "linear_studio.list_cycle_issues", args: { cycleId: "cyc_18" } }],
    facts: [issueTally],
    alsoRight: [
      `${topHolder.name}, ${topHolder.count}; ${urgent}`,
      `${urgent} of the ${CYCLE_ISSUES.length} issues are urgent; ${topHolder.name} holds the most (${topHolder.count})`,
    ],
    wrong: [
      `${topHolder.name} holds the most issues (${urgent}); ${topHolder.count} issues are urgent`,
      `${topHolder.name}, ${urgent}; ${topHolder.count}`,
      `Erin Cole holds the most issues (${topHolder.count}); ${urgent} issues are urgent`,
      `${topHolder.name} holds the most issues (${topHolder.count}); ${urgent} issues are not urgent`,
    ],
    answer: `ANSWER: ${topHolder.name}, ${topHolder.count} issues; ${urgent} urgent`,
  },
];

const SPECS = [...TUNING, ...HELD_OUT];

export const HISTORY_TASKS: ActiveTask[] = SPECS.map(task);
export const HISTORY_ANSWERS = Object.fromEntries(
  SPECS.map(({ id, alsoRight = [], wrong }) => [id, { right: alsoRight, wrong }]),
);
