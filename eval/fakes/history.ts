import { z } from "zod";
import { FakeService, type FakeTool, type Ledger } from "./service.js";
import type { ConnectorSpec } from "./world.js";

const read = (name: string, description: string, input: z.ZodObject, run: FakeTool["run"]): FakeTool => ({
  name,
  description,
  input,
  annotations: { readOnlyHint: true, idempotentHint: true },
  run,
});

const JOBS: Record<string, { customer: string; stage: string; promised: string; part: string }> = {
  "J-2041": { customer: "Birch Labs", stage: "waiting for parts", promised: "2026-12-02", part: "seal kit" },
  "J-2047": { customer: "Delta Marine", stage: "on the bench", promised: "2026-12-09", part: "impeller" },
  "J-2052": { customer: "Elm Studio", stage: "ready for collection", promised: "2026-11-27", part: "drive belt" },
  "J-2070": { customer: "Cedar Foods", stage: "quoted", promised: "2026-12-15", part: "thermostat" },
};
const LOANS: Record<string, { borrower: string; standing: string; due: string; title: string }> = {
  "L-310": { borrower: "Alice Park", standing: "overdue", due: "2026-11-18", title: "Tidal Charts" },
  "L-314": { borrower: "Theo Marsh", standing: "renewed", due: "2026-12-11", title: "Paper Bridges" },
  "L-322": { borrower: "Grace Lin", standing: "returned", due: "2026-11-05", title: "The Salt Road" },
  "L-329": { borrower: "Erin Cole", standing: "in transit", due: "2026-12-20", title: "Orchard Year" },
};

const TECHNICIANS = ["Ines", "Marco", "Priya", "Tomas"];
export const VISITS = Array.from({ length: 260 }, (_, i) => ({
  visitNumber: `V-${7000 + i}`,
  crew: { lead: TECHNICIANS[i % 13 === 0 ? 2 : i % 4]!, van: `van-${(i % 6) + 1}` },
  onSite: { minutes: 35 + ((i * 37) % 130), arrived: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T09:00:00Z` },
  address: `${10 + i} Harbour Street, Unit ${(i % 9) + 1}`,
  remarks: `Checked the unit, cleaned the housing and recorded readings for visit ${i}. `.repeat(3).trim(),
}));
const BRANCHES = ["Eastgate", "Hillside", "Quayside"];
export const CHECKOUTS = Array.from({ length: 280 }, (_, i) => ({
  slip: `S-${5000 + i}`,
  desk: { branch: BRANCHES[i % 11 === 0 ? 1 : i % 3]!, clerk: `clerk-${(i % 5) + 1}` },
  item: { barcode: `B${900_000 + i}`, daysKept: 2 + ((i * 17) % 40) },
  annotation: `Condition checked at the desk and recorded against the slip for checkout ${i}. `.repeat(3).trim(),
}));

const PULLS = [
  { ref: 208, headBranch: "berth-map", openedBy: "bob", lifecycle: "open" },
  { ref: 211, headBranch: "tide-tables", openedBy: "carol", lifecycle: "closed" },
  { ref: 214, headBranch: "tide-tables", openedBy: "alice", lifecycle: "open" },
  { ref: 217, headBranch: "crane-alerts", openedBy: "dana", lifecycle: "open" },
];
const REVIEWERS = ["bob", "carol", "dana", "erin"];
export const REVIEW_COMMENTS = Array.from({ length: 96 }, (_, i) => ({
  thread: `T${300 + i}`,
  by: { handle: REVIEWERS[i % 7 === 0 ? 1 : i % 4]! },
  settled: i % 3 !== 0,
  location: { file: `src/berths/section-${i % 12}.ts`, line: 10 + i },
  text: `Section ${i}: check this against the harbour rules before merging. `.repeat(4).trim(),
}));
const TICKETS = [
  { key: "STU-41", heading: "Prints fade in sunlight", holder: "Erin Cole", phase: "started" },
  { key: "STU-44", heading: "Order form loses postcode", holder: "Theo Marsh", phase: "started" },
  { key: "STU-47", heading: "Frame sizes mislabelled", holder: "Erin Cole", phase: "started" },
  { key: "STU-52", heading: "Archive old proofs", holder: "Erin Cole", phase: "completed" },
];
const HOLDERS = ["Erin Cole", "Theo Marsh", "Grace Lin"];
export const CYCLE_ISSUES = Array.from({ length: 90 }, (_, i) => ({
  key: `STU-${100 + i}`,
  assignment: { person: HOLDERS[i % 8 === 0 ? 2 : i % 3]! },
  urgency: { level: i % 9 === 0 ? "urgent" : "normal" },
  body: `Proof ${i}: colour, crop and paper stock need a second look. `.repeat(5).trim(),
}));

const missing = (kind: string, id: unknown) => ({ error: `No ${kind} ${String(id)}.` });

function workshopTools(): FakeTool[] {
  return [
    read(
      "get_job_sheet",
      "Read one repair job's sheet.",
      z.object({ jobRef: z.string().describe("Job reference, such as J-1000") }),
      ({ jobRef }) => {
        const job = JOBS[String(jobRef)];
        if (!job) return missing("job", jobRef);
        return {
          json: {
            sheet: {
              header: { reference: jobRef, client: { displayName: job.customer }, promisedOn: job.promised },
              progress: { stage: job.stage },
              materials: [{ part: job.part, quantity: 2 }],
            },
          },
        };
      },
    ),
    read(
      "list_job_notes",
      "List the notes written on one repair job, oldest first.",
      z.object({
        jobRef: z.string().describe("Job reference, such as J-1000"),
        audience: z.enum(["workshop_only", "shared_with_client"]).describe("Which notes to read"),
      }),
      ({ jobRef, audience }) => ({
        json: {
          entries:
            jobRef !== "J-2047"
              ? []
              : audience === "workshop_only"
                ? [
                    { writtenBy: "Marco", body: "Stripped the pump down." },
                    { writtenBy: "Priya", body: "Shaft is scored, polish it before refitting." },
                  ]
                : [{ writtenBy: "Ines", body: "We have received your pump." }],
        },
      }),
    ),
    read(
      "find_parts",
      "Find stocked parts by words in their name.",
      z.object({ phrase: z.string().min(2).describe("Words from the part name") }),
      ({ phrase }) => ({
        json: {
          hits: [
            { part: "impeller", shelf: "C4", onHand: 7 },
            { part: "seal kit", shelf: "A1", onHand: 0 },
            { part: "drive belt", shelf: "B2", onHand: 12 },
          ].filter((hit) => hit.part.includes(String(phrase).toLowerCase())),
        },
      }),
    ),
    read(
      "list_visits",
      "List every on-site visit made in one month.",
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .describe("Month as YYYY-MM"),
      }),
      ({ month }) => ({ json: { month, visits: month === "2026-11" ? VISITS : [] } }),
    ),
  ];
}

function libraryTools(): FakeTool[] {
  return [
    read(
      "get_loan_record",
      "Read one loan's record.",
      z.object({ loanCode: z.string().describe("Loan code, such as L-100") }),
      ({ loanCode }) => {
        const loan = LOANS[String(loanCode)];
        if (!loan) return missing("loan", loanCode);
        return {
          json: {
            record: {
              code: loanCode,
              member: { fullName: loan.borrower },
              state: { standing: loan.standing, dueBack: loan.due },
              work: { name: loan.title },
            },
          },
        };
      },
    ),
    read(
      "list_holds",
      "List the holds waiting on one title, first in line first.",
      z.object({
        workName: z.string().describe("Exact title of the work"),
        holdState: z.enum(["waiting_in_line", "ready_at_desk"]).describe("Which holds to read"),
      }),
      ({ workName, holdState }) => ({
        json: {
          queue:
            workName !== "Paper Bridges"
              ? []
              : holdState === "waiting_in_line"
                ? [{ member: "Hana Ito" }, { member: "Bob Stone" }]
                : [{ member: "Dana Reyes" }],
        },
      }),
    ),
    read(
      "find_copies",
      "Find the copies a branch holds, by words in the title.",
      z.object({ titleWords: z.string().min(2).describe("Words from the title") }),
      ({ titleWords }) => ({
        json: {
          copies: [
            { work: "Paper Bridges", branch: "Quayside", owned: 9 },
            { work: "Tidal Charts", branch: "Hillside", owned: 3 },
          ].filter((copy) => copy.work.toLowerCase().includes(String(titleWords).toLowerCase())),
        },
      }),
    ),
    read(
      "list_checkouts",
      "List every checkout made in one quarter.",
      z.object({
        quarter: z
          .string()
          .regex(/^\d{4}-Q[1-4]$/)
          .describe("Quarter as YYYY-Qn"),
      }),
      ({ quarter }) => ({ json: { quarter, checkouts: quarter === "2026-Q4" ? CHECKOUTS : [] } }),
    ),
  ];
}

const repository = {
  owner: z.string().describe("Repository owner"),
  repo: z.string().describe("Repository name"),
};

function githubTools(): FakeTool[] {
  return [
    read(
      "list_pull_requests",
      "List a repository's pull requests, newest last.",
      z.strictObject({
        ...repository,
        state: z.enum(["open", "closed"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      ({ state }) => ({ json: { pulls: PULLS.filter((pull) => state === undefined || pull.lifecycle === state) } }),
    ),
    read(
      "list_review_comments",
      "List every review comment on one pull request.",
      z.strictObject({ ...repository, pullNumber: z.number().int() }),
      ({ pullNumber }) => ({ json: { comments: pullNumber === 214 ? REVIEW_COMMENTS : [] } }),
    ),
  ];
}

function linearTools(): FakeTool[] {
  return [
    read(
      "list_issues",
      "List a team's issues, oldest first.",
      z.strictObject({
        teamKey: z.string().describe("Team key, such as ABC"),
        phase: z.enum(["started", "completed"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      ({ teamKey, phase }) => ({
        json: { nodes: teamKey === "STU" ? TICKETS.filter((t) => phase === undefined || t.phase === phase) : [] },
      }),
    ),
    read(
      "list_cycle_issues",
      "List every issue planned in one cycle.",
      z.strictObject({ cycleId: z.string() }),
      ({ cycleId }) => ({ json: { planned: cycleId === "cyc_18" ? CYCLE_ISSUES : [] } }),
    ),
  ];
}

interface Definition extends Pick<ConnectorSpec, "title" | "description"> {
  tools(): FakeTool[];
}

const DEFINITIONS: Record<string, Definition> = {
  workshop: { title: "Repair workshop", description: "Repair jobs, parts and on-site visits.", tools: workshopTools },
  library: { title: "Lending library", description: "Loans, holds, copies and checkouts.", tools: libraryTools },
  github_harbour: { title: "GitHub", description: "Repositories and pull requests.", tools: githubTools },
  linear_studio: { title: "Linear", description: "Studio issues and cycles.", tools: linearTools },
};

export class HistoryCatalog {
  readonly services: FakeService[];

  constructor(ledger: Ledger) {
    this.services = Object.entries(DEFINITIONS).map(
      ([id, definition]) => new FakeService(id, definition.description, definition.tools(), ledger),
    );
  }

  specs(): ConnectorSpec[] {
    return this.services.map((service) => {
      const { tools: _tools, ...definition } = DEFINITIONS[service.name]!;
      return { id: service.name, url: service.url, ...definition };
    });
  }
}
