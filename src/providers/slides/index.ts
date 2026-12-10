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
  googleConnectionErrors,
  googleDelegatedGrant,
  googleOAuth,
} from "../_shared/google/kit.js";
import { GOOGLE_WORKSPACE_OPTIONS, type GoogleWorkspaceOptions } from "../_shared/google/workspace.js";
import {
  errors,
  SLIDES,
  SlidesApi,
  probe,
  safety,
  result,
  SLIDES_INDEX,
  SLIDES_VERDICTS,
  SLIDES_NAMED,
  slidesBinding,
} from "./api.js";
import { SLIDES_API_BASE_URL, SLIDES_MAX_RESPONSE_BYTES } from "./lib/constants.js";
import { slidesTools } from "./tools.js";
export { SLIDES_API_BASE_URL, SLIDES_SCOPES } from "./lib/constants.js";
export type {
  GoogleServiceAccount,
  GoogleSubjectContext,
  GoogleWorkspaceOptions,
  GoogleWorkspaceSubject,
} from "../_shared/google/workspace.js";
/** Options for {@link slides}: the shared Workspace delegation options. */
export type SlidesOptions = GoogleWorkspaceOptions;
/**
 * A maintained Google Slides connection acting as each signed-in Workspace
 * user through a delegated service account.
 *
 * Setup, once per Workspace (shared with every Workspace provider):
 *
 * 1. In a Google Cloud project, enable the **Google Slides API**.
 * 2. Create a service account. Grant it no IAM roles: delegation, not project
 *    permission, is what reaches users' decks.
 * 3. Create a JSON key for it. If key creation is refused, the organization
 *    policy `iam.disableServiceAccountKeyCreation` is enforced; an org policy
 *    administrator can override it for this project alone.
 * 4. Copy the service account's numeric **client ID** (the key's `client_id`).
 * 5. As a Workspace super admin: Admin console → Security → Access and data
 *    control → API controls → Manage Domain Wide Delegation. Add the client
 *    ID, or edit its existing entry, so its scopes include exactly this one
 *    ({@link SLIDES_SCOPES}):
 *    `https://www.googleapis.com/auth/presentations`. One entry carries every
 *    Workspace provider's scopes, comma-separated. A new grant can take up to
 *    24 hours to apply.
 * 6. Configure inbound auth: a `subject` function is never asked about an
 *    open deployment's anonymous requests, which fail `auth_required`.
 *    Then give the deployment the key as a secret and map callers to accounts:
 *
 * ```ts
 * slides("decks", {
 *   purpose: "Team presentations",
 *   serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
 *   subject: (identity) => accounts[identity.principal?.id ?? ""],
 * });
 * ```
 *
 * Reads run in programs. `create_presentation`, `create_slide`,
 * `create_comment`, and `create_comment_reply` are additive writes the host
 * approves through call_destructive_tool or a program on a writable endpoint;
 * `replace_all_text`, `update_comment_thread`, `update_comment_post`,
 * `delete_comment`, `delete_comment_reply`, and `batch_update_presentation`
 * are destructive.
 */
export const slides = defineApiProvider<SlidesOptions>({
  name: "slides",
  title: "Google Slides",
  readme: "Google Slides",
  bundle: {
    baselineGzip: 386289,
    note: "./providers/slides round-1 measurement is 386,289 B gzip standalone (#703), Node 26.12.0 and zlib-ng 1.3.1. Same-toolchain merged main f9bf5afb measures 362,798 B: +23,491 B. The build report gives the current measurement. This includes the shared Effect provider kit, paid once per deployment; standalone provider sizes are not additive. Provider entries are reported, not capped (#899). Combined Google merge snapshot over main db979604 measures 386,289 B gzip before recording these facts, Node 22.23.3, esbuild 0.28.1, neutral Worker conditions and gzip level 9; no cap changes (#703).",
  },
  skill,
  options: GOOGLE_WORKSPACE_OPTIONS,
  description: (options) =>
    `Google Slides as ${googleActor("slides", options)}: read decks slide by slide, create them, edit their text, and comment — ${options.purpose}`,
  vendor: SlidesApi,
  baseUrl: (options) => options.baseUrl?.trim() || SLIDES_API_BASE_URL,
  maxResponseBytes: SLIDES_MAX_RESPONSE_BYTES,
  grant: (options) => googleDelegatedGrant(SLIDES, "slides", options),
  grantRenewal: GOOGLE_GRANT_RENEWAL,
  oauth: (options) => googleOAuth(SLIDES, "slides", options, [options.baseUrl?.trim() || SLIDES_API_BASE_URL]),
  oauthWrite401: "grant",
  authScope: googleAuthScope("slides"),
  connectionErrors: googleConnectionErrors(SLIDES, "slides", errors, { revisionConflicts: true }),
  authenticate: bearer,
  errors,
  safety: () => safety,
  result,
  idempotencyKey: false,
  hatch: {
    name: "slides",
    title: "Google Slides",
    index: SLIDES_INDEX,
    verdicts: SLIDES_VERDICTS,
    named: SLIDES_NAMED,
    pathExample: "/presentations/deck1",
    pageCursor: "argument",
    binding: ({ connection }) => slidesBinding(connection),
  },
  probe,
  blocks: { keys: ["writes"], select: (options) => (options.readOnly ? [] : ["writes"]) },
  guide: (options) => ({
    context: [
      googleAccountContext(`Purpose: ${options.purpose}`, options),
      googleOAuthContext("slides", options) ??
        "Workspace delegation is configured. Each call acts as the account deployment code maps the caller to; an agent uses its pool owner unless one shared account is configured. No argument selects a subject.",
      "The generic batch retains only the 49 shipped request kinds.",
      ...(options.readOnly ? ["This connection is read-only; writes are refused."] : []),
    ],
    summary: "Load for deck text, notes, layouts, comments and guarded Slides edits.",
    required: true,
  }),
  tools: slidesTools,
  tagConnector: tagWorkspace("slides"),
});
