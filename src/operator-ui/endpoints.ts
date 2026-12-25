import type {
  OperatorConnectorOverlay,
  OperatorConnectorPoolCell,
  OperatorGrant,
  OperatorMember,
  OperatorPoolV2,
  OperatorRunsAs,
  OperatorSharedSource,
  OperatorTool,
  OperatorUiContractV2,
} from "./contract.js";
import type { DescribedConnector } from "../describe-config.js";

/**
 * The maintainer's endpoint and matrix views, computed from operator
 * contract v2 alone. Every function here is pure, so the questions the pages
 * answer (how many tools an endpoint serves, what a matrix cell says, who a
 * connector runs as) are answered without a browser.
 */

export interface EndpointGroup {
  config: DescribedConnector;
  /** Null while the connector's details have not loaded. */
  live: OperatorConnectorOverlay | null;
  /** Live tools this endpoint serves, after grants, guards and read-only mode. */
  tools: OperatorTool[];
  /** The matching matrix cell's subject, or null when the matrix has no cell. */
  runsAs: OperatorRunsAs | null;
  /** The pool keeps this connector off its model's roster. */
  unlisted: boolean;
  /** The pool's `readOnly` lists this connector. */
  readOnly: boolean;
}

/** Who connects at an endpoint's URL: people at `/mcp`, agents at `/agent/<pool>`. */
export type EndpointAudience = "people" | "agents";

/**
 * Identifies one endpoint row or matrix column. People pools and the
 * maintainers' default all connect at `/mcp`, so the URL cannot: the pool can.
 */
export function endpointKey(pool: string | null): string {
  return pool === null ? "default" : `pool:${pool}`;
}

/** The URL a pool's members connect at, and who they are. */
export function poolEndpoint(pool: Pick<OperatorPoolV2, "humanPath" | "agentPath">): {
  path: string;
  audience: EndpointAudience;
} {
  return pool.agentPath
    ? { path: pool.agentPath, audience: "agents" }
    : { path: pool.humanPath ?? "/mcp", audience: "people" };
}

export interface EndpointRow {
  /** `null` is the maintainers' whole catalog at plain /mcp. */
  pool: string | null;
  /** {@link endpointKey}: unique where `path` is not. */
  key: string;
  /** The pool's name, or "Default" for the maintainers' endpoint. */
  label: string;
  /** Where its callers connect: `/mcp` for people, `/agent/<pool>` for agents. */
  path: string;
  audience: EndpointAudience;
  readOnly: boolean;
  surface: "meta" | "native";
  executeCode: boolean;
  /** Null while any connector's tools have not loaded. */
  toolCount: number | null;
  groups: EndpointGroup[];
  /** Who can use it: root.maintainers for /mcp, the pool's members otherwise. */
  access: AccessChip[];
}

/** One "who can use it" chip: a person by label or raw id, or an agent. */
export interface AccessChip {
  /** Unique within one endpoint. */
  key: string;
  kind: "human" | "agent";
  /** A person's label or raw id; an agent's bare name (its key is `agent:<name>`). */
  text: string;
  /** Up to two letters for a person's avatar; empty for an agent. */
  initials: string;
  /** A stable tint bucket, 0–5, so one person keeps one color everywhere. */
  hue: number;
}

const ACCESS_CHIP_LIMIT = 4;

/** Up to two letters for a person's avatar, from their label or raw id. */
export function initialsOf(text: string): string {
  const words = text
    .replace(/^user_/, "")
    .split(/[\s._@-]+/)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? text).slice(0, 2);
  return letters.toUpperCase();
}

/** A stable tint bucket for a member key, shared by chips and the Overview map. */
export function hueOf(key: string): number {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 6;
}

function accessChip(member: OperatorMember): AccessChip {
  if (member.kind === "agent") {
    const key = `agent:${member.name}`;
    return { key, kind: "agent", text: member.name, initials: "", hue: hueOf(key) };
  }
  const key = `${member.namespace}:${member.id}`;
  const text = member.label ?? member.id;
  return { key, kind: "human", text, initials: initialsOf(text), hue: hueOf(key) };
}

/** Chips for one endpoint in contract order, people first, without repeats. */
export function accessChips(members: OperatorMember[]): AccessChip[] {
  const unique = new Map<string, AccessChip>();
  for (const chip of members.map(accessChip)) if (!unique.has(chip.key)) unique.set(chip.key, chip);
  const chips = [...unique.values()];
  return [...chips.filter((chip) => chip.kind === "human"), ...chips.filter((chip) => chip.kind === "agent")];
}

/** The chips a collapsed row shows, and how many the "+N more" button holds back. */
export function visibleChips(chips: AccessChip[], expanded: boolean): { shown: AccessChip[]; hidden: number } {
  if (expanded || chips.length <= ACCESS_CHIP_LIMIT) return { shown: chips, hidden: 0 };
  return { shown: chips.slice(0, ACCESS_CHIP_LIMIT), hidden: chips.length - ACCESS_CHIP_LIMIT };
}

function cellsFor(contract: OperatorUiContractV2, pool: string | null): Map<string, OperatorConnectorPoolCell> {
  return new Map(contract.matrix.filter((cell) => cell.pool === pool).map((cell) => [cell.connectorId, cell]));
}

function rootGrants(contract: OperatorUiContractV2): OperatorGrant[] {
  return contract.matrix
    .filter((cell) => cell.pool === null)
    .map((cell) => ({
      connectorId: cell.connectorId,
      tools: cell.tools === "all" ? "all" : cell.tools.map((name) => ({ name, requireReadOnly: false })),
    }));
}

type EndpointPolicy = Pick<OperatorPoolV2, "readOnly" | "readOnlyConnectors" | "writes">;

const rootPolicy = (contract: OperatorUiContractV2): EndpointPolicy => ({
  readOnly: contract.root?.readOnly === true,
  readOnlyConnectors: [],
  writes: [],
});

const refusesWrite = (connectorReadOnly: boolean, endpoint: EndpointPolicy, connectorId: string, tool: string) =>
  connectorReadOnly ||
  ((endpoint.readOnly || endpoint.readOnlyConnectors.includes(connectorId)) &&
    !endpoint.writes.includes(`${connectorId}.${tool}`));

function endpointGroups(
  contract: OperatorUiContractV2,
  grants: OperatorGrant[],
  pool: OperatorPoolV2 | null,
): EndpointGroup[] {
  const cells = cellsFor(contract, pool?.name ?? null);
  const policy = pool ?? rootPolicy(contract);
  return (contract.config?.connectors ?? []).flatMap((config) => {
    const live = contract.live.connectors.find((c) => c.id === config.id) ?? null;
    const grant = grants.find((g) => g.connectorId === config.id);
    if (!grant) return [];
    const tools = (live?.tools ?? []).filter((tool) => {
      if (tool.classification !== "read" && refusesWrite(config.readOnly === true, policy, config.id, tool.name))
        return false;
      return (
        grant.tools === "all" ||
        grant.tools.some((g) => g.name === tool.name && (!g.requireReadOnly || tool.classification === "read"))
      );
    });
    return [
      {
        config,
        live,
        tools,
        runsAs: cells.get(config.id)?.runsAs ?? null,
        unlisted: pool?.unlisted.includes(config.id) === true,
        readOnly: pool?.readOnlyConnectors.includes(config.id) === true,
      },
    ];
  });
}

/** The connector's details or live tools have not loaded, so its tools are unknown. */
export const toolsPending = (group: EndpointGroup): boolean =>
  !group.live || (group.live.observedAt !== undefined && group.live.tools.length === 0);

const toolCount = (groups: EndpointGroup[]) =>
  groups.some(toolsPending) ? null : groups.reduce((n, group) => n + group.tools.length, 0);

/** How many of these tools read and how many write; an unclassified tool counts as neither. */
export function toolSplit(tools: ReadonlyArray<{ classification: "read" | "write" | null }>): {
  read: number;
  write: number;
} {
  let read = 0;
  let write = 0;
  for (const tool of tools) {
    if (tool.classification === "read") read++;
    else if (tool.classification === "write") write++;
  }
  return { read, write };
}

const DEFAULT_LABEL = "Default";

/** One row for plain /mcp, then one per pool, in contract order. Maintainer view only. */
export function endpointRows(contract: OperatorUiContractV2): EndpointRow[] {
  if (contract.role !== "maintainer") return [];
  const rows: EndpointRow[] = [];
  if (contract.root) {
    const groups = endpointGroups(contract, rootGrants(contract), null);
    rows.push({
      pool: null,
      key: endpointKey(null),
      label: DEFAULT_LABEL,
      path: contract.root.path,
      audience: "people",
      readOnly: contract.root.readOnly,
      surface: "meta",
      executeCode: true,
      toolCount: toolCount(groups),
      groups,
      access: accessChips(contract.root.maintainers),
    });
  }
  for (const pool of contract.pools) {
    const groups = endpointGroups(contract, pool.tools, pool);
    rows.push({
      pool: pool.name,
      key: endpointKey(pool.name),
      label: pool.name,
      ...poolEndpoint(pool),
      readOnly: pool.readOnly && pool.writes.length === 0,
      surface: pool.surface,
      executeCode: pool.executeCode,
      toolCount: toolCount(groups),
      groups,
      access: accessChips(pool.members),
    });
  }
  return rows;
}

function formatDay(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

function sharedSourceLabel(source: OperatorSharedSource, date: string): string {
  switch (source) {
    case "vault":
      return date ? `saved ${date}` : "saved";
    case "secret":
      return date ? `secret store, bound ${date}` : "secret store";
    case "oauth":
      return date ? `connected ${date}` : "connected";
    case "missing":
      return "not configured";
    case "config":
      return "set in deployment";
    case "unauthenticated":
      return "no credential needed";
  }
}

/** Whose account a connector acts with on one endpoint, in one line. */
export function runsAsLabel(runsAs: OperatorRunsAs, day: (value: string) => string = formatDay): string {
  switch (runsAs.kind) {
    case "shared":
      return `Shared · ${sharedSourceLabel(runsAs.source, runsAs.savedAt ? day(runsAs.savedAt) : "")}`;
    case "personal":
      return `Personal · ${runsAs.connectedMembers} of ${runsAs.members} connected`;
    case "workspace":
      return `Workspace · people: self · agents: ${runsAs.agents ?? "none"}`;
    case "workspaceFixed":
      return `Everyone acts as ${runsAs.subject}`;
  }
}

/** One matrix column: the maintainers' default first, then each pool. */
export interface MatrixColumn {
  pool: string | null;
  /** {@link endpointKey}. */
  key: string;
  /** The pool's name, or "Default". */
  label: string;
  readOnly: boolean;
}

export function matrixColumns(contract: OperatorUiContractV2): MatrixColumn[] {
  if (contract.role !== "maintainer") return [];
  return [
    ...(contract.root
      ? [{ pool: null, key: endpointKey(null), label: DEFAULT_LABEL, readOnly: contract.root.readOnly }]
      : []),
    ...contract.pools.map((pool) => ({
      pool: pool.name,
      key: endpointKey(pool.name),
      label: pool.name,
      readOnly: pool.readOnly && pool.writes.length === 0,
    })),
  ];
}

export type MatrixCell =
  | { kind: "none" }
  | {
      kind: "all" | "some";
      /** Exactly the cell's tool names; "all" expands to the live catalog. */
      tools: Array<{
        name: string;
        classification: "read" | "write" | null;
        /** Null while the catalog is unknown and the endpoint would refuse this tool if it writes. */
        refused: boolean | null;
      }>;
      /** The pool's `readOnly` lists this connector. */
      readOnly: boolean;
      runsAs: OperatorRunsAs;
      /** Live catalog intersection; null when no complete catalog is available. */
      coverage: { granted: number; total: number } | null;
    };

/** What one connector × endpoint cell holds, straight from the contract's matrix. */
export function matrixCell(
  contract: OperatorUiContractV2,
  connectorId: string,
  column: Pick<MatrixColumn, "pool">,
): MatrixCell {
  const cell = contract.matrix.find((c) => c.connectorId === connectorId && c.pool === column.pool);
  if (!cell) return { kind: "none" };
  const overlay = contract.live.connectors.find((c) => c.id === connectorId);
  const live = overlay?.tools ?? [];
  const pool = column.pool === null ? null : contract.pools.find((p) => p.name === column.pool);
  const connectorReadOnly = contract.config?.connectors.find((c) => c.id === connectorId)?.readOnly === true;
  const policy = pool ?? rootPolicy(contract);
  const known =
    overlay && (live.length > 0 || (overlay.status === "ok" && !overlay.problem && overlay.observedAt === undefined));
  const named = (name: string, classification: "read" | "write" | null) => {
    const refusedAsWrite = classification !== "read" && refusesWrite(connectorReadOnly, policy, connectorId, name);
    return { name, classification, refused: refusedAsWrite && !known ? null : refusedAsWrite };
  };
  const tools =
    cell.tools === "all"
      ? live.map(({ name, classification }) => named(name, classification))
      : cell.tools.map((name) => named(name, live.find((t) => t.name === name)?.classification ?? null));
  const granted = cell.tools === "all" ? live : live.filter((tool) => cell.tools.includes(tool.name));
  return {
    kind: cell.tools === "all" ? "all" : "some",
    tools,
    readOnly: pool?.readOnlyConnectors.includes(connectorId) === true,
    runsAs: cell.runsAs,
    coverage: known ? { granted: granted.length, total: live.length } : null,
  };
}

/** The live grant fraction, or null when no complete catalog is available. */
export function matrixCellShare(cell: MatrixCell): number | null {
  if (cell.kind === "none") return 0;
  if (!cell.coverage) return null;
  return cell.coverage.total ? cell.coverage.granted / cell.coverage.total : 0;
}

/** The cell's visible text: "all", a count, or a dash. */
export function matrixCellText(cell: MatrixCell): string {
  if (cell.kind === "none") return "—";
  if (!cell.coverage) return "?";
  return cell.kind === "all" ? "all" : String(cell.coverage.granted);
}

/** The cell's accessible name, e.g. "GitHub on support: 1 of 2 live tools". */
export function matrixCellLabel(connector: string, column: Pick<MatrixColumn, "label" | "readOnly">, cell: MatrixCell) {
  const where = `${connector} on ${column.label}`;
  if (cell.kind === "none") return `${where}: no tools`;
  const what = !cell.coverage
    ? "unknown live tool coverage"
    : cell.kind === "all"
      ? `all ${cell.coverage.total} tools`
      : `${cell.coverage.granted} of ${cell.coverage.total} live tools`;
  return `${where}: ${what}${column.readOnly || cell.readOnly ? ", read-only" : ""}`;
}
