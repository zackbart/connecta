import { skill } from "./skill.generated.js";
import { bearer } from "../../http/oauth.js";
import { defineApiProvider } from "../../http/provider.js";
import {
  GOOGLE_GRANT_RENEWAL,
  googleActor,
  googleAuthScope,
  googleAccountContext,
  googleOAuthContext,
  tagWorkspace,
} from "../_shared/google/kit.js";
import { GOOGLE_WORKSPACE_OPTIONS, type GoogleWorkspaceOptions } from "../_shared/google/workspace.js";
import { connectionErrors, driveGrant, driveOAuth, DriveApi, errors, probe, result, safety } from "./api.js";
import { DRIVE_API_BASE_URL, DRIVE_MAX_RESPONSE_BYTES } from "./lib/constants.js";
import { DRIVE_HATCH, driveBinding } from "./lib/hatch.js";
import { driveTools } from "./tools.js";
export { DRIVE_API_BASE_URL, DRIVE_SCOPES } from "./lib/constants.js";
export type {
  GoogleServiceAccount,
  GoogleSubjectContext,
  GoogleWorkspaceOptions,
  GoogleWorkspaceSubject,
} from "../_shared/google/workspace.js";
/** Options for {@link drive}: the shared Workspace delegation options. */
export type DriveOptions = GoogleWorkspaceOptions;

/**
 * A maintained Google Drive connection acting as each signed-in Workspace
 * user through a delegated service account.
 *
 * Setup, once per Workspace (shared with every Workspace provider):
 *
 * 1. In a Google Cloud project, enable the **Google Drive API**.
 * 2. Create a service account. Grant it no IAM roles: delegation, not project
 *    permission, is what reaches users' files.
 * 3. Create a JSON key for it. If key creation is refused, the organization
 *    policy `iam.disableServiceAccountKeyCreation` is enforced; an org policy
 *    administrator can override it for this project alone.
 * 4. Copy the service account's numeric **client ID** (the key's `client_id`).
 * 5. As a Workspace super admin: Admin console → Security → Access and data
 *    control → API controls → Manage Domain Wide Delegation → Add new (or edit
 *    the client's existing entry, adding to its scopes). Paste the client ID
 *    and exactly this scope ({@link DRIVE_SCOPES}):
 *    `https://www.googleapis.com/auth/drive`.
 *    A new grant can take up to 24 hours to apply.
 * 6. Configure inbound auth: a `subject` function is never asked about an
 *    open deployment's anonymous requests, which fail `auth_required`.
 *    Then give the deployment the key as a secret and map callers to accounts:
 *
 * ```ts
 * drive("files", {
 *   purpose: "Staff documents and shared drives",
 *   serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
 *   subject: (identity) => accounts[identity.principal?.id ?? ""],
 * });
 * ```
 *
 * The `drive` scope reaches everything the user can; the tool surface is what
 * keeps this connection from deleting a file permanently or transferring
 * ownership. Every write crosses host approval through call_destructive_tool
 * or a program on a writable endpoint.
 */
export const drive = defineApiProvider<DriveOptions>({
  name: "drive",
  title: "Google Drive",
  readme: "Google Drive",
  bundle: {
    baselineGzip: 390707,
    note: "./providers/drive step-2 review snapshot measured standalone with Node 22.23.3, esbuild 0.28.1 and gzip level 9 before recording this baseline (#1020). This entry includes the shared Effect provider kit, paid once per deployment; standalone provider sizes are not additive. Provider entries are reported, not capped (#899). Combined Google merge snapshot over main db979604 measures 390,707 B gzip before recording these facts, Node 22.23.3, esbuild 0.28.1, neutral Worker conditions and gzip level 9; no cap changes (#703).",
  },
  skill,
  options: GOOGLE_WORKSPACE_OPTIONS,
  description: (options) =>
    `Google Drive as ${googleActor("drive", options)}: search, read, write, and share files, never delete them for good — ` +
    options.purpose,
  vendor: DriveApi,
  baseUrl: (options) => options.baseUrl?.trim() || DRIVE_API_BASE_URL,
  maxResponseBytes: DRIVE_MAX_RESPONSE_BYTES,
  grant: driveGrant,
  grantRenewal: GOOGLE_GRANT_RENEWAL,
  oauth: driveOAuth,
  oauthWrite401: "grant",
  authScope: googleAuthScope("drive"),
  connectionErrors,
  authenticate: bearer,
  errors,
  safety: () => safety,
  result,
  probe,
  pageSize: { default: 25, max: 100 },
  idempotencyKey: false,
  hatch: { ...DRIVE_HATCH, binding: ({ connection }) => driveBinding(connection) },
  guide: (options) => ({
    context: [
      googleAccountContext(`Connection purpose: ${options.purpose}`, options),
      googleOAuthContext("drive", options) ??
        "Acts as the Workspace user deployment config maps from the admitted caller or pool owner. No caller argument selects an account. An unmapped or ownerless caller has no access unless the deployment fixes a shared account.",
    ],
    summary: "Load for Drive file discovery, bounded content, recoverable trash and sharing.",
    required: true,
  }),
  tools: driveTools,
  tagConnector: tagWorkspace("drive"),
});
