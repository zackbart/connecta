import { skill } from "./skill.generated.js";
import { keys, optionsOf } from "../../config-schema.js";
import { PROVIDER_COMMON } from "../../connectors/option-shapes.js";
import { defineApiProvider } from "../../http/provider.js";
import type { ProviderOptions } from "../../provider.js";
import type { ConnectorCallAdmissionPolicy } from "../../types.js";
import {
  PlanningCenterApi,
  PLANNING_CENTER_APPS,
  PLANNING_CENTER_API_VERSIONS,
  PLANNING_CENTER_API_BASE_URL,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  PLANNING_CENTER_MAX_RESPONSE_BYTES,
  PLANNING_CENTER_ADMISSION,
  CREDENTIAL,
  authenticate,
  errors,
  safety,
  transport,
  probe,
  APP_TITLES,
  PCO_PREFIX,
  PCO_INDEX,
  PCO_VERDICTS,
  PCO_NAMED,
  PCO_PAGES,
  pcoBinding,
} from "./api.js";
import type { PlanningCenterExcludableApp } from "./lib/constants.js";
import { planningCenterTools } from "./tools.js";
import { series, DESCRIBED_APPS, excludedApps } from "./lib/guide.js";
export { PLANNING_CENTER_API_BASE_URL, PLANNING_CENTER_APPS, PLANNING_CENTER_API_VERSIONS } from "./lib/constants.js";
export type { PlanningCenterApp, PlanningCenterExcludableApp } from "./lib/constants.js";
export interface PlanningCenterOptions {
  /** Which organization this is and what it should be used for. Required. */
  purpose: string;
  /** Human-readable display name. Defaults to "Planning Center". */
  title?: string;
  /** Organization-specific conventions appended to the maintained guide. */
  instructions?: string;
  /** Downstream auth ownership. Defaults to one shared deployment grant. */
  authScope?: "shared" | "personal";
  /** Connector-specific inline result limit; omit to inherit the deployment. */
  maxResultBytes?: number;
  /** Serve only read-classified tools on every endpoint. Defaults to false. */
  readOnly?: boolean;
  /** The account of a product this connector reaches, for display; see `Connector.account`. */
  account?: NonNullable<ProviderOptions["account"]>;
  /** Who may see this connector; see `Connector.members`. Omit for everyone its endpoints admit. */
  members?: NonNullable<ProviderOptions["members"]>;
  /**
   * The `User-Agent` Planning Center sees. It asks integrations to identify
   * themselves and refuses a request without one; name your deployment and a
   * contact. Defaults to one naming connecta.
   */
  userAgent?: string;
  /** Default `per_page` for list tools. Defaults to 25; Planning Center's maximum is 100. */
  defaultPageSize?: number;
  /**
   * Products this connection never reaches, e.g. `["giving"]` for a
   * deployment that keeps agents away from donor and financial data. Their
   * named tools leave the catalog, the guide and description stop naming
   * them, and the hatches refuse their paths before any request is sent.
   * While any product is excluded, hatch paths must be literal, People lists
   * are unreachable, and existing webhook subscriptions and their payloads
   * are refused, because each could carry an excluded product's data.
   * Defaults to none.
   *
   * Exclusion guarantees agents reach no excluded-product endpoint, no live
   * cross-product query (People lists), and no webhook payload or
   * subscription toggle. It does not hide records the church's automations
   * or staff have copied into a reachable product: a Giving automation that
   * adds first-time donors to a People workflow leaves readable workflow
   * cards, as do notes, custom fields, and form answers. For a hard
   * boundary, use a personal access token from a user with No Access in
   * the excluded product; Planning Center sets permissions per product, per
   * user, and a token carries its user's. Exclusion is defense in depth.
   */
  excludeApps?: readonly PlanningCenterExcludableApp[];
  /**
   * Replaces the default per-runtime budget (100 calls per 20 seconds, five at
   * a time). Split it when two connections share one token's user, because
   * Planning Center meters that user once.
   */
  callAdmission?: ConnectorCallAdmissionPolicy;
  /** API origin override for a proxy or test double. */
  baseUrl?: string;
}
/** The closed options planningCenter() accepts; see `assertKnownOptions`. */
const PLANNING_CENTER_OPTIONS = optionsOf<PlanningCenterOptions>()({
  ...PROVIDER_COMMON,
  ...keys("userAgent", "defaultPageSize", "excludeApps", "baseUrl"),
});

/** Planning Center over the reviewed product pins and standard agent surface. */
export const planningCenter = defineApiProvider<PlanningCenterOptions>({
  name: "planning-center",
  title: "Planning Center",
  readme: "Planning Center",
  bundle: {
    baselineGzip: 635569,
    note: "./providers/planning-center initial step-2 baseline is 635,569 B gzip, versus 349,553 B on main 8e92eed9 (+286,016 B), Node 22.23.3 with system zlib. The ten products now index 1,752 operations after omitting one empty-path artifact. Review attributes about 263 KB gzip to the index, mostly repeated where[] rows; lossless shared compaction is deferred. Reviewed safety and standard discovery remain. The shared Effect kit is paid once per deployment; provider entries are reported, not capped, and sizes are not additive (#899).",
  },
  skill,
  options: PLANNING_CENTER_OPTIONS,
  description: (options) =>
    `Planning Center church management — ${series(DESCRIBED_APPS.filter((app) => !excludedApps(options.excludeApps).has(app)).map((app) => APP_TITLES[app]))}: ${options.purpose.trim()}`,
  vendor: PlanningCenterApi,
  baseUrl: (options) => options.baseUrl?.trim() || PLANNING_CENTER_API_BASE_URL,
  maxResponseBytes: PLANNING_CENTER_MAX_RESPONSE_BYTES,
  pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
  defaultCallAdmission: PLANNING_CENTER_ADMISSION,
  transport,
  idempotencyKey: false,
  credential: CREDENTIAL,
  authenticate,
  errors,
  safety: () => safety,
  probe,
  blocks: {
    keys: [...PLANNING_CENTER_APPS, "lists", "limited", "people-writes", "giving-writes", "api-writes"],
    select: (options) => {
      const apps = PLANNING_CENTER_APPS.filter((app) => !excludedApps(options.excludeApps).has(app));
      return [
        ...apps,
        excludedApps(options.excludeApps).size === 0 ? "lists" : "limited",
        ...(options.readOnly
          ? []
          : (["people", "giving", "api"] as const).filter((app) => apps.includes(app)).map((app) => `${app}-writes`)),
      ];
    },
  },
  guide: (options) => ({
    heading: "Planning Center usage",
    summary:
      "Load when joining Planning Center products by person id or interpreting dates, units, roles and statuses.",
    required: true,
    context: [
      { account: `Purpose: ${options.purpose.trim()}` },
      `Reachable products: ${PLANNING_CENTER_APPS.filter(
        (app) => app !== "api" && !excludedApps(options.excludeApps).has(app),
      )
        .map((app) => APP_TITLES[app])
        .join(", ")}.`,
      `API pins: ${PLANNING_CENTER_APPS.filter((app) => !excludedApps(options.excludeApps).has(app))
        .map((app) => `${app} ${PLANNING_CENTER_API_VERSIONS[app]}`)
        .join(", ")}.`,
      ...(options.readOnly === true ? ["This connection is read-only; writes are refused."] : []),
      ...(options.defaultPageSize === undefined
        ? []
        : [{ account: `This connection's default list limit is ${options.defaultPageSize}.` }]),
      "Stored credentials and private calendar access codes are permanently withheld.",
    ],
  }),
  hatch: {
    name: PCO_PREFIX,
    title: "Planning Center",
    index: PCO_INDEX,
    verdicts: PCO_VERDICTS,
    named: PCO_NAMED,
    pages: PCO_PAGES,
    binding: (kit) => {
      const available = new Set(
        planningCenterTools({ ...kit, pageSize: kit.options.defaultPageSize ?? DEFAULT_PAGE_SIZE }).map(
          (tool) => tool.name,
        ),
      );
      return pcoBinding({
        ...kit,
        named: Object.fromEntries(Object.entries(PCO_NAMED).filter(([, tool]) => available.has(tool))),
      });
    },
    pathExample: "/people/v2/people/123",
    notes: () => ({
      read: "JSON:API records retain data, included and meta; named reads resolve common joins.",
      write: "Bodies are JSON:API documents, not flat attributes.",
    }),
  },
  tools: planningCenterTools,
});
