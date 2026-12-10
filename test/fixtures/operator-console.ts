import type { OperatorMember, OperatorUiContractV2 } from "../../src/operator-ui/contract.js";
import type { AgentSlot } from "../../src/operator-ui/agents.js";
import { OPERATOR_V2_MAINTAINER, OPERATOR_V2_MEMBER } from "./operator-contract-v2.js";

const CLERK = "https://clerk.example.test";
const human = (id: string, label: string | null): OperatorMember => ({ kind: "human", namespace: CLERK, id, label });

const TEAM_EXTRA_MEMBERS: OperatorMember[] = [
  human("user_noor", "Noor Haddad"),
  human("user_kai", "Kai Brennan"),
  human("user_omar", null),
  human("user_priya", "Priya Shah"),
  human("user_sam", "Sam Okafor"),
];

export function crowdedMaintainer(): OperatorUiContractV2 {
  const contract = structuredClone(OPERATOR_V2_MAINTAINER) as OperatorUiContractV2;
  const team = contract.pools.find((pool) => pool.name === "team")!;
  team.members = [...team.members, ...structuredClone(TEAM_EXTRA_MEMBERS)];
  return contract;
}

export const OPERATOR_V2_SLOTS: { agents: AgentSlot[] } = {
  agents: [
    { name: "simon-ada", state: "issued", issuedAt: "2026-10-01T09:30:00.000Z", revision: "simonAdaIssuedRevision" },
    { name: "triage", state: "none", revision: "triageNoneRevision0000" },
  ],
};

export function memberWithNotes(actions: Array<"save" | "test" | "clear">): OperatorUiContractV2 {
  const contract = structuredClone(OPERATOR_V2_MEMBER) as OperatorUiContractV2;
  const notes = contract.connectors.find((connector) => connector.id === "notes")!;
  if (notes.manage.kind !== "credential") throw new Error("Notes is a credential connector");
  notes.manage.actions = actions;
  if (actions.includes("clear")) notes.connection = { state: "ok" };
  return contract;
}
