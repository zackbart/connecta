# Maintained provider setup

Each section sets up one maintained provider: construction, credential,
options that change behavior or data boundaries, vendor prerequisites and
limits. [Change the connector roster](./integrating.md#add-or-remove-a-connector)
covers the general procedure and providers not listed here. Agent guidance
ships with each connection's usage guide.

Options common to maintained providers: `purpose`, optional `title`,
`instructions` (appended deployment guidance), `maxResultBytes` (inline result
budget), `callAdmission` (per-runtime call budget), `members`,
[`account`](./integrating.md#name-accounts-of-one-product), `authScope`
where a section offers it (`"shared"` by default, or `"personal"` to partition
credentials by admitted owner) and `readOnly: true`, which lists writes as not callable and
[refuses them on every endpoint](./auth.md#writable-and-read-only-endpoints).
Where a provider takes `baseUrl`, it is an operator-trusted HTTPS proxy or test
origin (HTTP only on loopback). Stored credentials never reach agents, and no
tool argument widens a provider's withholding.

A per-runtime admission budget is an approximation: other runtimes, isolates
and integrations share the vendor's allowance without sharing the local
counter. Set `callAdmission` to the deployment's real share.

## Granola

```ts
import { granola } from "@zackbart/connecta/providers/granola";

const notes = granola("granola", { purpose: "Shared workspace meeting notes" });
```

Use a **workspace API key**, created by a Business or Enterprise workspace
admin in Granola desktop Settings → Connectors → Workspace API keys → Create
new key. Save it in this connection's credential slot through the operator UI
([shared credentials](./auth.md#connect-a-shared-credential)); the field is
`value`. Do not substitute a personal API key or MCP OAuth token: Connecta
cannot tell the key type from the secret, and a successful credential test
confirms accessible spaces, not ownership type or access to every meeting.

The origin is fixed to `https://public-api.granola.ai`. Even `readOnly: false`
exposes only the five reviewed reads (`/v1/notes`, note detail, transcript,
`/v1/folders`, `/v1/spaces`); there is no inline secret, origin override,
personal scope or write option. Audit, legal holds, webhook management and
writes are refused. Photo download URLs grant unauthenticated access and are
always withheld.

Workspace keys belong to the workspace, survive their creator leaving and do
not expire; an admin can revoke them. They reach public notes and spaces with
Granola API access enabled: for an existing space an admin uses Integrations →
Granola API → Allow access with a workspace API key, and folders inherit the
space setting. They never reach unrelated private notes or the owner's private
handwritten notes. Only notes with a generated summary and transcript are
returned, so a 404 does not prove absence.

**Limits.** Granola documents 25 requests per 5-second burst and 5/second
sustained per workspace key. Default admission is 25 calls per rolling 5
seconds, concurrency 2. A 429 returns `rate_limited` with Retry-After (or a
5-second hint) and is not retried. Requests have a 30-second deadline and a
4 MiB response ceiling; an oversized response fails rather than returning a
partial success. An HTTP 413 on `include: "transcript"` needs a note read
without include plus paged transcript reads; no fallback request is sent.

Hosted Granola MCP is a separate generic `remoteMcp()` connection to
`https://mcp.granola.ai/mcp` with user OAuth or enterprise-managed
authorization; it accepts no workspace key. See
[Granola's workspace-key guide](https://docs.granola.ai/help-center/sharing/integrations/granola-api#workspace-api-keys).

### Migrate a deployment-local Granola API adapter

Replace the local `api("granola", …)` construction with `granola("granola", …)`,
keeping the same encrypted vault, encryption key, connector ID, shared owner
and `value` field; the credential is reused without copying, and pool
references and the addresses `granola.granola_api_search`, `_details` and
`_read` stay. A differently named or personal credential field needs the
operator to save a workspace key in the shared slot; never read out stored
secrets through an agent. Compare the local argument contracts first: search
is operation discovery, not meeting search, details takes an indexed
operation, and read takes a relative path and query. Update callers explicitly
where the adapter used other tool names, replace raw `query.cursor`
continuations with the top-level `cursor`, and start new pagination after the
upgrade. Remove local write tools and keep no
duplicate factory with the same connector ID. No data migration is required.

## API sources and tool inventory

Maintained providers pair reviewed API contracts (upstream OpenAPI, Google
Discovery conversions, reviewed HTML conversions or hand-authored endpoint
contracts) with named tools and `*_api_search`, `*_api_details`, `*_api_read`
and `*_api_write` hatches. Search and details inspect every indexed operation,
refused ones included; read and write accept only reviewed operations within
the configured scope. Addresses use your connector ID: Stripe configured as
`billing` exposes `billing.stripe_api_read`. Configuration, credentials and
read-only policy change availability, so use live discovery for a deployment's
catalog.

<!-- provider-inventory:start -->

<details>
<summary>Breeze ChMS (15 tools)</summary>

[Setup](#breeze-chms). **API source:** [Reviewed HTML/documentation conversion](https://app.breezechms.com/api).

- **Named reads:** `get_account_summary`, `get_person`, `list_attendance`, `list_contributions`, `list_events`, `list_funds`, `list_people`, `list_profile_fields`, `list_tags`.
- **Named writes:** `add_person`, `update_person`.
- **API reads:** `breeze_api_details`, `breeze_api_read`, `breeze_api_search`.
- **API writes:** `breeze_api_write`.

</details>

<details>
<summary>Google Calendar (14 tools)</summary>

[Setup](#google-calendar). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/calendar/api/v3/reference).

- **Named reads:** `get_event`, `list_calendars`, `list_events`, `query_free_busy`.
- **Named writes:** `create_event`, `delete_event`, `move_event`, `quick_add_event`, `respond_to_event`, `update_event`.
- **API reads:** `calendar_api_details`, `calendar_api_read`, `calendar_api_search`.
- **API writes:** `calendar_api_write`.

</details>

<details>
<summary>Church Community Builder (20 tools)</summary>

[Setup](#church-community-builder). **API source:** [Upstream OpenAPI](https://docs.pushpay.io/chms-v2/openapi/chms-api-specs.json?download=1).

- **Named reads:** `get_event_attendance`, `get_event`, `get_family`, `get_giving_metrics`, `get_group`, `get_individual`, `get_me`, `list_event_attendees`, `list_events`, `list_families`, `list_group_members`, `list_groups`, `list_individual_groups`, `list_individual_notes`, `list_individuals`, `search_records`.
- **API reads:** `ccb_api_details`, `ccb_api_read`, `ccb_api_search`.
- **API writes:** `ccb_api_write`.

</details>

<details>
<summary>Cloudflare (9 tools)</summary>

[Setup](#cloudflare). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json). [Supplemental reviewed contract](https://developers.cloudflare.com/analytics/graphql-api/).

- **Named reads:** `graphql_query`, `list_accounts`, `list_zones`, `verify_credential`.
- **API reads:** `cloudflare_api_details`, `cloudflare_api_read`, `cloudflare_api_search`.
- **API writes:** `cloudflare_api_upload`, `cloudflare_api_write`.

</details>

<details>
<summary>Google Docs (10 tools)</summary>

[Setup](#google-docs). **API source:** [Google Discovery conversion](https://docs.googleapis.com/$discovery/rest?version=v1).

- **Named reads:** `get_document`.
- **Named writes:** `append_text`, `batch_update_document`, `create_document`, `insert_text`, `replace_all_text`.
- **API reads:** `docs_api_details`, `docs_api_read`, `docs_api_search`.
- **API writes:** `docs_api_write`.

</details>

<details>
<summary>Google Drive (21 tools)</summary>

[Setup](#google-drive). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/drive/api/reference/rest/v3).

- **Named reads:** `get_file_content`, `get_file`, `list_folder_items`, `list_permissions`, `list_shared_drives`, `search_files`.
- **Named writes:** `copy_file`, `create_file`, `create_folder`, `delete_permission`, `move_file`, `restore_file`, `share_file`, `trash_file`, `update_file_content`, `update_file`, `update_permission`.
- **API reads:** `drive_api_details`, `drive_api_read`, `drive_api_search`.
- **API writes:** `drive_api_write`.

</details>

<details>
<summary>Google Forms (10 tools)</summary>

[Setup](#google-forms). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/forms/api/reference/rest).

- **Named reads:** `get_form`, `get_response`, `list_responses`.
- **Named writes:** `batch_update_form`, `create_form`, `update_form_info`.
- **API reads:** `forms_api_details`, `forms_api_read`, `forms_api_search`.
- **API writes:** `forms_api_write`.

</details>

<details>
<summary>GitHub (8 tools)</summary>

[Setup](#github). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json).

- **Named reads:** `list_pull_requests`, `list_scopes`, `search_scoped`.
- **Named writes:** `merge_pull_request`.
- **API reads:** `github_api_details`, `github_api_read`, `github_api_search`.
- **API writes:** `github_api_write`.

</details>

<details>
<summary>Gmail (35 tools)</summary>

[Setup](#gmail). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/gmail/api/reference/rest).

- **Named reads:** `get_attachment`, `get_draft`, `get_message`, `get_thread`, `get_vacation`, `list_drafts`, `list_filters`, `list_labels`, `search_threads`.
- **Named writes:** `batch_delete_messages`, `batch_update_message_labels`, `create_draft`, `create_filter`, `create_label`, `delete_draft`, `delete_filter`, `delete_label`, `delete_message`, `delete_thread`, `forward_message`, `restore_message`, `restore_thread`, `send_draft`, `send_message`, `trash_message`, `trash_thread`, `update_draft`, `update_label`, `update_message_labels`, `update_thread_labels`, `update_vacation`.
- **API reads:** `gmail_api_details`, `gmail_api_read`, `gmail_api_search`.
- **API writes:** `gmail_api_write`.

</details>

<details>
<summary>Granola (3 tools)</summary>

[Setup](#granola). **API source:** [Upstream OpenAPI](https://docs.granola.ai/api-reference/openapi.json).

- **API reads:** `granola_api_details`, `granola_api_read`, `granola_api_search`.

</details>

<details>
<summary>Intercom (12 tools)</summary>

[Setup](#intercom). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/intercom/Intercom-OpenAPI/main/descriptions/2.18/api.intercom.io.yaml).

- **Named writes:** `add_conversation_note`, `assign_conversation`, `close_conversation`, `open_conversation`, `reply_to_conversation`, `snooze_conversation`, `tag_conversation`, `unassign_conversation`, `untag_conversation`.
- **API reads:** `intercom_api_details`, `intercom_api_read`, `intercom_api_search`.

</details>

<details>
<summary>Google Meet (22 tools)</summary>

[Setup](#google-meet). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/meet/api/reference/rest).

- **Named reads:** `get_conference_record`, `get_participant_session`, `get_participant`, `get_recording`, `get_smart_note`, `get_space`, `get_transcript_entry`, `get_transcript`, `list_conference_records`, `list_participant_sessions`, `list_participants`, `list_recordings`, `list_smart_notes`, `list_transcript_entries`, `list_transcripts`.
- **Named writes:** `create_space`, `end_active_conference`, `update_space`.
- **API reads:** `meet_api_details`, `meet_api_read`, `meet_api_search`.
- **API writes:** `meet_api_write`.

</details>

<details>
<summary>Overflow (17 tools)</summary>

[Setup](#overflow). **API source:** Hand-authored endpoint contracts; [upstream endpoint checks](https://server.stage.overflow.co/api/docs/openapi.json). No vendored OpenAPI document.

- **Named reads:** `get_contribution`, `get_deposit_summary`, `get_deposit`, `get_donor`, `list_campaigns`, `list_chargebacks`, `list_contributions`, `list_deposits`, `list_donors`, `list_locations`, `list_payment_methods`, `list_refunds`, `list_subscriptions`.
- **API reads:** `overflow_api_details`, `overflow_api_read`, `overflow_api_search`.
- **API writes:** `overflow_api_write`.

</details>

<details>
<summary>Google People (Contacts and directory) (22 tools)</summary>

[Setup](#google-people-contacts-and-directory). **API source:** [Google Discovery conversion](https://developers.google.com/people/api/rest).

- **Named reads:** `get_contact_group`, `get_people`, `get_person`, `list_contact_groups`, `list_contacts`, `list_directory`, `list_other_contacts`, `search_contacts`, `search_directory`, `search_other_contacts`.
- **Named writes:** `copy_other_contact`, `create_contact_group`, `create_contact`, `delete_contact_group`, `delete_contact`, `update_contact_group_members`, `update_contact_group`, `update_contact`.
- **API reads:** `people_api_details`, `people_api_read`, `people_api_search`.
- **API writes:** `people_api_write`.

</details>

<details>
<summary>Planning Center (27 tools)</summary>

[Setup](#planning-center). **API source:** Composed upstream OpenAPI contracts: [/people/v2](https://developer.planning.center/docs/#/people/2026-06-04), [/services/v2](https://developer.planning.center/docs/#/services/2018-11-01), [/groups/v2](https://developer.planning.center/docs/#/groups/2023-07-10), [/check-ins/v2](https://developer.planning.center/docs/#/check-ins/2025-05-28), [/calendar/v2](https://developer.planning.center/docs/#/calendar/2026-06-22), [/registrations/v2](https://developer.planning.center/docs/#/registrations/2025-05-01), [/giving/v2](https://developer.planning.center/docs/#/giving/2019-10-18), [/publishing/v2](https://developer.planning.center/docs/#/publishing/2024-03-25), [/webhooks/v2](https://developer.planning.center/docs/#/webhooks/2022-10-20), [/api/v2](https://developer.planning.center/docs/#/api/2026-09-24).

- **Named reads:** `get_me`, `get_person`, `get_plan` (services enabled), `list_donations` (giving enabled), `list_funds` (giving enabled), `list_group_memberships` (groups enabled), `list_groups` (groups enabled), `list_person_field_data`, `list_person_notes`, `list_person_schedules` (services enabled), `list_plans` (services enabled), `list_service_types` (services enabled), `list_teams` (services enabled), `list_workflow_cards`, `list_workflows`, `search_people`.
- **Named writes:** `add_group_member` (groups enabled), `add_person_note`, `add_workflow_card`, `apply_workflow_card_action`, `create_person`, `schedule_plan_person` (services enabled), `update_person`.
- **API reads:** `pco_api_details`, `pco_api_read`, `pco_api_search`.
- **API writes:** `pco_api_write`.

</details>

<details>
<summary>QuickBooks Online (11 tools)</summary>

[Setup](#quickbooks-online). **API source:** Hand-authored endpoint contracts. No vendored OpenAPI document.

- **Named reads:** `get_company_info`, `get_record`, `get_report`, `search_records`.
- **Named writes:** `create_customer`, `create_invoice`, `update_customer`, `update_unsent_invoice`.
- **API reads:** `quickbooks_api_details`, `quickbooks_api_read`, `quickbooks_api_search`.

</details>

<details>
<summary>Google Sheets (13 tools)</summary>

[Setup](#google-sheets). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/sheets/api/reference/rest).

- **Named reads:** `get_spreadsheet`, `get_values`.
- **Named writes:** `add_sheet`, `append_values`, `batch_update_spreadsheet`, `batch_update_values`, `clear_values`, `create_spreadsheet`, `update_values`.
- **API reads:** `sheets_api_details`, `sheets_api_read`, `sheets_api_search`.
- **API writes:** `sheets_api_write`.

</details>

<details>
<summary>Google Slides (19 tools)</summary>

[Setup](#google-slides). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/slides/api/reference/rest).

- **Named reads:** `get_page`, `get_presentation`, `get_slide_thumbnail`, `list_comments`, `list_layouts`.
- **Named writes:** `batch_update_presentation`, `create_comment_reply`, `create_comment`, `create_presentation`, `create_slide`, `delete_comment_reply`, `delete_comment`, `replace_all_text`, `update_comment_post`, `update_comment_thread`.
- **API reads:** `slides_api_details`, `slides_api_read`, `slides_api_search`.
- **API writes:** `slides_api_write`.

</details>

<details>
<summary>Stripe (6 tools)</summary>

[Setup](#stripe). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/stripe/openapi/master/latest/openapi.spec3.json).

- **Named reads:** `get_balance_summary`, `get_stripe_account_info`.
- **API reads:** `stripe_api_details`, `stripe_api_read`, `stripe_api_search`.
- **API writes:** `stripe_api_write`.

</details>

<details>
<summary>Tithe.ly (11 tools)</summary>

[Setup](#tithely). **API source:** Hand-authored endpoint contracts; [upstream endpoint checks](https://docs.tithe.ly/reference/). No vendored OpenAPI document.

- **Named reads:** `get_charge`, `get_recurring_charge`, `list_accounts`, `list_charges`, `list_organizations`, `list_payment_methods`, `list_recurring_charges`.
- **API reads:** `tithely_api_details`, `tithely_api_read`, `tithely_api_search`.
- **API writes:** `tithely_api_write`.

</details>

<details>
<summary>Vercel (12 tools)</summary>

[Setup](#vercel). **API source:** [Upstream OpenAPI](https://openapi.vercel.sh/).

- **Named reads:** `get_deployment_build_logs`, `get_runtime_logs`, `list_project_env_vars`, `list_projects`, `list_teams`.
- **Named writes:** `update_project_env_var`, `upsert_project_env_var`.
- **API reads:** `vercel_api_details`, `vercel_api_read`, `vercel_api_search`.
- **API writes:** `vercel_api_upload`, `vercel_api_write`.

</details>

<!-- provider-inventory:end -->

## Field selection with `fields`

Maintained reads take an optional `fields` list of up to 50 dot paths, 1 to
200 characters each. Selection runs after value safety and privacy filtering,
so it only removes values. Each `fields` schema states where paths start. A
path outside the declared contract is refused with `invalid_args` before any
request, naming the declared properties, never the submitted path: named tools
check the first segment against their output schema and deeper segments only
where an object declares `additionalProperties: false`; hatches check only the
operation's declared response roots. A declared property absent from a
response, including one value safety removed, is omitted without error.

A hatch answer may add `warnings` when a path matched nothing in a nonempty
response; treat them as repair hints. Each names the entry position, where
matching stopped and the declared properties there (cut at 160 characters),
never the submitted path or the response's own keys. At most 10 warnings
within 4,096 characters are kept, with a count of the rest.

## API operation discovery and boundaries

Search returns at most eight hits within 16 KiB; details pages are 32 KiB with
explicit continuation. A refused operation stays discoverable: use
`*_api_details` with its method and path to read the refusal and any named
alternative. Refused calls fail before authentication or downstream I/O.

Details include a `response` section listing selectable paths and a
best-effort `withheld` hint. It promises no readability: value safety runs on
every read and can withhold or redact any value, listed or not. Only the first
page of a whole-operation answer carries `response`; `param` answers and
continuation pages omit it, and an operation that declares no response
properties has none and refuses `fields`.

Hatches validate path parameters against the pinned contract before dispatch.
Non-JSON success bodies are accepted only for reviewed operation and media
pairs. An unexpected HTML or text answer to a JSON write reports an unknown
outcome after one send: check the target before repeating the write. Overflow
refund initiation also accepts a JSON string, a bounded `text/plain`
acknowledgement or an empty 2xx; any other reply is an unknown outcome.

## Planning Center

```ts
import { planningCenter } from "@zackbart/connecta/providers/planning-center";

const crm = planningCenter("crm", {
  purpose: "Staff follow-up, groups and service planning",
  excludeApps: ["giving"],
});
```

**Credential.** Create a Personal Access Token in Planning Center's API
applications dashboard as a user whose product permissions match this
connection's purpose, and enter its Application ID and Secret in the operator
UI. The test reads `/people/v2/me`.

**Options.** `defaultPageSize` sets named lists' default (25, at most 100).
`userAgent` overrides the default User-Agent; set it to a nonempty single line
identifying the deployment and a contact. The connector pins each product's `X-PCO-API-Version`.

`excludeApps` removes product endpoints and named tools. People cannot be
excluded. While any product is excluded, People lists, results, rules and
conditions are refused too (a saved list can query another product), webhook
payloads and changes to existing subscriptions are refused, a new subscription
must name a reachable product's event, and paths must be literal (no
traversal, ambiguous separators, whitespace or encoded delimiters). Exclusion
controls live API access only: it cannot catch information copied into
reachable notes, workflows, forms or custom fields. For a hard product
boundary, use a PAT whose user has No Access in that product. Signing and
organization secrets, private calendar codes, private file destinations and
opaque webhook fields are always withheld.

**Vendor prerequisites.** The organization must subscribe to each product, and
the PAT's user needs that product's permissions; administrator status does not
grant every product. File uploads use a host this connector does not reach.

**Limits.** Planning Center meters 100 requests per 20 seconds per user,
shared by every integration using that user's tokens. Default admission is 100
calls per 20 seconds, concurrency five; narrow or split it with
`callAdmission` when connections share a user. `get_plan` issues three reads.
Responses are capped at 8 MiB and named lists request at most 100 rows.
`page.total` is the vendor's exact count for the requested collection and
vendor filters across all pages, present only when supplied as a safe
integer; local filtering or truncation can show fewer items without changing
it. Continuation follows `meta.next.offset`, never the total.

## Stripe

```ts
import { stripe } from "@zackbart/connecta/providers/stripe";

const billing = stripe("billing", {
  purpose: "Payment investigations and reconciliation",
  auth: { type: "apiKey" },
  mode: "sandbox",
  readOnly: true,
});
```

**Credential.** Enter one secret (`sk_test_…`/`sk_live_…`) or, preferably,
restricted (`rk_test_…`/`rk_live_…`) key with only the required permissions in
the operator UI. The prefix must match `mode`; publishable and organization
keys are refused. The test reads the account; without account-read permission
it can still establish that the key was accepted.

**Options.** `mode` is required: `"sandbox"` or `"production"`.
`connectedAccount: "acct_example"` binds every call to that Connect account.
There is no sensitive-field option: reviewed secret withholding applies to
every result.

**Vendor prerequisites.** The key needs permission for each operation the
workflow uses. Hosted MCP is a separate generic connection; follow
[Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers).

**Limits.** The index is pinned to Stripe-Version `2026-09-30.endive`.
Responses are bounded to 8 MiB and reads to 60 seconds. Default admission is
100 calls/second and 8 concurrent in production, 25/second and 4 in sandbox;
Stripe can apply stricter endpoint limits. Multipart uploads and the
meter-event stream are refused. POST writes take an optional `idempotencyKey`
(up to 255 characters), generated and returned when omitted; DELETE and the
invoice-preview read send none. v1 lists default to 10 and cap at 100. Quote
PDFs are read from the confined files origin. A v2 page whose
next-page URL adds omitted parameters returns `page.hasMore: true` without a
`nextCursor`: it is incomplete, so repeat with explicit parameters or narrow
the request.

## Breeze ChMS

```ts
import { breeze } from "@zackbart/connecta/providers/breeze";

const church = breeze("church", {
  purpose: "Attendance and giving reports",
  subdomain: "church",
});
```

**Credential.** An administrator enables Extensions → API and supplies the
church's API key; enter it on the connection in the operator UI. The test reads
the account summary and checks its subdomain. The key has no scopes: it reaches
the whole account, giving included, and is sent only to the configured church
host.

**Options.** `subdomain` is one hostname label before `.breezechms.com`, never
a URL. `readOnly: true` also refuses writes Breeze sends as GET requests.
`defaultPageSize` is 1 to 1,000 (default 100). No admission budget is declared
by default because Breeze publishes no rate limit. There is no
`sensitiveFields` option; calendar feed addresses and embed keys are always
removed.

**Prerequisites and limits.** Giving, funds and pledges use archival routes
absent from Breeze's public reference; verify the church still supports them.
Requests stay below `/api`, responses are bounded to 8 MiB, and events and
account logs have vendor caps.

## Overflow

```ts
import { overflow } from "@zackbart/connecta/providers/overflow";

const giving = overflow("giving", {
  purpose: "Giving reports and donor care for the nonprofit",
  environment: "staging",
});
```

**Credential.** Obtain API credentials from Overflow for the nonprofit and
environment, and save the `clientId` and `apiKey` on this connection. Staging
and production credentials are separate and nothing in them names the
environment. The test reads one location; `/health` is not an authenticated
test.

**Options.** `environment` is required. `defaultPageSize` controls numbered
lists (default 25, at most 100). `baseUrl` gets `/api/v3` appended. There is no
sensitive-field set; webhook signing secrets are always removed.

**Limits.** A donor-account-owned profile cannot be edited through this API.
Resolve donor, payment-method, campaign and location ids before authorizing
money writes. Overflow documents 120 requests per minute per API client;
default admission approximates it per runtime with concurrency four. Responses
are read up to 4 MiB; the webhook-log hatch returns at most 50 rows.

## Tithe.ly

```ts
import { tithely } from "@zackbart/connecta/providers/tithely";

const giving = tithely("giving", {
  purpose: "Weekly giving reports for the finance team",
  environment: "live",
});
```

**Credential.** Tithe.ly issues keys on request: email support@tithe.ly with
the organization and what you are building, and use the link they send. Enter
the public key (`pub_…`) and private key (`pri_…`) on the connection; the test
reads one organization. A missing, swapped or malformed pair is refused before
any request.

**Options.**

- `environment` is required: `"live"` (tithe.ly) or `"test"`
  (tithelydev.com). Keys are per environment and a pair used against the other
  fails every call with `auth_required`.
- `sensitiveFields` defaults to `"drop"`, removing an organization's payout
  `bank` and `legal` contact at any depth from every result. `"return"` lets
  the hatch return them; named reads never do. The names are exported as
  `TITHELY_SENSITIVE_FIELDS`.
- `defaultPageSize` is 1 to 99 (default 25).
- No admission budget is declared by default; set one if the account has a
  known limit.

**Limits.** Only API v1 is reachable. Card and bank tokens for charges and new
payment methods come only from Tithely.js in a donor's browser. Responses are
read up to 4 MiB.

## Vercel

```ts
import { vercel } from "@zackbart/connecta/providers/vercel";

vercel("hosting", {
  purpose: "Projects and deployments for the assistant",
  auth: { type: "token" },
  teamId: "team_example",
});
```

**Credential.** Create an access token in Vercel Account Settings → Tokens with
the scope, team and expiry the deployment needs, and add it in the operator UI.
It is sent only to api.vercel.com or the configured `baseUrl`. The token needs
the permissions and Vercel plan each endpoint requires. Hosted MCP is a
separate generic `remoteMcp()` connection; see
[Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers).

**Team routing.** Without `pin`, `teamId` is a routing default, not a
restriction: an explicit `teamId` or `slug` on a call overrides it, and only
token permissions limit access. For personal scope, set `teamId: null`.

**Team pin.** `pin: { teamId: "team_example" }` confines the connection to one
team regardless of token permissions. It needs a canonical `team_…` id, and a
configured `teamId` must match. Foreign ids, personal scope, ambiguous
selectors and encoded path spellings are refused, and project and deployment
references must prove ownership, with at most eight extra ownership reads per
call charged to the admission budget. Unprovable global or account operations,
organizations, cross-team grants and project transfers are unavailable.
Changing, adding or removing the pin requires a new first page. Writes are sent once,
after the ownership checks pass.

Permanent credentials and environment values are never returned, submitted
env values are write-only, and environment-write failure prose is withheld.

**Limits.** Lists default to 20 rows (at most 100). Build logs allow 2,000
events and runtime logs 1,000 rows over 1–20 seconds; each log text field
stops at 4,000 characters. Uploads accept 8 MiB,
responses stop at 8 MiB and calls at 60 seconds.

## GitHub

```ts
import { github } from "@zackbart/connecta/providers/github";

const source = github("source", {
  purpose: "Repository issue triage and release work",
  app: { appId: env.GITHUB_APP_ID },
  scopes: [{ org: "alice", access: "read-write" }],
});
```

**Credential.** Create a GitHub App and install it on each configured owner.
Omit `privateKey` to fill the connector's encrypted `privateKey` vault field,
or supply `app.privateKey` from a deployment secret. Per-user OAuth is not
supported; GitHub connections are always shared.

**Scopes.** Each scope names an organization or an exact `owner/repository`
with `read` or `read-write` access; exact grants can narrow an org grant. Org
grants need an installation on All repositories; exact grants can use
selected-repository installs. A grant binds repository IDs for the provider
instance, so reconfigure after replacing a repository or installation. Only
deployment code can grant `workflows: "write"`, and only on a read-write scope;
merges require it because GitHub's head-SHA guard does not bind a concurrent
base retarget.

**App permissions.** Enable only what the workflows need: Metadata read
(always); Issues read; Pull requests read; Contents read for commits,
comparisons, contents and releases; Actions read; Checks read; Commit statuses
read. Release writes need Contents write; the guarded merge needs Contents,
Pull requests and Workflows write. Each token is narrowed to the operation's
permission and repository IDs; an org grant never permits org admin.

**Errors.** A resource 403 without a rate-limit header is
`provider_permission_denied`, naming the repository and the accepted
permission; a policy, unmarked secondary rate limit or lockout gives the same
answer. A 401, an unusable key or a 403 on the App's installation list is
`auth_required`.

**Limits.** The hatches cover a reviewed repository-read and release-write
allowlist; raw search and merge routes are refused in favour of
`search_scoped` and `merge_pull_request`. Search continuation visits at most
twenty partitions and ten vendor pages per partition. Responses are read up to
4 MiB; file
text and patches are cut at 32,768 characters. Raw diffs, binaries, log
downloads, archives, uploads and secret or admin operations are unavailable,
and download URLs and the App private key are withheld.

## Cloudflare

```ts
import { cloudflare } from "@zackbart/connecta/providers/cloudflare";

const edge = cloudflare("edge", {
  purpose: "Domain DNS, Workers and storage administration",
  auth: { type: "apiToken" },
  pin: { accountIds: ["0123456789abcdef0123456789abcdef"] },
});
```

**Credential.** Prefer a user or account API token scoped to the required DNS,
Workers, KV, R2 or Analytics permissions and resources; enter it in the
operator UI. The test tries the user-token endpoint; if that fails
`auth_required` and an account resolves from `accountId` or a single pinned
account, it tries the account-token endpoint.
A legacy `auth: { type: "globalApiKey" }` uses the owner's email and API key,
requires `pin` unless `unpinned: true` accepts the whole estate, and cannot
change user settings or memberships. R2 accepts API tokens only.

**Pins.** `pin.accountIds` admits those accounts and their zones; `pin.zoneIds`
admits zones directly. Every call checks its account and zone ids, scoped lists
are filtered, and unscoped operations are refused except reviewed public,
identity and list routes. Pins narrow the token; they grant no permission. `accountId`
and `zoneId` only fill path placeholders and impose no boundary. Zone path
segments and GraphQL `zoneTag`, `zoneTag_in` and `accountTag` values must be
32-character hex ids; anything else, such as a domain name, fails
`invalid_args` before any request. Credentials and private destinations are
never returned.

**Limits.** Cloudflare allows 1,200 requests per five minutes per user across
the dashboard and all tokens; Connecta approximates it per runtime with six
concurrent requests (`maxConcurrency`). Zone ownership checks are capped at
three per call and 60 per five minutes per connection. Responses are bounded
to 8 MiB and calls to 60 seconds. Named lists take `limit` 5 to 50 (default
20).

## Church Community Builder

```ts
import { ccb } from "@zackbart/connecta/providers/ccb";

const crm = ccb("crm", {
  purpose: "Household and group coordination",
  environment: "production",
  mode: "system",
  clientId: env.CCB_CLIENT_ID,
  clientSecret: env.CCB_CLIENT_SECRET,
});
```

**Credential.** Obtain a v2 OAuth client from Pushpay and register the exact
`<publicUrl>/oauth/callback/crm` redirect URI and required scopes. Production
and sandbox clients use different hosts and credentials. `environment` and
`mode` are required. System Auth stores one shared church grant authorized by
an administrator; Identity Auth stores personal grants and requires prior
System Auth for the same client. Start consent from the connector's operator
connection page.

**Options.** `access: "read"` is the default; `"read-write"` requests the
maintained write scopes, or give an exact nonempty `scopes` list (exclusive
with `access`). Read-only scopes omit the write hatch. Optional `subdomain`
pre-fills consent. `sensitiveFields: "drop"` is the default; `"return"` lets the
hatches return the documented sensitive fields. OAuth credentials, private file
destinations, payment-session links and private calendar feeds stay withheld.
Advanced-search filters can still test dropped fields, so matching rows reveal
their values by inference; where that matters, omit `read:advanced_searches`
from the configured scopes. `defaultPerPage` is 25, 50, 75 or 100.

**Limits.** Default admission is 60 calls per minute per endpoint per runtime;
individual gets allow one call per second, individual advanced searches one
per five seconds, and category schedule lists one per two seconds. It does not
coordinate other runtimes using this client; override `callAdmission` for
shared usage. Replies are bounded at 8 MiB. The v1 XML API is out of scope.

## Google account

Every Google product factory (`gmail`, `drive`, `docs`, `sheets`, `slides`,
`forms`, `meet`, `people`, `calendar`) takes exactly one mode:
`{ serviceAccount, subject }` ([delegation](#delegation-mode)) or
`{ oauth, authScope }` ([OAuth](#oauth-mode)); construction refuses both,
neither, or an empty client id or secret. `googleAccount()` connects one
account to several products with one consent:

```ts
import { googleAccount } from "@zackbart/connecta/google-account";

const oauth = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };

const google = googleAccount("google", {
  purpose: "Staff mail, files and calendars",
  oauth,
  authScope: "personal",
  accounts: { domain: "example.com" },
});
```

Add `...google` to the deployment's `connectors` and, for example,
`team: { tools: ["google_gmail", "google_calendar"], members: ["alice", "bob"] }`
to its `pools`. See [Compose capabilities and access](./deploying.md#compose-capabilities-and-access),
[Principals, visibility, and operators](./auth.md#principals-visibility-and-operators)
and [Downstream OAuth client registration](./auth.md#downstream-oauth-client-registration).

It returns `<id>`, the account (no tools; it owns the grant, the callback
`<publicUrl>/oauth/callback/<id>`, the status and the Connect button, OAuth
mode only), then one connector per product: `<id>_gmail`, `<id>_drive`,
`<id>_docs`, `<id>_sheets`, `<id>_slides`, `<id>_forms`, `<id>_meet`,
`<id>_people`, `<id>_calendar`, each behaving as that product's own factory.

- Options are the common product options plus one mode; `title` names the
  account connector (default `Google`). `baseUrl` is refused.
- `label`, such as `"Work"`, sets
  [`account`](./integrating.md#name-accounts-of-one-product) on every product
  connector; a fixed delegation `subject` also sets its `address`. With
  `label` set, `<id>` takes no inventory entry while a product is visible.
- `products` picks from the nine; omitted, all of them.
- `people: { sensitiveFields: "return" }` sets
  [People's `sensitiveFields`](#google-people-contacts-and-directory) on
  `<id>_people` only. Construction refuses another value, another key, or
  `people` when `products` excludes it.
- Consent asks once for every included product's scopes (plus `openid email`
  with `accounts`). Enable each product's API in the client's project and
  register only `<publicUrl>/oauth/callback/<id>`.
- Pools list product connectors or their tools (`google_gmail`,
  `google_gmail.search_threads`), not `<id>`. A person may connect the account
  when a product connector is in one of their pools and its `members` admit
  them; maintainers always may.
- Every product's Connect, `authorize_connector` handoff and recovery opens the
  account's consent. Disconnect on any of them removes the account's grant, so
  every product reports `auth_required` until the person reconnects.
- A person who declines one product's permission gets
  `provider_permission_denied` from that product until they reconnect and
  allow it; the others keep working.
- Changing `products` changes the next consent's scopes; existing grants keep
  theirs until people reconnect.
- Delegation mode has no shared grant: only the product connectors are
  returned.
- Two accounts are two calls with different ids; give each a `label`.
- To give one product its own grant, such as a shared inbox, leave it out of
  `products` and add its own factory with the same OAuth client:
  `gmail("support", { purpose, oauth, authScope: "shared", accounts: "support@example.com" })`.
- Moving from per-product connectors changes connector ids (`mail` becomes
  `google_gmail`), so pools, `classification` and tool addresses change, and
  each person connects again. To move only People, see
  [below](#move-a-separate-people-grant-onto-the-account).

Shared by every Google product: `readOnly: true` refuses all writes, including
hatch writes. Google supplies no idempotency key, so every write is sent once
and never replayed; reconcile an uncertain one by reading. A missing resource
and one the account cannot see are indistinguishable. An empty hatch page can
still continue. Vendor responses are bounded at 8 MiB, except Gmail, Drive and
Sheets (16 MiB), Slides (16 MiB) and Docs (24 MiB). Set `callAdmission` for the
deployment's share of Google's quota; none is reserved Workspace-wide.

### Delegation mode

Domain-wide delegation needs a Google Workspace super administrator, once per
project:

1. Enable each product's API in a Google Cloud project.
2. Create a service account with no IAM roles and a JSON key; store the key as
   a deployment secret. If `iam.disableServiceAccountKeyCreation` blocks key
   creation, an organization policy administrator must permit it for the
   project.
3. In Admin console → Security → Access and data control → API controls →
   Manage Domain Wide Delegation, add the service account's numeric client id
   with exactly the product's scopes, listed in its section. Extend an existing
   entry rather than replacing its scopes. Changes can take 24 hours.

```ts
gmail("mail", {
  purpose: "Triage, answer and organize staff mail",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => mailboxes[identity.principal?.id ?? ""],
});
```

`subject` maps an admitted identity to a Workspace address in deployment code;
a fixed `subject: "alice@example.com"` gives every caller that account. An
agent uses its pool owner's mapping, so an ownerless pool has no account unless
`subject` is fixed. With a mapping function, unmapped and anonymous callers
fail `auth_required`. No tool argument selects an account, and each logical
call resolves its subject once. See [Workspace delegation](./auth.md#pool-owners-for-google-workspace).

### OAuth mode

OAuth mode connects Google accounts through Connecta's downstream OAuth grant,
needs no Workspace administrator and serves consumer accounts. `authScope` must
be `"personal"` (a grant per signed-in person, connected from the
`authorize_connector` handoff or the member Connect page) or `"shared"` (one
grant a maintainer connects, such as a shared mailbox). `subject` and pool
owners do not apply.

```ts
gmail("mail", {
  purpose: "Triage, answer and organize staff mail",
  oauth: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
  authScope: "personal",
});
```

In Google Cloud console, enable each product's API in the client's project,
configure the Google Auth Platform consent screen (Internal for one Workspace;
External otherwise, where Google may require verification for these scopes and
expires a Testing app's refresh tokens after seven days), and create a **Web
application** OAuth client. Register the exact
`<publicUrl>/oauth/callback/<connector id>` for every Google connector the
client serves; one client may serve all of them. Keep its id and secret in
deployment secrets.

The grant requests exactly the product's scopes, uses S256 PKCE, and sends the
access token only to the product's API origin. A callback must carry the
issuer `iss=https://accounts.google.com`; any other or none is refused before
code exchange. After a 401 only a read-classified GET or HEAD replays after
renewal; a write answered with 401 has an unknown outcome, so reconcile the
target first ([Downstream OAuth on `api()`](./auth.md#downstream-oauth-on-api)).
Disconnect removes only Connecta's grant; no revocation is sent, because
revoking at Google ends every grant the person gave the project. A person
removes access in their Google Account.

### Allowed Google accounts

Without `accounts`, any Google account may be connected. Set `accounts` in
OAuth mode to restrict it:

```ts
gmail("mail", {
  purpose: "Triage, answer and organize staff mail",
  oauth,
  authScope: "personal",
  accounts: {
    alice: "alice@example.com",
    bob: ["bob@example.com", "bob@example.org"],
    "*": { domain: "example.com" },
  },
});
gmail("inbox", { purpose: "The shared support inbox", oauth, authScope: "shared", accounts: "support@example.com" });
```

A rule is an address or `{ domain }`; a list allows any one rule. For
`"shared"`, `accounts` is the one account's rules. For `"personal"` it is rules
for everyone, a map from bare principal id (resolved like a pool member in the
namespace of the deployment's one interactive auth provider) to rules, or a
list of `{ person, accounts }` where `person` also takes `{ namespace, id }`.
`"*"` covers everyone without their own entry; a person's entry replaces it,
and a person with neither cannot connect. The same id in another namespace is
someone else. Construction refuses a malformed address or domain, an empty map
or list, an `agent:` key or a `:` in a key, a list mixing rules with
`{ person, accounts }`, a repeated person, a person map on a shared connection,
`accounts` in delegation mode, and at `createConnecta` a bare id unless exactly
one interactive auth provider declares a valid `activityActorNamespace` (else
use `person: { namespace, id }`).

With `accounts`, consent also requests `openid email` and sends
`prompt=select_account consent`. Before storing anything, Connecta verifies the
ID token (RS256 against Google's JWKS, Google issuer, this client as audience,
current lifetime). An address rule matches the verified `email`, ignoring case;
a domain rule matches only the Workspace hosted-domain claim (`hd`), so a
consumer account at that domain does not match. A non-matching or unverifiable
account stores no grant and revokes nothing at Google, and the person is told
which accounts to use, never which they used. Every reconnect is checked
again: the working grant and its label stay until an admitted account replaces
them, a refused or abandoned reconnect leaves them unchanged, and a Disconnect
meanwhile still ends the grant and cancels the pending consent. The verified address is shown as the
connected account (`ConnectorStatus.account`) and never recorded in activity.

### Move a separate People grant onto the account

A deployment that left `people` out of `products` and added its own
`people("google_people", { …, sensitiveFields: "return" })` can put People on
the account's grant. In OAuth mode grants do not merge: the account must be
connected again for People's scopes.

The account's `members`, `readOnly`, `callAdmission`, `authScope` and
`accounts` then apply to People. If the separate connector is narrower in any
of them, for example `members: ["alice"]` or `readOnly: true`, moving it widens
who can read the sensitive fields and change contacts; keep it separate.

1. Before changing configuration, choose Disconnect on `google_people` (for
   `authScope: "personal"`, each person does). People stops working until step 3. After step 2 the old grant can no longer be removed in Connecta. Do not
   revoke access at Google: that ends every grant the person gave the project,
   the account's included when both clients share one.
2. Remove the `people()` entry, add `people` to the account's existing
   `products`, set `people: { sensitiveFields: "return" }` and deploy. Do not
   remove `products` instead: that includes all nine products and the next
   consent asks for all their scopes. The id `google_people` keeps its pools,
   `classification` and tool addresses; any other id changes them.
3. On the account connector, `google`, choose Reconnect and allow every
   permission (each person, for `"personal"`). Connect is not enough: it
   reports the existing grant healthy. Until then People calls fail
   `provider_permission_denied`. With `accounts` set the existing grant keeps
   working during Reconnect; without it every product stops until sign-in
   finishes.
4. Read a contact, then remove `<publicUrl>/oauth/callback/google_people` from
   the old OAuth client's redirect URIs. Keep `<publicUrl>/oauth/callback/google`.

In delegation mode there is no grant or callback to move: make only step 2.

## Gmail

```ts
import { gmail } from "@zackbart/connecta/providers/gmail";
```

Set up [delegation](#delegation-mode) or [OAuth](#oauth-mode). Delegation
scopes are exactly `https://mail.google.com/`,
`https://www.googleapis.com/auth/gmail.settings.basic` and
`https://www.googleapis.com/auth/gmail.settings.sharing`; OAuth requests the
same. Full mailbox access is the only Gmail scope that permits permanent
deletion. Administrative settings guarded by
[`gmail.settings.sharing`](https://developers.google.com/workspace/gmail/api/auth/scopes#restricted_scopes)
(forwarding addresses, delegates, send-as aliases) need a Workspace service
account with domain-wide delegation.

The connection is full read-write by default: an agent can send, reply,
forward, delete drafts, relabel, archive, trash and permanently delete mail,
manage labels, filters and the vacation responder, and change every other
mailbox setting through `gmail_api_write`, forwarding and delegates included.
Only creating drafts and labels, inserting messages and restoring from trash
are non-destructive. To offer less, set `readOnly: true`, or list only chosen
tools (`mail.search_threads`, `mail.create_draft`) in a pool.

Settings reads withhold send-as SMTP passwords, S/MIME private keys and their
passwords, and client-side encryption wrapped keys. A composed `raw` message is
sent only when the connection reads its MIME exactly as a mail client would
and finds no withheld link in any decoded part or header. It accepts identity,
base64 and quoted-printable encodings, US-ASCII, UTF-8, ISO-8859-n and
windows-125n charsets, header encoded words and RFC 5322 quoted-pairs. It
refuses, sending nothing: comments in Content-Type, Content-Transfer-Encoding
or Content-Disposition; repeated or RFC 2231 extended parameters
(`filename*=`; use an encoded word or an ASCII name); repeated content headers
in one part; other charsets; invalid
text; near-miss boundary lines; non-field header lines; bare carriage returns;
over 8 levels or 256 parts; over 4,096 encoded words; and over 16 MiB decoded.
Attachment downloads are limited to one MiB. `forward_message` forwards
originals up to 3 MiB unchanged except for removed `Bcc` and `Resent-Bcc`
headers; an original with a bare carriage return in its header block is
refused. Forward a larger or refused message in Gmail. Hatch
`resultSizeEstimate` never establishes an exact total.

## Google Docs

```ts
import { docs } from "@zackbart/connecta/providers/docs";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scope: exactly
`https://www.googleapis.com/auth/documents`; enable Google Docs API. There is no
sensitive-field set: document text is requested data. Image `contentUri`
values are temporary access capabilities and always withheld.

Hatch batch writes require `writeControl.requiredRevisionId`, 1–100 requests,
one generally available request kind each; preview comment and suggestion
writes are refused, and all hatch writes are destructive. A named create with
text is two POSTs: the create and at most one initial-text batch.
`get_document` shares a text budget of 20,000 characters by default (at most
1,000,000); direct rendering results can reach 4 MiB, programs carry at most
256 KiB per result.

## Google Sheets

```ts
import { sheets } from "@zackbart/connecta/providers/sheets";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scope: exactly
`https://www.googleapis.com/auth/spreadsheets`; enable Google Sheets API. Cell
values, notes, formulas and metadata are requested content; sent credentials
and private signed destinations stay withheld.

The hatches cover all 17 pinned Sheets v4 methods. Batches accept 1–100
requests of one reviewed kind each; preview comments and external data-source
kinds are refused. Values allow at most 20 read or clear ranges, 100 batch
write ranges, 10,000 rows per block and 50,000 cells per write. `get_values`
pages whole rows within `maxCells` (default 2,000, at most 10,000), `maxBytes`
(default 192 KiB, at most 4 MiB) and `maxCellChars` (default 5,000, at most
50,000). Prefer `append_values` (`INSERT_ROWS`); a generic append with
`OVERWRITE` can overwrite cells.

## Google Forms

```ts
import { forms } from "@zackbart/connecta/providers/forms";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scopes: exactly
`https://www.googleapis.com/auth/forms.body,https://www.googleapis.com/auth/forms.responses.readonly`;
enable the Google Forms API.

Answers, respondent email and quiz answer keys are requested data; temporary
image URLs and credentials are always withheld. Listing forms, sharing and
deleting files need a separate Drive connection. Publish-settings changes and
watch operations are refused. Named responses default to 25 (at most 100) and
target 240 KiB.
Batches allow 1–100 reviewed requests and require a current revision.

## Google Slides

```ts
import { slides } from "@zackbart/connecta/providers/slides";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scope: exactly
`https://www.googleapis.com/auth/presentations`; enable the Google Slides API.
There is no sensitive-field set. Thumbnails mint temporary access links, so
the hatch refuses them; `get_slide_thumbnail` is the reviewed path. Slides
cannot search, share, move or delete files; use Drive.

Named windows default to 20 slides (at most 100), 50 page elements (500), 100
layout rows (500) and 50 comment threads (500). Batches allow 1–100 reviewed
requests and the generic batch requires `writeControl.requiredRevisionId`,
which is a precondition, not an idempotency key. Deck and comment changes can
save separately: after an uncertain comment save, read both outcomes before
another edit. Responses are bounded at 16 MiB.

## Google Drive

```ts
import { drive } from "@zackbart/connecta/providers/drive";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scope: exactly
`https://www.googleapis.com/auth/drive`; enable Google Drive API. The scope
reaches everything the user can open, shared drives included; uploads use the
same grant on the upload host.

The hatches discover 64 methods and execute 13 reviewed JSON metadata methods.
Every grant goes through `share_file`, including `anyone` and domain grants.
There is no hatch media transfer, watch, permanent deletion or explicit
ownership transfer, but moving an item into a shared drive can transfer its
ownership to that drive. Named lists default to 25 rows (1–100) and results to
192 KiB (64 KiB–4 MiB). Uploads allow one million text characters or one MiB
of decoded binary. Resource keys, decryption JWTs and private download
destinations are withheld. A 404 does not prove absence; an auxiliary lookup
failure sends no move.

## Google People (Contacts and directory)

```ts
import { people } from "@zackbart/connecta/providers/people";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scopes: exactly
`https://www.googleapis.com/auth/contacts,https://www.googleapis.com/auth/contacts.other.readonly,https://www.googleapis.com/auth/directory.readonly,https://www.googleapis.com/auth/user.emails.read,https://www.googleapis.com/auth/user.phonenumbers.read,https://www.googleapis.com/auth/user.addresses.read,https://www.googleapis.com/auth/user.birthday.read,https://www.googleapis.com/auth/user.organization.read,https://www.googleapis.com/auth/userinfo.profile`
(`PEOPLE_SCOPES`); enable the People API. Google treats `contacts` and the
`user.*` scopes as sensitive, so an External consent screen may need
verification.

It reads the user's contacts and groups, "Other contacts", their own profile
and the Workspace directory. Directory tools work only for Workspace accounts
whose domain shows its directory. Each search sends Google's empty-query
warm-up first, two requests against `callAdmission`.

`sensitiveFields` (`"drop"` by default, or `"return"`;
[`googleAccount()`](#google-account) takes it as `people: { sensitiveFields }`)
decides whether results carry `PEOPLE_SENSITIVE_FIELDS`: addresses, age ranges,
birthdays, notes (`biographies`), events, external ids, genders, relations and
custom fields (`userDefined`). With `"drop"` they leave every named and hatch
result, and named reads refuse to request them. Photo URLs and `clientData` are always withheld.

Lists return 25 people by default (at most 100); searches at most 30. Updates
take the contact's `contactSource` revision or the group `etag`; a stale
revision fails `conflict`. The hatch reaches all 24 indexed methods, including
batch contact writes and photo updates.

## Google Calendar

```ts
import { calendar } from "@zackbart/connecta/providers/calendar";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scope: exactly
`https://www.googleapis.com/auth/calendar` (full read and write); enable the
Google Calendar API. `primary` is the mapped user's own calendar.

Event details, guests and responses are requested data; a conference entry
point's `accessCode`, `passcode`, `password` and `pin` are always withheld. The
hatch executes 33 of 38 indexed methods, including sharing rules, calendar
create, update, delete and clear, ownership transfer and import. Push channels
(every `watch` and `channels.stop`) are refused. `sendUpdates` sets Google's
guest notifications; Google may still send some on creation, and `none` can
disrupt external-calendar sync. Guest-list updates use the read ETag and fail
`conflict` if the event changed; `respond_to_event` sends only the user's own
attendee entry. In `query_free_busy`, `error` and `missing` rows mean
availability is unknown, never free; a group is `ok` only when every expanded
member is. `list_events` defaults to 25 rows (at
most 50), `list_calendars` to 25 (at most 100).

## QuickBooks Online

```ts
import { quickbooks } from "@zackbart/connecta/providers/quickbooks";

const accounting = quickbooks("accounting", {
  purpose: "Company accounting reports and invoice reconciliation",
  realmId: process.env.QUICKBOOKS_REALM_ID!,
  environment: "sandbox",
  clientId: process.env.QUICKBOOKS_CLIENT_ID!,
  clientSecret: process.env.QUICKBOOKS_CLIENT_SECRET!,
});
```

**Credential.** Create an Intuit QuickBooks Online app with the Accounting API
and get the client ID and secret for the environment; sandbox and production
are separate. Register `<publicUrl>/oauth/callback/accounting` exactly, set the
numeric company `realmId`, store the app credentials as deployment secrets, and
connect through the operator UI or `authorize_connector`. Each connector is one
fixed company: the callback must carry exactly that `realmId`, so selecting
another company fails. More companies need separate connector IDs and consent.
Token import and endpoint overrides are not supported.

OAuth defaults to one shared grant; `authScope: "personal"` gives each owner a
grant for the same company. The requested `com.intuit.quickbooks.accounting`
scope permits reads and writes at Intuit; the connector's `readOnly` default
is what limits it. Access tokens last an hour; refresh must be used
within 100 days and expires absolutely after five years. Reconnect when Intuit
asks.

**Writes.** The provider defaults to `readOnly: true`; set `readOnly: false` to
enable four named writes. `create_customer` takes DisplayName and optional
CompanyName; `update_customer` needs the observed Id and SyncToken.
`create_invoice` creates a real transaction, never a draft, only for a US
company and a USD customer, with explicit positive exchange rate, dates,
DocNumber and 1–20 active Service-item lines in two-decimal amounts.
`update_unsent_invoice` changes only DocNumber of an invoice with no delivery
state. Neither calls a send endpoint, and both withhold the conditions Intuit's
autosend requires (EmailStatus `NotSet`, no email fields, online payment flags
false); that is not an Intuit no-email guarantee for updates, and absent
delivery state cannot prove there was never a historical delivery. Never reset
delivery or payment state to qualify an invoice, or replace an invoice to
bypass a refusal. Deletes,
voids, delivery, payments, batch and other writes are unavailable, and the
hatch refuses POSTs and `/query`. Every write needs a `requestId` (1–50
ASCII letters, digits, `_` or `-`, starting with a letter or digit, unique per
intent for this company) and is sent
once, never replayed. Reconcile an unknown create through reads (customer
DisplayName, or invoice DocNumber plus customer, currency, dates, lines and
amounts) before another intent; never blindly create again with a new ID.

**Privacy and limits.** Every response applies a closed privacy projection:
contact details, bank, card and tax identifiers, private notes, credentials and
private URLs are withheld, and no option widens it. Reports are limited to
ProfitAndLoss, BalanceSheet, CashFlow, AgedReceivables and AgedPayables. No
default admission is declared; Intuit allows 500 requests per minute per
company and 10 per second per company and app, and after a 429 wait at least
60 seconds.

## Google Meet

```ts
import { meet } from "@zackbart/connecta/providers/meet";
```

[Delegation](#delegation-mode) or [OAuth](#oauth-mode) scopes: exactly
`https://www.googleapis.com/auth/meetings.space.created,https://www.googleapis.com/auth/meetings.space.readonly,https://www.googleapis.com/auth/meetings.space.settings`;
enable the Google Meet REST API. `meetings.space.created` and
`meetings.space.readonly` are sensitive, so an External consent screen needs
Google's verification.

- `meetings.space.created` creates spaces and manages only spaces this client
  or service account created, including ending conferences and members.
- `meetings.space.readonly` reads every space, record, participant and
  artifact the user can access.
- `meetings.space.settings` reads and changes settings of the user's own
  spaces, including ones created in Calendar or the Meet app.

Attendee names, user ids, partial phone numbers, dial-in PINs, SIP codes and
transcript text are requested data. Meet cannot list a user's spaces; pair it
with Calendar. Reading recording, transcript and smart-note files needs a Drive
or Docs connection.

Google produces recordings, transcripts, smart notes and attendance reports
only where the organizer's edition and admin policy allow; smart notes need
Gemini. Only the organizer sets auto recording, transcripts and smart notes,
and moderation restrictions apply only while moderation is on. Conference
records and transcript entries are deleted 30 days after a meeting ends. Space
members are reachable only through the hatch. Results target 192 KiB;
transcript entry text is cut at 3 KiB.

## Intercom

```ts
import { intercom } from "@zackbart/connecta/providers/intercom";

const teammates: Record<string, string> = { "alice@example.com": "1002" };
const support = intercom("support", {
  purpose: "Customer support inbox",
  region: "eu",
  admin: (identity) =>
    identity.agent === "assistant" ? "1001" : teammates[identity.principal?.id ?? ""],
});
```

**Credential.** Create a private app in the workspace's Intercom Developer Hub
and copy its access token (Configure → Authentication). Save it in this
connection's credential slot ([shared credentials](./auth.md#connect-a-shared-credential));
the field is `value`. Give the app read and write scopes for conversations and
read scopes for the contacts, companies, tickets, tags, teams, admins and help
content it should read. The token belongs to the teammate who installed or last
regenerated the app, and Intercom limits conversation reads to that teammate's
access. OAuth and personal ownership are not supported; the connection is
always one shared token.

**Options.** `region` is `"us"` (default), `"eu"` or `"au"`; a token used
against another region fails authentication. Every request pins
`Intercom-Version: 2.18`. `admin` is the teammate every write acts as: a
numeric admin id, or a function of the admitted identity (person or agent) that
returns one or `undefined` to refuse the write. With a function, writes with no
admitted caller fail `auth_required`; reads never need an admin. Find ids with `GET /admins`. No tool takes `admin_id`,
and the read hatch refuses requests naming one. `admin` is required unless
`readOnly: true`.

**Writes.** A reply reaches the customer. A close sends `skip_notifications`,
but can still trigger a satisfaction survey or a Closed-state workflow message.
Open, assign and unassign also skip notifications, and assigning or
unassigning a closed conversation reopens it. There is no raw
write hatch; a pool can grant reads alone or exact write addresses such as
`support.add_conversation_note`.

**Reads.** Auth tokens, data connectors, the stream token, exports and
downloads, the IP allowlist, teammate audit logs, Fin runtime endpoints and call
recordings are refused. Attachment, file and recording URLs are always
withheld, credential-bearing link queries are withheld from every string, and
contact details are returned as customer data.

**Limits.** Intercom allows private apps 10,000 calls per minute per workspace,
shared by every private app and metered in 10-second windows. Default admission
is 1,667 calls per rolling 10 seconds with concurrency 8. A 429 returns
`rate_limited` with Retry-After or a 10-second hint. Requests have a 30-second
deadline and an 8 MiB ceiling.

Intercom's hosted MCP is a separate generic `remoteMcp()` connection at
`https://mcp.intercom.com/mcp` (`https://mcp.eu.intercom.com/mcp` in Europe)
under a distinct id ([Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers)).
