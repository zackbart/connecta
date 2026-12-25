import { expect } from "vitest";
import type { DescribedConnector } from "../../src/describe-config.js";
import type {
  OperatorMember,
  OperatorMemberConnector,
  OperatorMemberManage,
  OperatorPoolV2,
  OperatorRole,
} from "../../src/operator-ui/contract.js";
import type { UiProblem } from "../../src/operator-ui/model.js";
import type { ConnectorStatus } from "../../src/types.js";

export interface MemberViewExpectation {
  pools: Array<
    Pick<
      OperatorPoolV2,
      | "name"
      | "humanPath"
      | "agentPath"
      | "readOnly"
      | "surface"
      | "executeCode"
      | "tools"
      | "writes"
      | "readOnlyConnectors"
    >
  >;
  connectors: OperatorMemberConnector[];
}

export interface MemberPartition {
  connection: { state: ConnectorStatus["state"]; problem?: UiProblem };
  manage: OperatorMemberManage;
}

export interface MemberViewSource {
  member: { namespace: string; id: string };
  pools: OperatorPoolV2[];
  connectors: DescribedConnector[];
  catalog: Array<{ address: string; classification: "read" | "write" }>;
  personal: Record<string, MemberPartition>;
}

export function memberViewExpectation(source: MemberViewSource): MemberViewExpectation {
  const isMember = (m: OperatorMember) =>
    m.kind === "human" && m.namespace === source.member.namespace && m.id === source.member.id;
  const pools = source.pools.filter((pool) => pool.members.some(isMember));
  const connectors = source.connectors.flatMap((connector): OperatorMemberConnector[] => {
    const grants = pools.flatMap((pool) =>
      pool.tools.filter((grant) => grant.connectorId === connector.id).map((grant) => ({ pool: pool.name, grant })),
    );
    if (grants.length === 0) return [];
    const tools = source.catalog
      .filter((tool) => tool.address.startsWith(`${connector.id}.`))
      .filter(({ address }) =>
        grants.some(
          ({ grant }) => grant.tools === "all" || grant.tools.some((t) => `${connector.id}.${t.name}` === address),
        ),
      )
      .map(({ address, classification }) => ({ address, classification }));
    const visible = {
      id: connector.id,
      title: connector.title ?? connector.id,
      pools: [...new Set(grants.map((g) => g.pool))],
      authScope: connector.authScope,
      tools,
    };
    if (connector.authScope === "shared") return [{ ...visible, connection: null, manage: { kind: "none" } }];
    const partition = source.personal[connector.id];
    if (!partition) throw new Error(`No partition facts for personal connector ${connector.id}`);
    return [
      { ...visible, connection: structuredClone(partition.connection), manage: structuredClone(partition.manage) },
    ];
  });
  return {
    pools: pools.map(({ name, readOnly, surface, executeCode, tools, writes, readOnlyConnectors }) => ({
      name,
      humanPath: "/mcp",
      agentPath: null,
      readOnly,
      surface,
      executeCode,
      tools,
      writes,
      readOnlyConnectors,
    })),
    connectors,
  };
}

type Json = Record<string, unknown>;

function exact(value: unknown, path: string, required: string[], optional: string[] = []): Json {
  expect(value !== null && typeof value === "object" && !Array.isArray(value), `${path} is an object`).toBe(true);
  const keys = Object.keys(value as Json);
  expect(
    keys.filter((key) => !required.includes(key) && !optional.includes(key)),
    `${path} carries unexpected keys`,
  ).toEqual([]);
  expect(
    required.filter((key) => !keys.includes(key)),
    `${path} lacks keys`,
  ).toEqual([]);
  return value as Json;
}

function list(value: unknown, path: string): unknown[] {
  expect(Array.isArray(value), `${path} is an array`).toBe(true);
  return value as unknown[];
}

function oneOf(value: unknown, allowed: readonly unknown[], path: string): void {
  expect(allowed, `${path} is ${JSON.stringify(value)}`).toContain(value);
}

function text(value: unknown, path: string): void {
  expect(typeof value, `${path} is a string`).toBe("string");
}

export function expectMemberViewWithholds(response: unknown, expected: MemberViewExpectation): void {
  const body = exact(JSON.parse(JSON.stringify(response)), "response", [
    "schemaVersion",
    "role",
    "config",
    "configSources",
    "live",
    "root",
    "pools",
    "agents",
    "matrix",
    "connectors",
    "you",
  ]);
  expect(body.schemaVersion, "schemaVersion").toBe(2);
  expect(body.role, "role").toBe("member" satisfies OperatorRole);
  expect(body.config, "config").toBeNull();
  expect(body.configSources, "configSources").toBeNull();
  expect(body.root, "root").toBeNull();
  const live = exact(body.live, "live", ["connectors", "activity"]);
  expect(live.connectors, "live.connectors").toEqual([]);
  expect(live.activity, "live.activity").toBe("forbidden");
  expect(body.agents, "agents").toEqual([]);
  expect(body.matrix, "matrix").toEqual([]);
  const you = exact(body.you, "you", ["interactive", "viewerKey"]);
  oneOf(you.interactive, [true, false], "you.interactive");
  text(you.viewerKey, "you.viewerKey");

  const pools = list(body.pools, "pools");
  expect(pools.length, "a person belongs to at most one pool").toBeLessThanOrEqual(1);
  pools.forEach((value, i) => {
    const pool = exact(value, `pools[${i}]`, [
      "name",
      "humanPath",
      "agentPath",
      "readOnly",
      "surface",
      "executeCode",
      "owner",
      "tools",
      "writes",
      "readOnlyConnectors",
      "unlisted",
      "members",
    ]);
    expect(pool.owner, `pools[${i}].owner`).toBeNull();
    expect(pool.unlisted, `pools[${i}].unlisted`).toEqual([]);
    expect(pool.members, `pools[${i}].members`).toEqual([]);
  });

  expect(canonicalPools(body.pools), "pools differ from the member's admitted pools").toEqual(
    canonicalPools(expected.pools),
  );
  expect(canonicalConnectors(body.connectors), "connectors differ from the member's projection").toEqual(
    canonicalConnectors(expected.connectors),
  );
}

const sortBy = <T>(values: readonly T[], key: (value: T) => string) =>
  [...values].sort((a, b) => key(a).localeCompare(key(b)));

function canonicalPools(value: unknown): unknown {
  return sortBy(value as MemberViewExpectation["pools"], (p) => p.name).map(
    ({ name, humanPath, agentPath, readOnly, surface, executeCode, tools, writes, readOnlyConnectors }) => ({
      name,
      humanPath,
      agentPath,
      readOnly,
      surface,
      executeCode,
      tools: sortBy(tools, (g) => g.connectorId).map((grant) => ({
        ...grant,
        tools: grant.tools === "all" ? "all" : sortBy(grant.tools, (t) => t.name),
      })),
      writes: [...writes].sort(),
      readOnlyConnectors: [...readOnlyConnectors].sort(),
    }),
  );
}

function canonicalConnectors(value: unknown): unknown {
  return sortBy(value as OperatorMemberConnector[], (c) => c.id).map((connector) => ({
    ...connector,
    pools: [...connector.pools].sort(),
    tools: sortBy(connector.tools, (t) => t.address),
    manage:
      connector.manage.kind === "none"
        ? connector.manage
        : {
            ...connector.manage,
            actions: [...connector.manage.actions].sort(),
            ...("fields" in connector.manage && connector.manage.fields
              ? { fields: sortBy(connector.manage.fields, (f) => f.name) }
              : {}),
          },
  }));
}
