import { skill } from "./skill.generated.js";
import { bearer } from "../../http/oauth.js";
import { defineApiProvider } from "../../http/provider.js";
import {
  GOOGLE_GRANT_RENEWAL,
  googleActor,
  googleAuthScope,
  googleDelegatedGrant,
  googleOAuth,
  googleAccountContext,
  googleOAuthContext,
  tagWorkspace,
} from "../_shared/google/kit.js";
import { GOOGLE_WORKSPACE_OPTIONS, type GoogleWorkspaceOptions } from "../_shared/google/workspace.js";
import { CALENDAR, CalendarApi, connectionErrors, errors, probe, safety } from "./api.js";
import { CALENDAR_API_BASE_URL, CALENDAR_MAX_RESPONSE_BYTES } from "./lib/constants.js";
import { CALENDAR_HATCH, calendarBinding } from "./lib/hatch.js";
import { calendarTools } from "./tools.js";

export { CALENDAR_API_BASE_URL, CALENDAR_SCOPES } from "./lib/constants.js";
export type {
  GoogleServiceAccount,
  GoogleSubjectContext,
  GoogleWorkspaceOptions,
  GoogleWorkspaceSubject,
} from "../_shared/google/workspace.js";

/** Options for {@link calendar}: the shared Workspace delegation options. */
export type CalendarOptions = GoogleWorkspaceOptions;

const apiBaseUrl = (options: Readonly<CalendarOptions>) => options.baseUrl?.trim() || CALENDAR_API_BASE_URL;

/**
 * A maintained Google Calendar connection acting as each signed-in Workspace
 * user through a delegated service account.
 *
 * Setup, once per Workspace (shared with every Workspace provider):
 *
 * 1. In a Google Cloud project, enable the **Google Calendar API**.
 * 2. Create a service account. Grant it no IAM roles: delegation, not project
 *    permission, is what reaches users' calendars.
 * 3. Create a JSON key for it. If key creation is refused, the organization
 *    policy `iam.disableServiceAccountKeyCreation` is enforced; an org policy
 *    administrator can override it for this project alone.
 * 4. Copy the service account's numeric **client ID** (the key's `client_id`).
 * 5. As a Workspace super admin: Admin console → Security → Access and data
 *    control → API controls → Manage Domain Wide Delegation → Add new (or edit
 *    the client's existing entry, adding to its scopes). Paste the client ID
 *    and exactly this scope ({@link CALENDAR_SCOPES}):
 *    `https://www.googleapis.com/auth/calendar`.
 *    A new grant can take up to 24 hours to apply.
 * 6. Configure inbound auth: a `subject` function is never asked about an
 *    open deployment's anonymous requests, which fail `auth_required`.
 *    Then give the deployment the key as a secret and map callers to accounts:
 *
 * ```ts
 * calendar("calendar", {
 *   purpose: "Staff scheduling and meeting invitations",
 *   serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
 *   subject: (identity) => accounts[identity.principal?.id ?? ""],
 * });
 * ```
 *
 * `create_event` and `quick_add_event` are additive writes; every other
 * write is destructive. Each crosses host approval through
 * call_destructive_tool or a program on a writable endpoint.
 */
export const calendar = defineApiProvider<CalendarOptions>({
  name: "calendar",
  title: "Google Calendar",
  readme: "Google Calendar",
  bundle: {
    baselineGzip: 401780,
    note: "./providers/calendar measures 401,780 B gzip standalone in CI's bundle report for its initial provider (#1395), with neutral Worker conditions and gzip level 9. This entry includes the shared Effect provider kit, paid once per deployment; standalone provider sizes are not additive. Provider entries are reported, not capped (#899).",
  },

  skill,
  options: GOOGLE_WORKSPACE_OPTIONS,
  description: (options) =>
    `Google Calendar as ${googleActor("calendar", options)}: find free time, read, create and answer events — ${options.purpose}`,
  vendor: CalendarApi,
  baseUrl: apiBaseUrl,
  maxResponseBytes: CALENDAR_MAX_RESPONSE_BYTES,
  grant: (options) => googleDelegatedGrant(CALENDAR, "calendar", options),
  grantRenewal: GOOGLE_GRANT_RENEWAL,
  oauth: (options) => googleOAuth(CALENDAR, "calendar", options, [apiBaseUrl(options)]),
  oauthWrite401: "grant",
  authScope: googleAuthScope("calendar"),
  connectionErrors,
  authenticate: bearer,
  errors,
  safety: () => safety,
  probe,
  blocks: { keys: ["writes"], select: (options) => (options.readOnly ? [] : ["writes"]) },
  guide: (options) => ({
    context: [
      googleAccountContext(`Purpose: ${options.purpose}`, options),
      googleOAuthContext("calendar", options) ??
        "Workspace delegation is configured by the deployment. Each call acts as the mapped Workspace user; no argument chooses a subject, and primary is that user's own calendar.",
      ...(options.readOnly ? ["This connection is read-only."] : []),
    ],
    instructions: options.instructions,
    summary: "Load for calendar time zones, free/busy, recurring events, invitations and guest notifications.",
    required: true,
  }),
  idempotencyKey: false,
  pageSize: { default: 25, max: 250 },
  hatch: {
    ...CALENDAR_HATCH,
    binding: ({ connection }) => calendarBinding(connection),
    notes: () => ({
      read: "Paths are relative to /calendar/v3. Lists page with top-level cursor from page.nextCursor; never pass a raw pageToken. fields selects response data; query.fields is Google's wire mask.",
      write:
        "Push notification channels are refused. Event inserts, patches, moves and deletes take query.sendUpdates; a Meet link needs query.conferenceDataVersion 1. No idempotency key or automatic replay.",
    }),
  },
  tools: calendarTools,
  tagConnector: tagWorkspace("calendar"),
});
