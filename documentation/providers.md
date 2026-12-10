# Maintained provider setup

Each section below sets up one maintained provider: a construction example,
its credential, the options that change behavior or data boundaries, what the
vendor must enable first, and its limits. [Change the connector
roster](./integrating.md#add-or-remove-a-connector) covers the general
procedure and the providers not listed here. Agent guidance for each
provider ships with its connection's usage guide, not here.

## Granola

```ts
import { granola } from "@zackbart/connecta/providers/granola";

const notes = granola("granola", { purpose: "Shared workspace meeting notes" });
```

Use a **workspace API key**, created by a Business or Enterprise workspace
admin in Granola desktop Settings → Connectors → Workspace API keys → Create
new key. Save it in this connection's credential slot through the operator UI;
configure an encrypted vault as described in [shared credentials](./auth.md#connect-a-shared-credential).
The shared, single-secret field is `value`. The provider fixes the origin to
`https://public-api.granola.ai`, uses bearer authentication, and exposes reads
only. It accepts `purpose`, optional `title`, `instructions`, and
`maxResultBytes` and the common `readOnly` restriction. Even `readOnly: false`
exposes only the five reviewed reads; it accepts no inline secret, origin override, personal auth
scope, or option enabling writes.

Workspace keys belong to the workspace, survive their creator leaving and do
not expire; an admin can revoke them. They reach public notes and spaces with
Granola API access enabled. For an existing space an admin uses Integrations →
Granola API → Allow access with a workspace API key. Folders inherit the space
setting. Workspace ownership does not grant unrelated private notes or the
owner's private handwritten notes. Discover accessible IDs before filtering.
Only notes with a generated summary and transcript are returned; a 404 does
not prove absence. A successful credential test confirms accessible spaces,
not the key's ownership type or access to every meeting. Granola enforces
these permissions; Connecta cannot infer workspace versus personal key type
from the secret. Do not substitute a personal API key or MCP OAuth token.

The REST surface is `granola_api_search`, `granola_api_details`, and
`granola_api_read`. Search discovers API operations, not meeting content.
Reads cover `/v1/notes`, `/v1/notes/{note_id}`,
`/v1/notes/{note_id}/transcript`, `/v1/folders`, and `/v1/spaces`. Use API IDs
(`not_`, `fol_`, `spa_`), not UUIDs copied from web links. Date/folder/space
filters and response `fields` narrowing follow the reviewed operation details.
Audit, legal holds, webhook management and writes are refused, even if their
contracts appear in operation discovery.

Omit `query.cursor` on the first read. Continue with `page.nextCursor` as the
top-level `cursor`, retaining the path and query filters. Continuations are
bound to that request and are not raw Granola tokens. The vendor uses
`query.page_size`: notes/folders/spaces default to 10 with maximum 30;
transcripts default to 50 with maximum 100. Empty pages can have more data.
No total count is inferred. HTTP 413 when using `include: "transcript"`
requires a new note-detail read without include and paged transcript reads;
the provider sends no hidden fallback requests. Photo download URLs grant
unauthenticated access and are always withheld. Meeting text and sent
credentials cross the same value-safety boundary before selection or paging.

Granola documents 25 requests per 5-second burst and 5 requests/second
sustained, shared across the workspace key's scope. The default per-runtime
admission is 25 calls in a rolling 5-second window with concurrency 2. Other
processes and integrations share the vendor allowance; the local counter
cannot enforce a workspace-wide limit. A 429 returns `rate_limited` and
Retry-After when supplied (otherwise a 5-second hint); calls are not retried
automatically. Requests have a 30-second deadline and 4 MiB response ceiling.
Oversized responses fail without presenting a partial success; inline result
cuts retain the standard `truncated` paths.

For hosted Granola MCP, use a distinct generic `remoteMcp()` connection to
`https://mcp.granola.ai/mcp` with its user OAuth or enterprise-managed
authorization. Granola MCP does not accept workspace API keys or service
accounts. Its natural-language search is not a REST-provider capability.
See [Granola's workspace-key guide](https://docs.granola.ai/help-center/sharing/integrations/granola-api#workspace-api-keys)
and [API overview](https://docs.granola.ai/introduction).

### Migrate a deployment-local Granola API adapter

Replace the local `api("granola", …)` construction with
`granola("granola", { purpose: "Shared workspace meeting notes" })`, retaining
the same encrypted vault, encryption key, connector ID, shared owner and
single-secret `value` field. The provider reuses that credential without
copying it. Existing addresses `granola.granola_api_search`,
`granola.granola_api_details`, and `granola.granola_api_read` remain stable.
Keep existing pool references to `granola`. A differently named or personal
credential field requires the operator to save a workspace key in the shared
slot; do not read out or copy stored secrets through an agent.

Compare local argument contracts before replacing the factory: the maintained
search is operation discovery, details uses an indexed operation, and read
uses a relative path and query. Replace raw `query.cursor` continuations with
the bound top-level `cursor`, and start new pagination sequences after the
upgrade. Responses use `{ status, data, page? }`. Remove local write tools or
natural-language-search assumptions; do not keep duplicate factories with the
same connector ID. If a local adapter used other tool names, update its
callers explicitly. No data migration or downstream write is required.

## API sources and tool inventory

Maintained providers pair reviewed API contracts and indexes with Connecta's
adapters and tools. Sources include upstream OpenAPI,
Google Discovery conversions, reviewed HTML/documentation conversions and
hand-authored endpoint contracts. Tithe.ly and Overflow use endpoint checks
without vendored OpenAPI documents. `remoteMcp()` discovers live server tools
instead.

QuickBooks Online uses a restricted hand-authored Accounting API contract with
manual vendor review; its read hatch cannot execute arbitrary query SQL.

These generated reference catalogs separate named workflows from API tools
and reads from writes. API search/details inspect indexed contracts, including
refused operations. Raw read/write calls accept only reviewed operations within
configured scope and safety rules.

Addresses use your connector ID: Stripe configured as `billing` exposes
`billing.stripe_api_read`. Configuration, credentials and read-only policy affect
availability. Planning Center labels identify required products. Use live
discovery for your deployment's catalog.

<!-- provider-inventory:start -->

<details>
<summary>Breeze ChMS (15 tools)</summary>

[Setup](#breeze-chms). **API source:** [Reviewed HTML/documentation conversion](https://app.breezechms.com/api).

- **Named reads:** `get_account_summary`, `get_person`, `list_attendance`, `list_contributions`, `list_events`, `list_funds`, `list_people`, `list_profile_fields`, `list_tags`.
- **Named writes:** `add_person`, `update_person`.
- **API reads:** `breeze_api_details`, `breeze_api_read`, `breeze_api_search`.
- **API writes:** `breeze_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/breeze).

</details>

<details>
<summary>Google Calendar (14 tools)</summary>

[Setup](#google-calendar). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/calendar/api/v3/reference).

- **Named reads:** `get_event`, `list_calendars`, `list_events`, `query_free_busy`.
- **Named writes:** `create_event`, `delete_event`, `move_event`, `quick_add_event`, `respond_to_event`, `update_event`.
- **API reads:** `calendar_api_details`, `calendar_api_read`, `calendar_api_search`.
- **API writes:** `calendar_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/calendar).

</details>

<details>
<summary>Church Community Builder (20 tools)</summary>

[Setup](#church-community-builder). **API source:** [Upstream OpenAPI](https://docs.pushpay.io/chms-v2/openapi/chms-api-specs.json?download=1).

- **Named reads:** `get_event_attendance`, `get_event`, `get_family`, `get_giving_metrics`, `get_group`, `get_individual`, `get_me`, `list_event_attendees`, `list_events`, `list_families`, `list_group_members`, `list_groups`, `list_individual_groups`, `list_individual_notes`, `list_individuals`, `search_records`.
- **Named writes:** None.
- **API reads:** `ccb_api_details`, `ccb_api_read`, `ccb_api_search`.
- **API writes:** `ccb_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/ccb).

</details>

<details>
<summary>Cloudflare (9 tools)</summary>

[Setup](#cloudflare). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/cloudflare/api-schemas/main/openapi.json). [Supplemental reviewed contract](https://developers.cloudflare.com/analytics/graphql-api/).

- **Named reads:** `graphql_query`, `list_accounts`, `list_zones`, `verify_credential`.
- **Named writes:** None.
- **API reads:** `cloudflare_api_details`, `cloudflare_api_read`, `cloudflare_api_search`.
- **API writes:** `cloudflare_api_upload`, `cloudflare_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/cloudflare).

</details>

<details>
<summary>Google Docs (10 tools)</summary>

[Setup](#google-docs). **API source:** [Google Discovery conversion](https://docs.googleapis.com/$discovery/rest?version=v1).

- **Named reads:** `get_document`.
- **Named writes:** `append_text`, `batch_update_document`, `create_document`, `insert_text`, `replace_all_text`.
- **API reads:** `docs_api_details`, `docs_api_read`, `docs_api_search`.
- **API writes:** `docs_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/docs).

</details>

<details>
<summary>Google Drive (21 tools)</summary>

[Setup](#google-drive). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/drive/api/reference/rest/v3).

- **Named reads:** `get_file_content`, `get_file`, `list_folder_items`, `list_permissions`, `list_shared_drives`, `search_files`.
- **Named writes:** `copy_file`, `create_file`, `create_folder`, `delete_permission`, `move_file`, `restore_file`, `share_file`, `trash_file`, `update_file_content`, `update_file`, `update_permission`.
- **API reads:** `drive_api_details`, `drive_api_read`, `drive_api_search`.
- **API writes:** `drive_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/drive).

</details>

<details>
<summary>Google Forms (10 tools)</summary>

[Setup](#google-forms). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/forms/api/reference/rest).

- **Named reads:** `get_form`, `get_response`, `list_responses`.
- **Named writes:** `batch_update_form`, `create_form`, `update_form_info`.
- **API reads:** `forms_api_details`, `forms_api_read`, `forms_api_search`.
- **API writes:** `forms_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/forms).

</details>

<details>
<summary>GitHub (8 tools)</summary>

[Setup](#github). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json).

- **Named reads:** `list_pull_requests`, `list_scopes`, `search_scoped`.
- **Named writes:** `merge_pull_request`.
- **API reads:** `github_api_details`, `github_api_read`, `github_api_search`.
- **API writes:** `github_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/github).

</details>

<details>
<summary>Gmail (35 tools)</summary>

[Setup](#gmail). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/gmail/api/reference/rest).

- **Named reads:** `get_attachment`, `get_draft`, `get_message`, `get_thread`, `get_vacation`, `list_drafts`, `list_filters`, `list_labels`, `search_threads`.
- **Named writes:** `batch_delete_messages`, `batch_update_message_labels`, `create_draft`, `create_filter`, `create_label`, `delete_draft`, `delete_filter`, `delete_label`, `delete_message`, `delete_thread`, `forward_message`, `restore_message`, `restore_thread`, `send_draft`, `send_message`, `trash_message`, `trash_thread`, `update_draft`, `update_label`, `update_message_labels`, `update_thread_labels`, `update_vacation`.
- **API reads:** `gmail_api_details`, `gmail_api_read`, `gmail_api_search`.
- **API writes:** `gmail_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/gmail).

</details>

<details>
<summary>Granola (3 tools)</summary>

[Setup](#granola). **API source:** [Upstream OpenAPI](https://docs.granola.ai/api-reference/openapi.json).

- **Named reads:** None.
- **Named writes:** None.
- **API reads:** `granola_api_details`, `granola_api_read`, `granola_api_search`.
- **API writes:** None.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/granola).

</details>

<details>
<summary>Intercom (12 tools)</summary>

[Setup](#intercom). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/intercom/Intercom-OpenAPI/main/descriptions/2.18/api.intercom.io.yaml).

- **Named reads:** None.
- **Named writes:** `add_conversation_note`, `assign_conversation`, `close_conversation`, `open_conversation`, `reply_to_conversation`, `snooze_conversation`, `tag_conversation`, `unassign_conversation`, `untag_conversation`.
- **API reads:** `intercom_api_details`, `intercom_api_read`, `intercom_api_search`.
- **API writes:** None.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/intercom).

</details>

<details>
<summary>Google Meet (22 tools)</summary>

[Setup](#google-meet). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/meet/api/reference/rest).

- **Named reads:** `get_conference_record`, `get_participant_session`, `get_participant`, `get_recording`, `get_smart_note`, `get_space`, `get_transcript_entry`, `get_transcript`, `list_conference_records`, `list_participant_sessions`, `list_participants`, `list_recordings`, `list_smart_notes`, `list_transcript_entries`, `list_transcripts`.
- **Named writes:** `create_space`, `end_active_conference`, `update_space`.
- **API reads:** `meet_api_details`, `meet_api_read`, `meet_api_search`.
- **API writes:** `meet_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/meet).

</details>

<details>
<summary>Overflow (17 tools)</summary>

[Setup](#overflow). **API source:** Hand-authored endpoint contracts; [upstream endpoint checks](https://server.stage.overflow.co/api/docs/openapi.json). No vendored OpenAPI document.

- **Named reads:** `get_contribution`, `get_deposit_summary`, `get_deposit`, `get_donor`, `list_campaigns`, `list_chargebacks`, `list_contributions`, `list_deposits`, `list_donors`, `list_locations`, `list_payment_methods`, `list_refunds`, `list_subscriptions`.
- **Named writes:** None.
- **API reads:** `overflow_api_details`, `overflow_api_read`, `overflow_api_search`.
- **API writes:** `overflow_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/overflow).

</details>

<details>
<summary>Google People (Contacts and directory) (22 tools)</summary>

[Setup](#google-people-contacts-and-directory). **API source:** [Google Discovery conversion](https://developers.google.com/people/api/rest).

- **Named reads:** `get_contact_group`, `get_people`, `get_person`, `list_contact_groups`, `list_contacts`, `list_directory`, `list_other_contacts`, `search_contacts`, `search_directory`, `search_other_contacts`.
- **Named writes:** `copy_other_contact`, `create_contact_group`, `create_contact`, `delete_contact_group`, `delete_contact`, `update_contact_group_members`, `update_contact_group`, `update_contact`.
- **API reads:** `people_api_details`, `people_api_read`, `people_api_search`.
- **API writes:** `people_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/people).

</details>

<details>
<summary>Planning Center (27 tools)</summary>

[Setup](#planning-center). **API source:** Composed upstream OpenAPI contracts: [/people/v2](https://developer.planning.center/docs/#/people/2026-06-04), [/services/v2](https://developer.planning.center/docs/#/services/2018-11-01), [/groups/v2](https://developer.planning.center/docs/#/groups/2023-07-10), [/check-ins/v2](https://developer.planning.center/docs/#/check-ins/2025-05-28), [/calendar/v2](https://developer.planning.center/docs/#/calendar/2026-06-22), [/registrations/v2](https://developer.planning.center/docs/#/registrations/2025-05-01), [/giving/v2](https://developer.planning.center/docs/#/giving/2019-10-18), [/publishing/v2](https://developer.planning.center/docs/#/publishing/2024-03-25), [/webhooks/v2](https://developer.planning.center/docs/#/webhooks/2022-10-20), [/api/v2](https://developer.planning.center/docs/#/api/2026-09-24).

- **Named reads:** `get_me`, `get_person`, `get_plan` (services enabled), `list_donations` (giving enabled), `list_funds` (giving enabled), `list_group_memberships` (groups enabled), `list_groups` (groups enabled), `list_person_field_data`, `list_person_notes`, `list_person_schedules` (services enabled), `list_plans` (services enabled), `list_service_types` (services enabled), `list_teams` (services enabled), `list_workflow_cards`, `list_workflows`, `search_people`.
- **Named writes:** `add_group_member` (groups enabled), `add_person_note`, `add_workflow_card`, `apply_workflow_card_action`, `create_person`, `schedule_plan_person` (services enabled), `update_person`.
- **API reads:** `pco_api_details`, `pco_api_read`, `pco_api_search`.
- **API writes:** `pco_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/planning-center).

</details>

<details>
<summary>QuickBooks Online (11 tools)</summary>

[Setup](#quickbooks-online). **API source:** Hand-authored endpoint contracts. No vendored OpenAPI document.

- **Named reads:** `get_company_info`, `get_record`, `get_report`, `search_records`.
- **Named writes:** `create_customer`, `create_invoice`, `update_customer`, `update_unsent_invoice`.
- **API reads:** `quickbooks_api_details`, `quickbooks_api_read`, `quickbooks_api_search`.
- **API writes:** None.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/quickbooks).

</details>

<details>
<summary>Google Sheets (13 tools)</summary>

[Setup](#google-sheets). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/sheets/api/reference/rest).

- **Named reads:** `get_spreadsheet`, `get_values`.
- **Named writes:** `add_sheet`, `append_values`, `batch_update_spreadsheet`, `batch_update_values`, `clear_values`, `create_spreadsheet`, `update_values`.
- **API reads:** `sheets_api_details`, `sheets_api_read`, `sheets_api_search`.
- **API writes:** `sheets_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/sheets).

</details>

<details>
<summary>Google Slides (19 tools)</summary>

[Setup](#google-slides). **API source:** [Google Discovery conversion](https://developers.google.com/workspace/slides/api/reference/rest).

- **Named reads:** `get_page`, `get_presentation`, `get_slide_thumbnail`, `list_comments`, `list_layouts`.
- **Named writes:** `batch_update_presentation`, `create_comment_reply`, `create_comment`, `create_presentation`, `create_slide`, `delete_comment_reply`, `delete_comment`, `replace_all_text`, `update_comment_post`, `update_comment_thread`.
- **API reads:** `slides_api_details`, `slides_api_read`, `slides_api_search`.
- **API writes:** `slides_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/slides).

</details>

<details>
<summary>Stripe (6 tools)</summary>

[Setup](#stripe). **API source:** [Upstream OpenAPI](https://raw.githubusercontent.com/stripe/openapi/master/latest/openapi.spec3.json).

- **Named reads:** `get_balance_summary`, `get_stripe_account_info`.
- **Named writes:** None.
- **API reads:** `stripe_api_details`, `stripe_api_read`, `stripe_api_search`.
- **API writes:** `stripe_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/stripe).

</details>

<details>
<summary>Tithe.ly (11 tools)</summary>

[Setup](#tithely). **API source:** Hand-authored endpoint contracts; [upstream endpoint checks](https://docs.tithe.ly/reference/). No vendored OpenAPI document.

- **Named reads:** `get_charge`, `get_recurring_charge`, `list_accounts`, `list_charges`, `list_organizations`, `list_payment_methods`, `list_recurring_charges`.
- **Named writes:** None.
- **API reads:** `tithely_api_details`, `tithely_api_read`, `tithely_api_search`.
- **API writes:** `tithely_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/tithely).

</details>

<details>
<summary>Vercel (12 tools)</summary>

[Setup](#vercel). **API source:** [Upstream OpenAPI](https://openapi.vercel.sh/).

- **Named reads:** `get_deployment_build_logs`, `get_runtime_logs`, `list_project_env_vars`, `list_projects`, `list_teams`.
- **Named writes:** `update_project_env_var`, `upsert_project_env_var`.
- **API reads:** `vercel_api_details`, `vercel_api_read`, `vercel_api_search`.
- **API writes:** `vercel_api_upload`, `vercel_api_write`.

**Contributor evidence (optional):** [contracts, adapters and review](https://github.com/zackbart/connecta/tree/main/src/providers/vercel).

</details>

<!-- provider-inventory:end -->

## Field selection with `fields`

Every maintained read that projects a result takes an optional `fields`
argument: up to 50 dot paths, each 1 to 200 characters, that narrow the
returned data. Selection runs after value safety and privacy filtering, so it
can only remove values. `a.b` and `a[].b` are equivalent; a list on the way is
narrowed item by item.

Where paths start, the anchor, depends on the tool and is stated in each
`fields` schema description with one valid example:

| Tool                                       | Paths start at                     | Example                                      |
| ------------------------------------------ | ---------------------------------- | -------------------------------------------- |
| A named read (`get_*` and similar)         | The result                         | `["id"]`, `["owner.name"]`                   |
| A named list or search (`{ items, page }`) | Each item in `items`               | `["id"]`, not `["items.id"]`                 |
| `*_api_read` and `*_api_write`             | The vendor response body in `data` | `["projects.name"]`, not `["data.projects"]` |

A hatch body that is a list is narrowed item by item, so its paths start at
each item. An enveloping vendor nests records under a root, such as
`{ "projects": [...] }`; select `projects.name`, not `name`. Copy hatch paths
from the operation's `*_api_details` `response.fields`, which are already in
these coordinates. Paging, cut and recovery metadata (`page`, `truncated`)
remain outside the selection where a tool says so.

**Refused before dispatch.** A path outside the declared contract returns
`invalid_args` before any request. Each finding names the entry position
(`/fields/1`), the segment where the path left the contract and the properties
declared there, never the submitted path:

- Named tools check the first segment against the properties their published
  output schema declares for the result or item. Deeper segments follow JSON
  Schema's default: an object is closed only where the schema says
  `additionalProperties: false`, and only such an object refuses an undeclared
  property. Paths through other objects, open values such as GitHub
  `search_scoped` rows' `item`, and paths past a scalar are accepted. An absent
  object property is omitted. A path that runs past a scalar keeps that scalar.
- Hatch reads and writes check the first segment against the operation's
  declared response roots. An operation that declares no response properties
  refuses `fields`. The pinned index does not establish whether deeper levels
  are complete, so deeper segments are not refused.

**Declared but absent is not an error.** Optional values, empty lists and
values that value safety or privacy filtering removed are ordinary. A declared
property absent from the current response is omitted from the selection.

**Hatch miss warnings.** A hatch answer adds `warnings: string[]` when a
`fields` entry matched nothing anywhere in a nonempty response. Each warning
names the entry position, the segment where matching stopped and the
properties the operation's contract declares there, for example
`fields/1 matched nothing after filtering, at segment 2; declared there: id,
name.` Filtering means value safety and privacy filtering. The list stops at
160 characters with a count of the rest, and a later miss stopping at the same
place says `same as fields/1`. Where the contract declares none, such as inside
an open map, it says so. A warning never lists
the response's own keys, which in an open map such as `metadata` are data, and
never repeats the submitted path. A path that matched in any listed item, a
path that runs past a scalar (selection keeps the scalar), and any path of an
empty body (`null`, `[]` or `{}`) produce no warning. Warnings are bounded: each
is at most 512 characters, at most 10 are kept within 4,096 characters
together, reviewed vendor warnings included, and a final entry counts the rest
(`3 more warnings omitted.`). Treat a warning as a repair hint for the next
call, not as a failure.

## API operation discovery and boundaries

Standard API operation search accepts resource nouns, actions and conversational
phrasing. A leading create/add/update/edit/make/set/apply/change/rename/send/delete/remove/cancel/stop
with an object prefers reviewed writes and keeps later read words as nouns, as in
`update list` or `update subscription status`. Make, set, apply, change, edit and
rename use update synonyms. Otherwise, read words anywhere prefer reviewed reads,
including after refund/charge/issue/process. The requested verb or a synonym in
an operation's summary, id or path sorts next, followed by resource focus.
A refused operation with a matching verb shares the intent tier when it covers
more query nouns than any admitted operation matching that verb and intent.
Its original indexed `summary` stays separate from the reviewed `refusal`, and
it omits the read/write hatch pointer; a named alternative can still be shown.
Search keeps up to 512 UTF-16 units of refusal text and marks any cut reason as
`operations[i].refusal` in `truncated`. Details supplies complete refusal text,
in 32 KiB pages/chunks when necessary. The summary has its separate 300-unit
search budget; ranking uses the indexed language, not attached refusal prose.

Use `_api_details` with the indexed method and path when a refused method lies
outside the call tool's schema. For example, `forms_api_details` explains
`DELETE /forms/{formId}/watches/{watchId}` even though DELETE remains absent
from the Forms write schema. GitHub
`PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge` also remains outside its raw
write schema; inspect its refusal and named alternative through details. All such calls
remain refused before authentication or downstream I/O.

Partial lexical matches are included even when other operations match every
term. Short function words and id-shaped tokens do not count toward noun
coverage. For action/read queries, an operation must cover every content noun in
its text, or match a noun in its path or operation id while covering at least
half the nouns. Field-only matches need half-noun coverage across the text and
declared field names. Verb-less noun phrases keep their broader rule: any noun
in the path/id, or every noun in the text. Framing-only queries return no matches.

A noun phrase first prefers fuller noun coverage and an exact summary phrase
prefix, then an exact terminal
resource (its last literal segment matches the last noun or the complete
compound phrase). An authored read whose
summary/id covers every noun shares the terminal-resource tier when an exact
terminal resource exists and its
description begins with a read action; the action word does not supply resource
noun coverage. When both terminal
resources match, reviewed reads precede writes and refusals. Path depth with a
one-segment authored-tool preference, exact resource nouns and authored tools
break remaining ties. A pointer to another hatch receives no authored preference.
Literal namespaces on either side of a version segment count as resource nouns;
version markers and parameters do not. A single noun, or a leading
`list` with only one exact resource noun plus modifiers, prefers the root
collection before nested routes. Other `list` phrases prefer an authored tool
whose summary/id covers every noun. Lexical relevance and stable index order
resolve remaining ties; field-only matches follow all primary matches.
For example, search a configured `crm` connection's API index for `person`,
then follow `page.nextCursor` to reach operations beyond the leading profile
results. Responses contain at most eight compact hits within 16 KiB; fetch
operation details separately and keep the same query when continuing.

Operation details return the request contract and, for an operation that is
not refused and declares success-response properties, a `response` section.
Write `fields` filters and reductions from it without a sampling read:

- `anchor` is `data` when paths start at the read result's `data`, or `data[]`
  when the body is a list and each path applies to every item.
- `fields` lists the declared paths a read can select, already in the read and
  write tools' `fields` coordinates; pass them to `fields` unchanged. If `anchor` is `data[]` and `response.fields`
  contains `id`, use `fields: ["id"]`. Use `fields: ["data[].id"]` when the
  vendor body itself has a declared `data` list.
- `withheld` is a best-effort, incomplete hint: the listed paths whose
  non-null values value safety always withholds or redacts, by a reviewed
  redaction path, a credential name, the deployment's sensitive-field choice
  or a closed projection. A rule that can leave some value unchanged is never
  a hint. Examples are URL sanitizing, reduction to an origin, which returns a
  bare origin unchanged, redaction by a key, type or label, and a credential
  suffix rule that scrubs only strings. A container above a hinted path is
  not hinted either. Every hinted path also appears in `fields`.
- `omitted` counts declared paths not listed.

**`response` promises no readability.** Value safety runs on every read. A
value at any listed path, hinted or not, may still be withheld or redacted at
read time. An unlisted path may be too, so never treat it as safe. Many rules
depend on the values a vendor returns, which no index knows in advance:

- An expanded or polymorphic object is redacted by its type: for example, a
  Stripe event's `data` or a Checkout Session's expanded `payment_intent`
  loses a payment intent's `client_secret`.
- An opaque container is redacted by its contents: Google Docs
  `inlineObjects` loses image `contentUri` capabilities, and Vercel drain
  `headers`, deployment `env` and `protectionBypass` keys are withheld.
- A labelled or typed record is redacted by its label or type.
- URLs carrying credentials are sanitized. QuickBooks replaces every http(s)
  URL in a returned string, including ordinary text such as a Customer
  `DisplayName` or `CompanyName`, with `[redacted]`.
- A value echoing a secret the request sent is redacted.

Paths list shallowest first, in index order, up to 100 paths and 4,096
characters of path JSON, the hint included; a path over 200 characters is
never listed. The pinned index carries names only, never response types or
example values. Only the first page of a whole-operation answer carries
`response`; `param` answers and continuation pages omit it. An operation
without declared response properties has no `response`, and its reads refuse
`fields`.

Maintained REST hatches validate path parameters against their pinned contracts
before dispatch. Integer ids use canonical ASCII decimal notation within the
safe-integer range and obey the operation's declared bounds; for example,
`/individuals/42` is valid for an unbounded integer id while `/individuals/01`
is refused.

Stripe, Cloudflare and Vercel accept non-JSON success bodies only for reviewed
operation/media pairs from their pins. Cloudflare also preserves three raw Worker
content downloads with any non-JSON media. R2/KV object downloads use the full
JSON value-safety boundary for application/json and +json replies; other stored
media return bounded bytes with sent-secret checks. An unexpected HTML or text answer to a
JSON write reports an unknown outcome after one send; check the target before
repeating the write. Documented PDFs, text exports and streaming formats retain
their reviewed handling.

Vercel project-environment partial replies withhold failure prose before `fields`
selection. Named upsert partial-write reports identify the sent key and reviewed
failure codes, with reconciliation guidance; safe created and failed entries are retained, and submitted env values are private
write-only inputs on both named tools and raw env writes. Shared-env POST, PATCH
and DELETE failure prose is withheld too.

Overflow refund initiation accepts an `application/json` string or a bounded
`text/plain` acknowledgement, a narrow NestJS compatibility exception. Empty 2xx
refund acknowledgements also succeed. Nonempty HTML, binary, other media and
JSON-object replies fail with an unknown outcome after one dispatch;
check whether the refund took effect before repeating it.

## Planning Center

`planningCenter()` connects one organization's reviewed product APIs.

```ts
import { planningCenter } from "@zackbart/connecta/providers/planning-center";

const crm = planningCenter("crm", {
  purpose: "Staff follow-up, groups and service planning",
  excludeApps: ["giving"],
});
```

**Credential.** Create a Personal Access Token in Planning Center's API
applications dashboard as a user whose product permissions match this
connection's purpose. Enter its Application ID and Secret in the operator UI.
The credential test reads `/people/v2/me` with the organization included.
A missing or malformed pair is refused before transport. Personal auth ownership
is available with `authScope: "personal"`; agents use shared credentials.

**Options and boundaries.** `readOnly: true` lists as not callable and refuses writes.
`defaultPageSize` sets the named lists' default limit (25 normally, at most 100).
`userAgent` identifies the deployment and a contact; a nonempty single line is
required. `baseUrl` is an HTTPS proxy override, or HTTP on loopback for tests.
The connector supplies each product's reviewed `X-PCO-API-Version`; tool calls
cannot override it.

`excludeApps` removes product endpoints and named tools. People cannot be
excluded because its identities join other products and its me endpoint tests
the token. While any product is excluded, People lists/results/rules/conditions
are also refused by path or include: a saved list can query another product.
Webhook event/delivery payloads and changes to existing subscriptions are
refused because their ids do not name a product. A new subscription must name
a reachable product's event. Paths must be literal while exclusions apply:
no traversal, ambiguous separators, whitespace or encoded delimiters. Checks
run before credentials and again on the exact URL to fetch.

Exclusion controls live API access. It cannot identify information staff or
automations copied into reachable notes, workflows, forms or custom fields.
For a hard product boundary, use a PAT belonging to a user with No Access in
that product. No tool argument or nominal `sensitiveFields` option returns
stored credentials. Signing secrets, organization secrets, private calendar
codes, private file destinations and opaque webhook payload/header fields
stay withheld in named and hatch replies, including included resources.

**Vendor prerequisites.** The organization must subscribe to each product it
uses, and the PAT's user needs that product's permissions. Permissions are
per user and product; organization administrator status does not grant every
product. File uploads use a separate host this connector does not reach.

**Limits.** Planning Center meters 100 requests per 20 seconds per user,
shared with every integration using that user's tokens. The default per-runtime
admission budget is 100 calls per 20 seconds, concurrency five; `callAdmission`
can narrow or split it when connections share a user. Isolates and other
integrations share no local counter, so this is an approximation. `get_plan`
issues three bounded reads. A response is capped at 8 MiB; named lists request
at most 100 rows. Search answers have at most eight hits and 16 KiB of tool
JSON; details have 32 KiB with explicit continuation for larger contracts.
Named lists use signed cursors over the vendor offset; paged hatch reads return
`page.nextCursor` for the `offset` query parameter. Keep the other query and
field arguments unchanged when continuing a hatch read.

Named lists and paged hatch reads expose `page.total` only when Planning Center
supplies a nonnegative safe integer in `meta.total_count`. This is the vendor's
count for the requested collection and vendor filters, across all pages;
`meta.count` describes one vendor page. For example, a filtered collection can
report `page.total: 57` while this reply emits two items. Local filtering,
projection and size truncation can reduce the items shown without changing the
vendor total. Missing, malformed or oversized optional totals are omitted.
`page.hasMore` and signed continuation still follow `meta.next.offset`, never
the total, item count, offset or limit.

Excluded products' unavailable named tools are omitted from authored and
generated guide sections and from hatch search/details suggestions. For example,
excluding Services removes `list_plans` suggestions while retaining People
identity tools. The indexed vendor contract remains inspectable; exclusion
still refuses those operations before dispatch. Changing the credential owner
or original filters invalidates a continuation; totals add no new cursor scope.

## Stripe

`stripe()` connects one Stripe account in one mode through the pinned REST API.

```ts
import { stripe } from "@zackbart/connecta/providers/stripe";

const billing = stripe("billing", {
  purpose: "Payment investigations and reconciliation",
  auth: { type: "apiKey" },
  mode: "sandbox",
  readOnly: true,
});
```

**Credential.** Enter one secret (`sk_test_…`/`sk_live_…`) or restricted
(`rk_test_…`/`rk_live_…`) key in this connection in the operator UI. Prefer a
restricted key with only the required permissions. The key prefix must match
the declared mode; publishable and organization keys are refused. The Test
action reads the account. If account-read permission is absent, the test can
still establish that the key was accepted. Stored keys never reach agents.

**Options.** `mode` is required: `"sandbox"` or `"production"`.
`connectedAccount: "acct_example"` binds every call to that Connect account
using Stripe-Account on v1 and Stripe-Context on v2. `readOnly: true`
[makes this connection read-only](./auth.md#writable-and-read-only-endpoints):
write calls are refused on every endpoint, native tool listings omit writes,
and search and describe expose them as `callable: false`. `authScope: "personal"`
partitions stored credentials by admitted owner instead of sharing a grant.
`maxResultBytes` narrows this connector's inline result budget. There is no
separate optional sensitive-field set: reviewed secret withholding applies to
every result, and `fields` only reduces the remaining data. No tool argument
widens that boundary.

**Vendor prerequisites.** The key must have permission for each API operation
the workflow needs. Hosted MCP is a separate generic connection; follow
[Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers).

**Limits.** The index is pinned to Stripe-Version `2026-09-30.endive`.
Responses are bounded to 8 MiB and request reads to 60 seconds. Default
admission is 100 calls/second and 8 concurrent calls in production, or
25 calls/second and 4 concurrent calls in sandbox; Stripe can apply stricter
endpoint limits. Stripe v1 lists normally default to 10 and cap at 100;
the hatch keeps the pinned operation's vendor query parameters. Files can be
read as quote PDFs from the confined files origin; multipart uploads and
the meter-event stream are refused. POST writes take an optional
`idempotencyKey` (up to 255 characters), generating and returning one when
omitted; DELETE and the invoice-preview read send no key.

**Paging example.** A first read can set a raw record-id anchor in
`query.starting_after` or `query.ending_before`. To continue, pass the signed
`page.nextCursor` as the top-level `cursor`, keeping the path, filters and
`fields` unchanged. Omit both raw anchors on continuation. Do not combine
directions. Search and v2 lists also continue through `cursor`; their raw
vendor page tokens are not accepted there.
If a v2 next-page URL adds omitted parameters, the fetched data remains
available with `page.hasMore: true` but no `nextCursor`. It is incomplete;
repeat with explicit parameters or narrow the request to continue safely.

```ts
const first = await connecta.call("billing.stripe_api_read", {
  path: "/v1/charges",
  query: { customer: "cus_example", starting_after: "ch_example", limit: 20 },
  fields: ["data.id", "data.amount"],
});
if (first.data.page?.hasMore) {
  const next = await connecta.call("billing.stripe_api_read", {
    path: "/v1/charges",
    query: { customer: "cus_example", limit: 20 },
    fields: ["data.id", "data.amount"],
    cursor: first.data.page.nextCursor,
  });
}
```

## Breeze ChMS

`breeze()` connects one church's Breeze account through its API.

```ts
import { breeze } from "@zackbart/connecta/providers/breeze";

const church = breeze("church", {
  purpose: "Attendance and giving reports",
  subdomain: "church",
});
```

**Credential.** Enter the church's API key from **Extensions → API** on the
connection in the operator UI. The Test action reads the account summary and
checks its reported subdomain. The key has no scopes: it reaches the whole
account, giving included. It is sent only to the configured church hostname.

**Options.** `subdomain` is one hostname label before `.breezechms.com`, never
a URL. `readOnly: true` lists as not callable and refuses writes on every endpoint, including
writes that Breeze sends as GET requests. `defaultPageSize` sets paged-list
sizes from 1 to 1,000 (default 100). `list_events` separately defaults to 100
and caps at 1,000 without a continuation. `authScope` selects shared or
personal credential ownership. `callAdmission` sets a per-runtime budget;
none is declared by default because Breeze publishes no rate limit.

There is no `sensitiveFields` option: profile detail maps contain church-specific
field ids, and this provider declares no configurable sensitive set. Select
only needed fields and reduce personal records in code. Calendar feed addresses
and embed keys are always removed from every result.

**Vendor prerequisites.** An administrator must enable/access Extensions → API
and supply the account-wide key. Giving, funds and pledges use archival routes
that are no longer in Breeze's public reference; verify the church still
supports them before depending on those workflows.

**Limits.** Requests stay below the church's `/api` path. Responses are bounded
to 8 MiB and standard hatch successes must be JSON. People page by offset;
other paged named lists window a bounded vendor response locally. Events and
account logs have vendor caps; narrow date ranges when a reply fills its limit.

## Overflow

`overflow()` connects one nonprofit's Overflow v3 API, with an explicit
production or staging environment.

```ts
import { overflow } from "@zackbart/connecta/providers/overflow";

const giving = overflow("giving", {
  purpose: "Giving reports and donor care for the nonprofit",
  environment: "staging",
});
```

**Authentication.** An operator saves the environment's `clientId` and `apiKey`
on this connection. They are sent as `x-client-id` and `x-api-key`; neither
identifies which environment it belongs to. Staging and production credentials
are separate. The credential test reads one location with the candidate pair;
`/health` is not an authenticated credential test.

**Options.** `environment` is required, with no default. `defaultPageSize`
controls numbered named lists (default 25, maximum 100). `readOnly` refuses
all writes. `authScope` selects shared or personal credential ownership.
`instructions` appends nonprofit conventions. `baseUrl` is an optional proxy
or test origin; Connecta appends `/api/v3`. `maxResultBytes` limits inline
results, and `callAdmission` replaces the default policy.

Named reads retain lean projections; `get_donor` is the full-contact lookup.
There is no configurable sensitive-field set. The indexed hatch returns other
nonsecret vendor fields and `fields` only narrows them. Webhook signing secrets
are always removed, including bare, wrapped and list responses.

**Prerequisites.** Obtain API credentials from Overflow for the intended
nonprofit and environment. A donor-account-owned profile cannot be edited
through this API even when the credentials can read it. Resolve donor,
payment-method, campaign and location ids before authorizing money writes.

**Limits.** Overflow documents 120 requests per minute per API client. The
default admission policy approximates it per runtime with a rolling 60-second
budget, concurrency four and a bounded queue. Other integrations and runtimes
share the vendor allowance without sharing this local counter. The connection
reads at most 4 MiB per response. Named lists use opaque cursors; keep the same
limit when continuing a numbered list. A vendor-stated exact count appears as
`page.total`; no count is synthesized when it is absent. Payment methods are
windowed locally from one bounded response. The webhook-log hatch accepts at
most 50 rows and returns its native continuation inside a signed cursor.

## Tithe.ly

`tithely()` connects one Tithe.ly giving account through its v1 REST API.

```ts
import { tithely } from "@zackbart/connecta/providers/tithely";

const giving = tithely("giving", {
  purpose: "Weekly giving reports for the finance team",
  environment: "live",
});
```

**Credential.** Each connection has one operator-managed key pair: the public
key (`pub_…`, sent as the HTTP Basic user name) and the private key (`pri_…`,
the password). Enter both on the connection in the operator UI; the Test action
reads one organization to prove the pair. A missing, swapped, or malformed pair
is refused before any request leaves. Keys never reach agents.

**Options.**

- `environment` is required: `"live"` (tithe.ly) or `"test"`
  (tithelydev.com). Keys are issued per environment and nothing in a key says
  which, so a key pair used against the other environment fails every call
  with `auth_required`. Connecta does not guess.
- `sensitiveFields` defaults to `"drop"`, which removes an organization's
  payout `bank` (bank name and account last four) and `legal` contact (name
  and date of birth), by field name at any depth, from every result:
  named reads, `tithely_api_read` and `tithely_api_write` replies. `"return"`
  lets the hatch return them; the named reads never include them. The names
  are exported as `TITHELY_SENSITIVE_FIELDS`. No tool argument changes this.
- `readOnly: true` serves only reads on every endpoint, so refunds, charges,
  recurring gifts, payment methods, and accounts cannot change.
- `defaultPageSize` sets the list tools' default page, 1 to 99 (default 25).
- `baseUrl` replaces the environment's endpoint for a proxy or test double;
  it must be https, or http on loopback.
- `callAdmission` sets a per-runtime call budget. Tithe.ly publishes no rate
  limit, so none is declared by default; set one if the account has a limit
  you know.

**Vendor prerequisites.** Tithe.ly issues API keys on request: email
support@tithe.ly with the church or organization and what you are building,
and Tithe.ly sends a link to generate the key pair. Live and test are separate
accounts with separate key pairs.

**Limits.** Only API v1 is reachable; Tithe.ly's undocumented v2 is not. Card
and bank tokens for one-time charges and new payment methods come only from
Tithely.js in a donor's browser. A response is read up to 4 MiB.

## Vercel

```ts
import { vercel } from "@zackbart/connecta/providers/vercel";

vercel("hosting", {
  purpose: "Projects and deployments for the assistant",
  auth: { type: "token" },
  teamId: "team_example",
});
```

Add the access token from Vercel Account Settings → Tokens in the connection's
operator UI. Choose the account/team and expiry the deployment needs. It is
stored encrypted; it is sent only to api.vercel.com, or a configured baseUrl proxy.
`authScope: "personal"` selects per-owner credentials; the default is shared.
The legacy hosted selector is unsupported; connect hosted MCP with generic
`remoteMcp()` as described in [Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers).

Without `pin`, `teamId` is a routing default, not a tenant restriction. On operations accepting
team selectors, an explicit `teamId` or `slug` overrides it. For personal scope, set `teamId: null` and omit `slug`. All named tools, hatch calls and uploads
use the same routing. For example, a `hosting` call with
`query: { slug: "studio" }` targets that team; it is not forced into team_example.
Vercel token permissions enforce access. Set a suitably scoped token when access
must be restricted. Signed paging binds the resolved selectors, so reuse the
same team, path, filters and fields when passing `page.nextCursor` in
`query[page.param]`. Team path ids remain vendor identifiers, not a deployment pin.

Set `pin: { teamId: "team_example" }` to confine this connection to one Vercel
team independently of the token's permissions. If `teamId` is also configured,
it must match the pin. The pin requires a canonical `team_…` id, not a slug.
It applies to named tools, bounded logs, uploads and all hatch requests. Explicit
foreign ids, personal/null scope, duplicate/ambiguous selectors and encoded path
spellings are refused. A supplied `slug` is checked against the pinned team's
current id and slug; ordinary project, environment and flag slugs keep their
documented meaning. Token permissions can restrict access further.

Pinned calls make at most eight additional sequential ownership reads, charged
to the same call-admission budget before each request. No ownership result is
cached between calls or credential owners. Project and deployment references,
including every target in supported multi-project inputs, must prove ownership;
missing or malformed ownership refuses the affected request. For example, a
domain move to another project checks both projects before sending the write.
Unprovable global/account operations, organizations, cross-team grants and project
transfers are unavailable. The pinned `list_teams` returns one terminal item,
and the credential probe reads that team. No user/account read is an exception.
Pinned hatch search and details mark these unavailable operations as refused;
the usage guide's refusal count includes the configured team boundary.
Signed continuations bind the pin policy as well as the credential owner and
existing call scope; changing the pin or adding/removing it requires a new first
page. Writes still have one physical attempt after successful preflights.

`readOnly: true` refuses every write. `baseUrl` is only for an explicitly trusted
proxy or test double. Set `callAdmission` for downstream endpoint limits and
`maxResultBytes` for inline output sizing. Permanent credentials and environment
values cannot be returned; there is no option to widen this boundary. The token
must have the permissions and Vercel plan required by the selected endpoint.

Team and project lists default to 20 and allow 100 rows. Build logs default to 200 and allow
2,000 events; runtime logs default to 200 and allow 1,000 rows over 1–20 seconds.
Log prefixes stop at 1 MiB; each projected text field stops at 4,000 characters.
Uploads accept at most 8 MiB of explicit bytes. Regular response bodies stop at
8 MiB and calls at 60 seconds. JSON-only operations reject unexpected HTML/text
acknowledgements; check the target after an unknown write outcome before repeating.

A numeric hatch `query.until` can set the initial upper time boundary on timestamp
lists. Subsequent pages use signed `page.nextCursor` in that same parameter.
Named `list_teams` and `list_projects` use only their top-level `cursor` for continuation.

## GitHub

```ts
import { github } from "@zackbart/connecta/providers/github";

const source = github("source", {
  purpose: "Repository issue triage and release work",
  app: { appId: env.GITHUB_APP_ID },
  scopes: [{ org: "alice", access: "read-write" }],
});
```

Create a GitHub App with repository Metadata permission and install it on each
configured owner. Omit privateKey to populate the connector's encrypted privateKey
vault field, or supply app.privateKey from an environment secret. No per-user
OAuth is supported. Installation tokens remain in bounded memory and refresh
before expiry; key rotation partitions caches by key fingerprint.

Each scope names an organization or an exact owner/repository and explicit
read or read-write access. Exact repository grants can narrow their organization
grant. Org grants require an organization installation with All repositories,
including future repositories. Exact grants can use selected-repository installs.
A grant binds repository IDs for the provider instance; reconfigure after reviewing
a replacement repository or installation. Set `readOnly: true` on this GitHub
connection to refuse its writes on every endpoint. For endpoint and pool policy,
see [Writable and read-only endpoints](./auth.md#writable-and-read-only-endpoints). Only deployment code can grant workflows:"write", and only on a
read-write scope. A merge requires this explicit grant because GitHub's head-SHA
guard does not bind a concurrent base retarget.

Enable only vendor permissions needed by the workflows: Metadata read for
repository lookup; Issues read for issues/comments/labels; Pull requests read
for PRs/reviews/review comments/changed files/PR commits; Contents read for
repository commits/comparisons/contents/releases; Actions read for workflows,
runs and jobs; Checks read for check runs, suites and annotations; Commit statuses
read for commit statuses. Release writes require Contents write. The guarded merge retains
Contents, Pull requests and Workflows write. Code search retains Contents read
and GitHub's own search restrictions. Each operation token is narrowed to its
reviewed permission and repository IDs; an org grant does not permit org admin.
A resource 403 that carries no rate-limit header is `provider_permission_denied`, with
no credential handoff, naming the repository and the permission the endpoint accepts.
It establishes the refusal, not its cause: a missing permission is likely, but a policy,
an unmarked secondary rate limit or a lockout gives the same answer, so its message
ends with credential checks for when every call is refused. A refused token mint is a
permission gap only when GitHub's installation record lacks the requested permission;
otherwise a 422 is a neutral `connector_call_failed` and a 403 stays
`provider_permission_denied` with its causes open. A 401, an unusable key or a 403 on
the App's own installation list is `auth_required`.

The four github_api tools cover a pinned operation index with a bounded reviewed
repository read and release-write allowlist. All other operations are refused.
Use search_scoped for account data search and merge_pull_request for merges; the
corresponding raw routes are refused. list_pull_requests lists one configured
repository's pull requests by state (open, closed or all) with the repository's
Pull requests read permission; search terms stay literal words, so a state filter
belongs there rather than in an is:open qualifier. Native tools present these same
operations and enforcement. Each named list defaults to 30 items, maximum 100. Search
continuation visits one partition page per call, at most twenty partitions and
ten vendor pages per partition; incomplete_results preserves capped/incomplete
searches. Cursors bind the configured grants, arguments, limit and deployment storage.
Keep the same limit with a cursor. Omission uses 30 and is accepted for a cursor
issued with limit 30; other limits must be repeated. Mismatches name the expected limit.

The transport reads at most 4 MiB per response. Inline UTF-8 file text and patch
values are redacted before a 32,768-character cut, with dot paths in truncated.
File contents retain base64 encoding; the character bound applies after decoding.
Use `/repos/alice/widget/contents/src/index.ts` for a nested file and
`/repos/alice/widget/contents` for the root directory. Contents paths must be
canonical relative paths, without dot/empty segments, backslashes or encoded
traversal. Encode branch-name slashes as `%2F` in `commits/{ref}`, its check and
status reads, and `compare/{basehead}`. Owner-prefixed object refs and cross-repository compares are
refused before authentication. PR-list head filters require `login:branch`, for
example `head:"alice:feature/x"`; they filter the selected repository's PRs.
Bare head branches are refused because GitHub silently ignores them. The base
filter stays a branch name. Configured App private keys are withheld from echoed content.
Identifiers remain beside cut patches. Raw diffs, binary files, log downloads,
archives, uploads and secret/admin operations are unavailable. Download URLs and
credentials remain withheld. fields narrows safe output and does not reduce the
bytes the vendor sends. Directory listings and search also have vendor caps;
missing content/patches do not establish completeness.

## Cloudflare

`cloudflare()` connects the reviewed v4 API with an operator-managed credential.

```ts
import { cloudflare } from "@zackbart/connecta/providers/cloudflare";

const edge = cloudflare("edge", {
  purpose: "Domain DNS, Workers and storage administration",
  auth: { type: "apiToken" },
  pin: { accountIds: ["0123456789abcdef0123456789abcdef"] },
});
```

**Credential.** Prefer a scoped user or account API token with only the required
permissions and resources. Enter it in the operator UI. Verification first tests
the user-token endpoint. If Connecta maps the failure to `auth_required` and can
resolve an account from `accountId` or a single entry in `pin.accountIds`, it
tries the account-token endpoint. A legacy
`auth: { type: "globalApiKey" }` uses the key owner's email and API key fields;
it requires `pin` unless `unpinned: true` explicitly accepts the whole estate.
R2 accepts API tokens only. `authScope: "personal"` partitions human credentials;
agents use the shared credential.

**Options and boundaries.** `pin.accountIds` includes zones owned by those
accounts; `pin.zoneIds` admits those zones directly. Every call checks its named
account/zone ids, and scoped lists filter their results. Unscoped operations
are refused except reviewed public and identity/list routes. `accountId` and
`zoneId` fill existing path placeholders and do not impose a boundary; use `pin`
for that. Account pins may spend an extra zone-ownership read. A zone path
segment and every GraphQL `zoneTag`, `zoneTag_in` or `accountTag` value the
selected operation resolves, including variable defaults, block strings and a
single `zoneTag_in` string, must be a 32-character hexadecimal id. Anything
else, such as a domain name, fails `invalid_args` before any request, pinned or
not, without repeating the value.
`readOnly: true` lists as not callable and refuses writes. No argument or sensitive-data option returns secrets;
credential values and private destinations remain unavailable. `baseUrl` is an
HTTPS proxy override (HTTP is allowed on loopback for tests).

**Vendor prerequisites.** Grant the token the required DNS, Workers, KV, R2 or
Analytics permissions for the pinned resources. Connector pins narrow the token;
they grant no additional Cloudflare permission. Global API Keys cannot change
user settings or memberships through this connector.

**Limits.** Cloudflare's global limit is 1,200 requests per five minutes per
user across the dashboard and all tokens. Connecta approximates that window
per runtime and defaults to six simultaneous requests (`maxConcurrency`). Zone
ownership checks are capped at three per call and 60 per five minutes per
connection. Responses are bounded to 8 MiB and calls to 60 seconds. Named
account/zone lists default to 20 rows, accept `limit` from 5 to 50, and return
signed `cursor` continuations. Hatch limits retain each operation's pinned
bounds; put its signed `page.nextCursor` into the parameter named by `page.param`
and `page.in`. Keep the other arguments unchanged. Discovery is bounded to eight
hits/16 KiB per search and 32 KiB per details page, with explicit continuation.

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

Obtain a v2 OAuth client from Pushpay and register the deployment's exact
`<publicUrl>/oauth/callback/crm` redirect URI and required scopes. Production
and sandbox clients use different hosts and credentials. `environment` and
`mode` are required. System Auth stores one shared church grant authorized by
an administrator. Identity Auth stores personal grants with each person's
permissions and requires prior System Auth for the same client. Start consent
from the connector's operator connection page; catalog and status reads do
not start consent. The connector manages token rotation.

`access: "read"` is the default. `access: "read-write"` requests the maintained
write scope set; alternatively specify a nonempty exact `scopes` list.
`access` and `scopes` are exclusive. Read-only configured scopes omit the
write hatch and never dispatch a write. `readOnly: true` additionally enforces
read-only access on every endpoint. Optional `subdomain` pre-fills consent.

`sensitiveFields: "drop"` is the default. `"return"` permits the documented
sensitive fields through the hatches; named projections stay narrow. OAuth
credentials, private file download destinations, payment-session links and
private calendar feeds remain withheld. No tool argument changes this boundary.
Advanced-search filters can still test
dropped sensitive fields, so matching rows can reveal their values by inference.
Where that matters, omit `read:advanced_searches` from the exact configured
OAuth scopes.

Named lists take `limit` equal to 25, 50, 75 or 100; the vendor default is 25.
`defaultPerPage` optionally chooses another allowed deployment default. Return
`page.nextCursor` unchanged as `cursor` and keep the same effective limit.
Named `page.total` is present only when CCB states an exact `X-Total` count. Indexed reads retain vendor
`query.per_page` plus a top-level signed `cursor`; use operation details for
filters and JSON request bodies. Advanced POST searches are reads.

The default admission rule is a per-runtime, per-endpoint rolling window of
60 calls per minute. It does not coordinate other runtimes sharing this OAuth
client or emulate the vendor's no-burst exceptions. Individual gets allow one
call per second, individual advanced searches one per five seconds, and
category schedule lists one per two seconds. Override `callAdmission` to match
shared usage, and respect the vendor's rate-limit wait. Replies are bounded
at 8 MiB. The legacy per-church v1 XML API is outside this provider's scope.

## Google account

`googleAccount()` connects one Google account to every Google product with one
consent. Use it instead of separate `gmail()`, `drive()`, … `calendar()`
entries when the same account should reach several products:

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

Add `...google` to the existing deployment's `connectors` and add
`team: { tools: ["google_gmail", "google_calendar"], members: ["alice", "bob"] }`
to its `pools`. See [Compose capabilities and access](./deploying.md#compose-capabilities-and-access)
for required deployment settings, [Principals, visibility, and operators](./auth.md#principals-visibility-and-operators)
for bare member IDs and personal grants, and [Downstream OAuth client registration](./auth.md#downstream-oauth-client-registration)
for redirect registration.

| Connector                                                                                                                        | What it is                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<id>`                                                                                                                           | The account. It has no tools. It owns the one grant, its callback `<publicUrl>/oauth/callback/<id>`, its status and account label, and its Connect button. OAuth mode only. |
| `<id>_gmail`, `<id>_drive`, `<id>_docs`, `<id>_sheets`, `<id>_slides`, `<id>_forms`, `<id>_meet`, `<id>_people`, `<id>_calendar` | One per product, with the same tools, guide and behavior as that product's own factory, using the account's grant.                                                          |

Rules:

- Options are the product options, applied to every product: `purpose`,
  `title`, `instructions`, `readOnly`, `members`, `callAdmission`,
  `maxResultBytes`, and one mode, `{ oauth, authScope, accounts? }` or
  `{ serviceAccount, subject }`. `title` names the account connector and
  defaults to `Google`. `baseUrl` is refused.
- `label` names the account, such as `"Work"`, and sets
  [`account`](./integrating.md#name-accounts-of-one-product) on every product
  connector, with the product's own name (`Gmail`, `Google Drive`, …). A
  fixed delegation `subject` also sets its `address`, because every call uses it.
  OAuth mode sets none: `accounts` is checked at consent, so it can differ from the
  account an existing grant is bound to. With `label` set, the tool-less `<id>` takes no entry in the
  inventory while a product connector is visible. Without it nothing changes.
- `products` lists the products to include, from `gmail`, `drive`, `docs`,
  `sheets`, `slides`, `forms`, `meet`, `people` and `calendar`; omitted, all of
  them. Connectors come back in that fixed order, the account first.
- `people: { sensitiveFields: "return" }` sets
  [People's `sensitiveFields`](#google-people-contacts-and-directory) on
  `<id>_people`, in either mode. No other product receives it, and no tool
  argument changes it. Omitted, it is `"drop"`. Construction refuses any other
  value, any other key in `people`, and `people` when `products` excludes
  `people`.
- Consent asks once for the scopes of every included product, plus `openid
  email` when `accounts` is set. Enable each included product's API in the
  OAuth client's project and register only `<publicUrl>/oauth/callback/<id>`
  as a redirect URI.
- Pools list product connectors or their tools (`google_gmail`,
  `google_gmail.search_threads`); they need not list `<id>`. A person may
  connect the account when any of its product connectors is in one of their
  pools and its `members` admit them. Maintainers always may.
- Every Connect link, `authorize_connector` handoff and recovery for a product
  connector opens the account's consent. Disconnect on any of them removes the
  account's grant, so every product reports `auth_required` until the person
  connects again. The member page shows the account once, with its products'
  tool count.
- A person who declines a product's permission on Google's consent screen gets
  `provider_permission_denied` from that product until they reconnect and
  allow it. The other products keep working.
- Changing `products` changes the scopes the next consent asks for. Existing
  grants keep the scopes they were given; people reconnect to grant new ones.
- Delegation mode has no grant to share: `googleAccount()` returns only the
  product connectors, each minting delegated tokens as it would alone.
- Two Google accounts are two calls with different ids, such as
  `googleAccount("work", …)` and `googleAccount("personal", …)`. Give each a
  `label` so agents see them as accounts of the same products.
- To give one product its own grant, such as a shared inbox or another
  account, leave it out of `products` and add that product's own factory with
  the same OAuth client:
  `gmail("support", { purpose, oauth, authScope: "shared", accounts: "support@example.com" })`.
  It keeps its own grant, callback and Connect button.
- Moving from per-product connectors changes connector ids (`mail` becomes
  `google_gmail`), so pools, `classification` and tool addresses change, and
  grants do not carry over: each person connects the account once. To move only
  People, see [below](#move-a-separate-people-grant-onto-the-account).

### Move a separate People grant onto the account

A deployment that left `people` out of `products` and added its own
`people("google_people", { …, sensitiveFields: "return" })` can put People on
the account's grant. In OAuth mode, stored grants do not merge: the account must
be connected again for People's scopes.

The account's `members`, `readOnly`, `callAdmission`, `authScope` and
`accounts` apply to every product it includes, People too. If the separate
`people()` connector is narrower than the account in any of them, for example
`members: ["alice"]` or `readOnly: true` on an account that is open to the team
and writable, moving it widens who can read the sensitive fields and change
contacts. Keep it separate in that case.

1. Before changing configuration, choose Disconnect on `google_people`. For
   `authScope: "personal"`, each person does. People stops working until step 3.
   After step 2 the old grant can no longer be used or removed in Connecta:
   Disconnect on `google_people` then removes the account's grant. Do not
   revoke access at Google: a revocation ends every grant the person gave the
   Google Cloud project, so when both OAuth clients belong to one project it
   ends the account's grant too.
2. Remove the `people()` entry, add `people` to the account's existing
   `products` list, set `people: { sensitiveFields: "return" }` and deploy. Do
   not remove `products` to include People: with no `products` the account
   includes all nine products, and the next consent asks for all of their
   scopes. The id
   `google_people` keeps its pools, `classification` and tool addresses; any
   other id changes them.
3. On the account connector, `google`, choose Reconnect and allow every
   permission. For `authScope: "personal"`, each person does. Connect is not
   enough: it reports the existing grant healthy and asks for nothing. Until
   then the other products keep working and People calls fail
   `provider_permission_denied`. During Reconnect, the existing grant keeps
   working until the new sign-in is accepted when `accounts` is set; without
   `accounts`, every product stops until the sign-in finishes.
4. Read a contact, then remove `<publicUrl>/oauth/callback/google_people` from
   the redirect URIs of the OAuth client the separate connector used. Keep
   `<publicUrl>/oauth/callback/google`.

In delegation mode there is no grant or callback to move. Make only the
configuration change in step 2.

## Gmail

Gmail uses a service account with Workspace domain-wide delegation. Enable
Gmail API, create a service account with no IAM roles, and provide its JSON
key as a deployment secret. A Workspace super administrator grants the
service account's numeric client id exactly these scopes in Admin console →
Security → Access and data control → API controls → Domain-wide delegation:
`https://mail.google.com/`,
`https://www.googleapis.com/auth/gmail.settings.basic` and
`https://www.googleapis.com/auth/gmail.settings.sharing`. Changes can take up
to 24 hours. Full mailbox access is the only Gmail scope that permits permanent
deletion; the settings scopes admit filters, vacation, IMAP/POP and language
(`basic`) and forwarding, delegates and send-as aliases (`sharing`). Google
requires a Workspace service account with domain-wide delegation for
administrative settings operations guarded by
[`gmail.settings.sharing`](https://developers.google.com/workspace/gmail/api/auth/scopes#restricted_scopes),
including forwarding-address changes, delegate management and send-as alias
creation, deletion and verification.
If key creation is blocked, an organization policy administrator must review
`iam.disableServiceAccountKeyCreation` for that project.

```ts
import { gmail } from "@zackbart/connecta/providers/gmail";

gmail("mail", {
  purpose: "Triage, answer and organize staff mail",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => mailboxes[identity.principal?.id ?? ""],
});
```

Map admitted callers to Workspace addresses in deployment code. A fixed
`subject: "alice@example.com"` instead shares that mailbox with every caller.
Anonymous callers cannot use a subject function. No tool argument selects a
mailbox. Both modes retain ownerless-pool hiding and the endpoint's read-only
policy. The connection is full read-write by default: an agent can send,
reply and forward mail, send and delete drafts, relabel, archive, trash and
permanently delete messages and threads, manage labels, filters and the
vacation responder, and change every other mailbox setting through
`gmail_api_write`, including forwarding, delegates and send-as aliases. Every
write is classified as one. Sends, relabels, trash and permanent deletes, and
changes to filters, delivery, forwarding, push watches, identity or security
settings are destructive; only creating drafts and labels, inserting messages
and restoring from trash are plain writes. To
offer less, set `readOnly: true` on the connection, or list only chosen tools
(for example `mail.search_threads`, `mail.create_draft`) in a pool.

**OAuth mode.** Every Google product (`gmail`, `drive`, `docs`, `sheets`,
`slides`, `forms`, `meet`, `people`,
`calendar`) alternatively connects Google accounts through Connecta's
downstream OAuth grant. It needs no Workspace administrator and also serves
consumer Google accounts. Gmail administrative settings operations still require
[domain-wide delegation](#gmail). To connect several products with one consent, use
[`googleAccount()`](#google-account) instead:

```ts
gmail("mail", {
  purpose: "Triage, answer and organize staff mail",
  oauth: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
  authScope: "personal",
});
```

Options take exactly one mode: `{ serviceAccount, subject }` (delegation) or
`{ oauth, authScope }`. Construction refuses both, neither, an empty client id
or secret, and OAuth mode without `authScope: "personal"` or `"shared"`, and
never quotes a value. In Google Cloud console, enable each product's API in the
OAuth client's project, configure the Google Auth Platform consent screen
(Internal for one Workspace; External otherwise, where Google may require
verification for these scopes and expires a Testing app's refresh tokens after
seven days), and create a **Web application** OAuth client. Register the
deployment's exact `<publicUrl>/oauth/callback/<connector id>` as an authorized
redirect URI for every Google connector the client serves. One client may serve
all of them; keep its id and secret in deployment secrets.

The grant requests exactly the product's scopes listed in its section, sends the
client credentials in the token request body, uses S256 PKCE, and sends the
access token only to the product's API origin. Google's authorization responses
carry the RFC 9207 issuer `iss=https://accounts.google.com`; every callback must
carry exactly that value, and one with another or no `iss` is refused before any
code exchange, with a warning naming the issuer as the reason. `authScope: "personal"` stores a
grant per signed-in person: each connects their own account from the
`authorize_connector` handoff or the member Connect page, and agents never see
the connection. `"shared"` stores one grant a maintainer connects, such as a
shared mailbox, for every caller of the pools that list the connector. `subject`
mappings and pool owners do not apply. After a 401, only a read-classified GET
or HEAD can replay after renewal. POSTs, including read-classified POSTs, get
one attempt. A write answered with 401 is never replayed. Its outcome is
unknown, so reconcile the target before making a fresh call. See [Downstream OAuth on `api()`](./auth.md#downstream-oauth-on-api)
for write reconciliation and authorization handoffs. Disconnect
removes only Connecta's grant. No revocation endpoint is configured, because
revoking at Google ends every grant the person gave the Google Cloud project,
including its other OAuth clients and other connectors; a person removes access
in their Google Account instead.
If a person declines a requested permission on Google's consent screen, calls
needing it fail `provider_permission_denied` until they reconnect and allow it.

**Allowed accounts.** Without `accounts`, any Google account may be connected.
Set `accounts` on an OAuth-mode connection to predefine which accounts may be
connected:

```ts
const oauth = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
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

A rule is an address or `{ domain }`; a list allows any one of its rules. For
`authScope: "shared"`, `accounts` is the one account's rules. For `"personal"`
it is rules for everyone (`accounts: { domain: "example.com" }`), a map from
person to rules, or a list of `{ person, accounts }`. A map key is a bare
principal id, resolved like a pool member in the namespace of the deployment's
one interactive auth provider. A list's `person` also takes
`{ namespace, id }`, as pool `members` do. `"*"` covers everyone without their
own entry. A person matches on namespace and id both: the same id admitted in
another namespace is someone else, and gets `"*"` or nothing. A person's own
entry replaces `"*"` for them, and a person with no entry and no `"*"` cannot
connect. Construction refuses:

- a malformed address or domain;
- an empty map or list;
- an `agent:` key or a `:` in a map key;
- a list that mixes rules with `{ person, accounts }`;
- a repeated person;
- a person map on a shared connection;
- `accounts` in delegation mode;
- at `createConnecta`, a bare id unless exactly one interactive auth provider
  declares a valid `activityActorNamespace`. Otherwise use the list form with
  `person: { namespace, id }`.

With `accounts` set, consent also requests `openid email` and sends
`prompt=select_account consent`, so a person signed in to several Google
accounts chooses one. Product scopes are unchanged. When the person returns,
after the code exchange and before anything is stored, Connecta verifies the
ID token in Google's token response. Connecta verifies an RS256 signature against
Google's published JWKS, an issuer of `https://accounts.google.com` or
`accounts.google.com`, this OAuth client as audience, and a current lifetime. An address rule matches the verified `email`, without
regard to case. A domain rule matches only Google's hosted-domain claim
(`hd`), which only Google Workspace accounts carry. A consumer account with a
verified address at that domain does not match. An account that does not match
stores no grant and revokes nothing at Google. The callback page tells the person which
account(s) to use, never which one they used, and a person with no entry is told
to ask an operator. A token that cannot be verified also stores nothing. Every
reconnect is checked again. Reconnect keeps the working grant while consent is
pending, and only an admitted account replaces it. A refused or abandoned
reconnect leaves the grant and its label as they were. A Disconnect meanwhile
still ends the grant, and the pending consent can no longer complete. The
verified address is kept with the grant and
shown as the connected account on the member page and the connector's
Connection tab (`ConnectorStatus.account`); activity never records it.

Named reads return projected records or `{ items, page }`; `fields` narrows a
record or each list item. Size cuts appear in `truncated`. The pinned index
contains 79 methods and admits every one: GETs read through `gmail_api_read`,
and every other method writes through `gmail_api_write`. A composed base64url
`raw` message is admitted only in MIME the connection reads exactly as a mail
client would, and every decoded part, header and attached message is checked
for a withheld link before sending. It accepts identity, base64 and
quoted-printable transfer encodings; US-ASCII, UTF-8, ISO-8859-n and
windows-125n charsets; header encoded words, with whitespace between adjacent
words dropped as clients drop it; RFC 5322 quoted-pairs in header values, such
as a display name or `filename="…"` parameter, read both as written and
unescaped; and Content-Type, Content-Transfer-Encoding
and Content-Disposition values made of plain or quoted parameters. It refuses,
sending nothing: comments in those headers, repeated or RFC 2231 extended
parameters (`filename*=`; use an encoded word or an ASCII name), repeated
Content-Type, Content-Transfer-Encoding or Content-Disposition headers in the
same MIME part, other charsets (ISO-2022-JP, Shift_JIS, EUC, GB, Big5, UTF-16/32,
UTF-7), text that is invalid in its charset, a line that begins with a part
boundary but is not an exact delimiter, header lines that are not fields, bare
carriage returns, nesting over 8 levels or 256 parts, more than 4,096 encoded
words, and more than 16 MiB of decoded content. Full MIME
JSON crosses the same decoded sent-secret safety boundary. Settings reads
withhold send-as SMTP passwords, S/MIME private keys and their passwords, and
client-side encryption wrapped keys. Use the named attachment tool for
immutable part identity, charset rendering, one-MiB download bounds and
decoded-size validation. `forward_message` forwards originals up to 3 MiB in
one request, unchanged except that their `Bcc` and `Resent-Bcc` headers are
removed, whatever whitespace precedes the colon; an original whose header block
breaks a line with a bare carriage return is refused. Forward a larger or
refused message in Gmail.

A hatch read has three layers: the direct-call delivery contains the tool's
`{ status, data, page? }` result, whose `data` is Google's JSON. In a program:

```js
const { data: first } = await connecta.call("mail.gmail_api_read", {
  path: "/messages",
  query: { q: "is:unread from:alice@example.com", maxResults: 10 },
  fields: ["messages.id"],
});
return { messageIds: first.data.messages, continuation: first.page };
```

On continuation repeat the same arguments and add top-level
`cursor: first.page.nextCursor`. Use `query.maxResults` from 1 to 500. Omit raw `query.pageToken`, even if Google's
safe body includes it. The last page has no cursor. An empty page can still
continue, and `resultSizeEstimate` never establishes an exact total. Named
thread/content cursors are separate and reject changed earlier content.

## Google Docs

```ts
import { docs } from "@zackbart/connecta/providers/docs";

const documents = docs("documents", {
  purpose: "Team notes and drafts",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

Enable Google Docs API in the service account's Google Cloud project. Create
a service account and JSON key; no project IAM role grants document access.
A Workspace super administrator must authorize its numeric client ID for
`https://www.googleapis.com/auth/documents` under Admin console → Security →
Access and data control → API controls → Manage Domain Wide Delegation.
Add this scope to the same entry as other Workspace products; changes can take
24 hours. Store the key as a deployment secret. If key creation is blocked,
an organization administrator must resolve the key-creation policy.

Configure inbound auth and map admitted identities to Workspace addresses.
Each call acts as that user and reaches documents shared with them in Drive.
An unmapped caller is refused. A fixed `subject: "alice@example.com"` instead
shares one Workspace account across callers. See [Workspace delegation](./auth.md#pool-owners-for-google-workspace).
[OAuth mode](#gmail) instead takes `{ oauth, authScope }` and requests exactly
`https://www.googleapis.com/auth/documents`; enable Google Docs API in the OAuth
client's project.
`readOnly: true` lists as not callable and refuses all writes. Optional `instructions` append
connection-specific guidance; `baseUrl` is an operator-controlled API root.
There is no configurable sensitive-field set: document text is requested data.

Six named tools retain rendered reads and common edits. Four `docs_api_*`
hatches discover all three pinned methods and expose JSON reads and writes.
`docs_api_search` searches operations; use Drive to find document data.
Batch hatch writes require `writeControl.requiredRevisionId`, 1–100 requests,
and exactly one supported generally available request kind each. Preview
comment and suggestion writes are refused. All hatch writes are destructive.
The additive named create/append/insert catalog entries retain
`destructiveHint:false` and remain writes. Writes
are never replayed and take no idempotency key. A named create with text uses
two explicit steps: one create POST and at most one initial-text batch POST.

`get_document` supports `fields`, a shared text budget (20,000 characters by
default, at most 1,000,000), and 64 KiB pages of UTF-16 index rows. Keep the
same read arguments when passing its signed content cursor. Changed content
requires a fresh read. Docs has no vendor list pagination. `truncated` lists
size cuts; `notRendered` describes semantic omissions. Direct rendering
results can reach 4 MiB when `maxChars` is explicit; programs carry at most
256 KiB per result. Read one tab or reduce `maxChars` to fit.

For complete styles or named ranges, use a hatch read:

```ts
const reply = await connecta.call("documents.docs_api_read", {
  path: "/documents/doc_123",
  query: { includeTabsContent: true },
  fields: ["documentId", "revisionId", "tabs"],
});
// The guest delivery wraps the hatch value; vendor data is under data.data.
const document = reply.data.data;
```

With `includeTabsContent:true`, named ranges are in
`document.tabs[].documentTab.namedRanges`; select `tabs` as above to read them.
`fields` selects vendor-body paths. Hatch values are `{status,data}` inside
Connecta's [guest call delivery](./code-mode.md). Caller headers,
credential query arguments, alternate origins and media transport are refused.
A 404 cannot distinguish missing from inaccessible documents and reports
`connector_call_failed`; only reviewed revision-precondition facts report
`conflict`. Token and JSON response handling use the same safety boundary as
named tools.

Google Docs image `contentUri` values are temporary access capabilities and are
withheld in all responses. Authored links and image `sourceUri` remain available.

## Google Sheets

```ts
import { sheets } from "@zackbart/connecta/providers/sheets";

const workbook = sheets("workbook", {
  purpose: "Review tables and quarterly budgets",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

**Authentication.** Enable Google Sheets API in a Google Cloud project. Create
a service account with domain-wide delegation and a JSON private key; no
project IAM role grants spreadsheet access. In the Workspace Admin console,
a super admin adds its numeric client id to API controls → Domain Wide
Delegation with `https://www.googleapis.com/auth/spreadsheets`. Add to an
existing client's scopes instead of replacing them. A grant can take up to
24 hours to propagate. Supply the key through the deployment's secret store;
there is no operator credential slot or per-user consent flow. If organization
policy disables key creation, a Workspace administrator must authorize it.
[OAuth mode](#gmail) instead takes `{ oauth, authScope }` and requests exactly
`https://www.googleapis.com/auth/spreadsheets`; enable Google Sheets API in the
OAuth client's project.

**Options and boundaries.** `subject` is a fixed Workspace address or a
function mapping admitted identities. Unmapped callers fail `auth_required`;
agent pools need an owner unless a fixed subject is configured. Configure
inbound authentication. `readOnly: true` lists as not callable and refuses writes, including
hatch mutations. `instructions` appends deployment guidance. `baseUrl` may
select a confined HTTPS proxy (HTTP loopback for tests). Cell values, notes,
formulas and metadata are requested content; no `sensitiveFields` switch is
provided. Sent credentials and private signed destinations remain withheld.

**Coverage and limits.** Thirteen tools include the nine named workflows and
four indexed hatches over all 17 pinned Sheets v4 methods. Seven are reviewed
reads, including three POST methods: spreadsheet/get values by data filter
and developer metadata search. Ten are writes. Generic batches accept 1–100
requests, exactly one reviewed kind each; preview comments and external
data-source kinds are refused. Values use at most 20 read/clear ranges,
100 batch write ranges, 10,000 rows per value block and 50,000 cells per write.
No new OAuth scopes, revision guarantee or automatic write replay is added.

`get_values` pages whole rows with `maxCells` (2,000 default, 10,000 maximum),
`maxBytes` (192 KiB default, 4 MiB maximum) and `maxCellChars` (5,000 default,
50,000 maximum). A row that cannot fit is refused before returning that page;
narrow the columns or adjust the budgets. Use large byte budgets only with
direct calls; reduce within code for its bounded result bridge. Sheets has no
vendor page token. Standard result `fields` selects dot paths after safety;
Google's `query.fields` and batch field masks are distinct vendor syntax.

For full metadata, read `workbook.sheets_api_read` with
`{ method: "GET", path: "/spreadsheets/workbook_123" }`. A direct call's
Connecta delivery contains the hatch result `{ status, data }`; in code,
`const { data: reply } = await connecta.call("workbook.sheets_api_read", args)`
and `reply.data.sheets` accesses the vendor sheets. Paths are relative to
`/v4`. Range colons can be literal or `%3A`; action suffixes such as `:append`
must be literal. Prefer `append_values` for pinned `INSERT_ROWS`; generic
append's explicit `OVERWRITE` can overwrite cells.

Named-read field selection keeps `truncated` metadata, and value reads keep
`page` for continuation. `get_values` cursors are signed and bind the connection
and read arguments through the shared deployment store. Mapped Workspace
subjects also bind the admitted caller. Restart an old unsigned continuation
after upgrading; changing mapped callers requires a new read.

## Google Forms

```ts
import { forms } from "@zackbart/connecta/providers/forms";

forms("forms", {
  purpose: "Registration forms and response summaries",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

Enable the Google Forms API in a Google Cloud project. Create a service
account without project IAM roles, enable domain-wide delegation, and store
its JSON key as a deployment secret. A Workspace super administrator must
add the key's numeric `client_id` to Admin console → Security → Access and
data control → API controls → Manage Domain Wide Delegation, with exactly
`https://www.googleapis.com/auth/forms.body,https://www.googleapis.com/auth/forms.responses.readonly`.
A grant can take up to 24 hours to apply. If key creation is disabled by
`iam.disableServiceAccountKeyCreation`, an organization policy administrator
must permit it for the project. [OAuth mode](#gmail) instead takes
`{ oauth, authScope }` and requests exactly those two scopes; enable the Google
Forms API in the OAuth client's project.

Configure inbound authentication. `subject` may be one fixed Workspace
address or a function mapping the admitted identity to an address. Calls
without a mapped account fail `auth_required`; tool arguments cannot select
an account. A fixed subject gives every admitted caller that account's view.
Each logical call resolves its subject once, including form/answer joins.
A missing form and one the account cannot open are indistinguishable.

`readOnly: true` lists as not callable and refuses writes. There is no configurable sensitive
field set: answers, respondent email and quiz answer keys are requested data
on both named tools and the hatch. Vendor-minted temporary image URLs and
credentials remain permanently withheld. Listing forms, sharing and deleting
files require a separate Drive connection and scopes. Publish-settings
mutation and every watch operation remain refused even though discoverable.

Named responses default to 25 items, at most 100, and may end earlier for
size. Results target 240 KiB; vendor responses are bounded at 8 MiB.
`list_responses` and `get_response` each read both the form and its answers.
Batches allow 1–100 reviewed request objects and require a current revision
on the batch wrapper and hatch. Google supplies no idempotency key. Set
`callAdmission` for the deployment's shared quota; the connector does not
reserve a Workspace-wide quota.

## Google Slides

```ts
import { slides } from "@zackbart/connecta/providers/slides";

const decks = slides("decks", {
  purpose: "Team presentations",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

**Authentication.** Enable the Google Slides API in a Google Cloud project.
Create a service account and JSON key; no project IAM role grants access to
users' decks. A Workspace super admin must add its numeric client ID under
Security → Access and data control → API controls → Manage Domain Wide
Delegation, with `https://www.googleapis.com/auth/presentations`. The grant
can take up to 24 hours to apply. If key creation is blocked by
`iam.disableServiceAccountKeyCreation`, an organization policy administrator
can allow it for that project. Store the key in a deployment secret.
[OAuth mode](#gmail) instead takes `{ oauth, authScope }` and requests exactly
`https://www.googleapis.com/auth/presentations`; enable the Google Slides API in
the OAuth client's project.

Configure inbound authentication and a subject mapping for admitted callers.
A fixed `subject: "alice@example.com"` acts as one shared account; a function
maps the admitted identity to an account. An agent uses its pool owner unless
a fixed account is configured. Unmapped callers fail `auth_required` before
minting; no tool selects another subject. A deck's absence and lack of access
are indistinguishable. Delegation is resolved when a data call needs it.

**Options and boundaries.** `readOnly: true` lists as not callable and refuses every write.
`baseUrl` is an HTTPS proxy override, or HTTP on loopback for tests. There is
no configurable sensitive-field set; field selection only narrows replies.
The five-method frozen index includes four generic executable JSON routes.
Thumbnails mint temporary access links and are refused in the generic hatch;
`get_slide_thumbnail` remains the reviewed named workflow. Existing comment
methods and request kinds remain available without adding preview methods.
Slides cannot search, share, move or delete presentation files; use Drive for
those separately authorized workflows.

**Limits.** Named content windows default to 20 slides (maximum 100), 50 page
elements (maximum 500), 100 layout rows (maximum 500), and 50 comment threads
(maximum 500). Batches allow 1–100 reviewed requests and the generic batch
requires `writeControl.requiredRevisionId`. Revision ids are preconditions,
not idempotency keys. Deck and comment changes can save separately; uncertain
comment saves require reading both outcomes before another edit. Responses
are bounded at 16 MiB; named results use a smaller content budget and provide
continuation. Set `callAdmission` when the deployment needs a tighter budget.

## Google Drive

Import `drive` from `@zackbart/connecta/providers/drive`. Enable Google Drive API
in a Google Cloud project, create a service account with domain-wide delegation,
and retain its JSON private key in a deployment secret. As a Workspace super
admin, authorize the service account's numeric client id for exactly
`https://www.googleapis.com/auth/drive`. Delegation changes can take 24 hours.
No Google Cloud IAM role grants access to a person's Drive.
[OAuth mode](#gmail) instead takes `{ oauth, authScope }` and requests exactly
`https://www.googleapis.com/auth/drive`; enable Google Drive API in the OAuth
client's project. Uploads use the same person's grant on the upload host.

```ts
drive("files", {
  purpose: "Team files and shared drives",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

The subject mapping is deployment code. An agent uses its pool owner's mapped
identity; an ownerless pool has no delegated account unless `subject` is a fixed
Workspace address. Anonymous requests cannot invoke a subject function. The
scope reaches everything that user can open, including shared drives. The
provider's reviewed surface confines the available actions. Options are the
shared Workspace `purpose`, `instructions`, `serviceAccount` and `subject` (or
`oauth` and `authScope`) and optional `baseUrl`; there is no caller-selected account or sensitive-data mode.

The 17 named workflows remain available. `drive_api_search` and
`drive_api_details` discover the frozen 64-method inventory; `drive_api_read`
and destructive `drive_api_write` execute only 13 reviewed JSON metadata methods.
Refusals explain unreviewed methods. All grants use `share_file`, including
`anyone` and domain grants. There is no hatch media upload/download, watch,
permanent deletion, or explicit ownership transfer through permission changes or
ownership-transfer parameters. Moving an item into a shared drive can still
transfer its ownership to that drive, through `move_file` or a hatch
`PATCH /files/{fileId}` parent change. Named content tools keep their bounded
export/download and the separately confined upload connection.

Named lists return `{ items, page }`; terminal pages omit `nextCursor`.
Continuation is bound to the connection, caller and listing arguments; named
`fields` and `maxBytes` may change between pages. A local byte cap can end a page
early, and a changed source page fails `conflict`. Named page
limits default to 25 and allow 1–100 rows; whole-result budgets default to 192 KiB
and allow 64 KiB–4 MiB. Large direct results use Connecta's result pager; keep
the default for programs. Named uploads allow one million text characters or
one MiB of decoded binary; content reads may return a whole-withheld binary
when credential scanning changes any byte. Size reports use `truncated` paths.

Hatch paging keeps Google's query parameters inside `query`. Omit `pageToken`
on the first request; pass the signed `page.nextCursor` as top-level `cursor`
thereafter. An empty vendor page may continue. `query.fields` is Google's wire
mask; Connecta's `fields` narrows safe returned JSON and preserves paging.
`incompleteSearch` describes incomplete corpus search, never an exact total.
An empty first page of `search_files` whose un-negated `name =` or
`name contains` clause holds a value shaped like a Drive file id (25 or more
letters, digits, `-` or `_`, mixing letters and digits) adds
`hint: { reason: "name_looks_like_file_id", tool: "get_file", message }`.
A negated name clause, negation combined with `or`, or an unbalanced query gets
no hint. The hint never repeats the value and costs no extra Drive request.

```js
const { data: result } = await connecta.call("files.drive_api_read", {
  path: "/files/file_123/revisions",
  query: { pageSize: 20 },
  fields: ["revisions.id", "revisions.modifiedTime"],
});
const revisions = result.data.revisions;
const cursor = result.page?.nextCursor;
```

The outer `data` is Connecta delivery; the hatch's `result.data` is the Google
body and `result.page` carries continuation. Resource keys, decryption JWTs and
private download destinations remain withheld on named and hatch responses.
A 404 does not prove absence. Auxiliary lookup failures send no move; an actual
write failure can have an unknown outcome and requires a read before repetition.

## Google People (Contacts and directory)

```ts
import { people } from "@zackbart/connecta/providers/people";

people("contacts", {
  purpose: "Resolve the people in mail and meetings",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

Enable the People API in a Google Cloud project. Create a service account
without project IAM roles, enable domain-wide delegation, and store its JSON
key as a deployment secret. A Workspace super administrator must add the key's
numeric `client_id` to Admin console → Security → Access and data control →
API controls → Manage Domain Wide Delegation, with exactly
`https://www.googleapis.com/auth/contacts,https://www.googleapis.com/auth/contacts.other.readonly,https://www.googleapis.com/auth/directory.readonly,https://www.googleapis.com/auth/user.emails.read,https://www.googleapis.com/auth/user.phonenumbers.read,https://www.googleapis.com/auth/user.addresses.read,https://www.googleapis.com/auth/user.birthday.read,https://www.googleapis.com/auth/user.organization.read,https://www.googleapis.com/auth/userinfo.profile`
(`PEOPLE_SCOPES`). A grant can take up to 24 hours to apply. If key creation is
disabled by `iam.disableServiceAccountKeyCreation`, an organization policy
administrator must permit it for the project. [OAuth mode](#gmail) instead
takes `{ oauth, authScope }` and requests exactly those nine scopes; enable the
People API in the OAuth client's project. Google treats `contacts` and the
`user.*` scopes as sensitive, so an External consent screen may need
verification.

`subject` and pool owners work as for the other Google products: one fixed
Workspace address or a function from the admitted identity, and calls without
a mapped account fail `auth_required`. No tool argument selects an account.
Each logical call resolves its subject once.

The connection reads the user's own contacts and contact groups, the "Other
contacts" Gmail saved from interactions, the user's own profile at
`people/me`, and the Workspace directory. Directory tools work only for Google
Workspace accounts. A personal Google account, or a domain that hides its
directory, fails with `connector_call_failed` or
`provider_permission_denied` and says so. Searches send Google's documented
empty-query warm-up request first, then the search. Each counts as one request
against `callAdmission`.

`sensitiveFields` (`"drop"` by default, or `"return"`) decides whether results
carry `PEOPLE_SENSITIVE_FIELDS`. [`googleAccount()`](#google-account) takes it
as `people: { sensitiveFields }`:

- addresses, age ranges and birthdays;
- notes (`biographies`) and events;
- external ids, genders and relations;
- custom fields (`userDefined`).

With `"drop"`, they leave every named and hatch result, and named reads refuse
to request them. No tool argument changes the choice. Photo and cover-photo
URLs are vendor-minted image destinations, and `clientData` holds other
applications' private storage, so both are always withheld. Names, emails,
phone numbers, organizations and memberships are the requested data.

`readOnly: true` lists as not callable and refuses writes. Named reads ask Google for names,
email addresses, phone numbers and organizations unless `personFields` names
others. Lists return 25 people by default, at most 100. Searches return at most
30, Google's cap, with no continuation. Contact reads, creates, copies and
updates return `contactSource` (`{ id, etag }`), the contact's revision.
`update_contact` takes it back unchanged and replaces each whole field it
names; group updates take the group `etag`. A stale revision fails `conflict`.
Other-contact searches accept only names, email addresses, phone numbers and
metadata; other-contact lists also accept photos. Creates, copies and
group creation are additive writes. Google supplies no idempotency key, so an
uncertain create is never resent. The hatch reaches all 24 indexed methods,
including:

- batch contact create, update and delete;
- contact photo update and delete, with base64 photo bytes checked before
  upload;
- group batch reads.

Vendor responses are bounded at 8 MiB.

## Google Calendar

```ts
import { calendar } from "@zackbart/connecta/providers/calendar";

calendar("calendar", {
  purpose: "Staff scheduling and meeting invitations",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

Enable the Google Calendar API in a Google Cloud project. Create a service
account without project IAM roles, enable domain-wide delegation, and store
its JSON key as a deployment secret. A Workspace super administrator must
add the key's numeric `client_id` to Admin console → Security → Access and
data control → API controls → Manage Domain Wide Delegation, with exactly
`https://www.googleapis.com/auth/calendar` (full Calendar read and write).
A grant can take up to 24 hours to apply. If key creation is disabled by
`iam.disableServiceAccountKeyCreation`, an organization policy administrator
must permit it for the project. [OAuth mode](#gmail) instead takes
`{ oauth, authScope }` and requests exactly that scope; enable the Google
Calendar API in the OAuth client's project.

Configure inbound authentication. `subject` may be one fixed Workspace
address or a function mapping the admitted identity to an address. Calls
without a mapped account fail `auth_required`; tool arguments cannot select
an account, and `primary` is the mapped user's own calendar. A fixed subject
gives every admitted caller that account's calendars. Each logical call
resolves its subject once, including the read inside `update_event` and
`respond_to_event`. A missing event and one the account cannot see are
indistinguishable.

`readOnly: true` lists as not callable and refuses writes. There is no configurable sensitive
field set: event details, guests and their responses are requested data. A
conference entry point's `accessCode`, `passcode`, `password` and `pin` are
permanently withheld on named tools and the hatch; the join link stays.
`create_event` and `quick_add_event` are additive writes; updates, responses,
moves and deletes are destructive. `sendUpdates` requests Google's guest-notification
policy; omission leaves the vendor default. For event creation, Google may still
send some emails, and `none` can disrupt external-calendar sync. Discovery covers
all 38 indexed methods. The hatch executes 33 reviewed methods, including sharing
rules, calendar create/update/delete/clear, ownership transfer, the calendar
list, settings, colors, instances and import. Push notification channels
(every `watch` method and `channels.stop`) remain refused: they deliver to a
webhook this connection cannot receive.

`update_event` with `addAttendees` or `removeAttendees` reads the event and
sends the whole guest list back with the read ETag as `If-Match`; if anyone
changed the event in between, Google answers HTTP 412, the write is not
applied or replayed, and the call fails `conflict`: read the event and retry.
It refuses an event whose guest list Google omitted. `respond_to_event` sends
Google's participant-only patch (`attendeesOmitted` with only the user's own
entry), so other guests' entries are never sent and a concurrent change to
them is never reverted. `query_free_busy` gives each requested id a `status`:
`ok` rows carry complete `busy` intervals; `error` rows carry Google's reasons
(such as `notFound` or `groupTooBig`) and `missing` rows were not answered.
Both mean availability is unknown, never free. A group lists its expanded
`members`, each with its own status, and is `ok` only when every member is.

`list_events` defaults to 25 rows, at most 50, and `list_calendars` to 25, at
most 100; their cursors are signed and bound to the connection, caller and
arguments through the shared deployment store. Results target the shared
Workspace result budget; vendor responses are bounded at 8 MiB. Google
supplies no idempotency key, so a write is sent once and never replayed. Set
`callAdmission` for the deployment's shared quota; the connector does not
reserve a Workspace-wide quota.

## QuickBooks Online

Available from 0.36.0. Use the deployment's own Intuit app and configure one
fixed QuickBooks Online company per connector. Multiple companies need separate
connector IDs and separate consent; tool arguments cannot select another
company or environment.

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

Create an Intuit QuickBooks Online app, enable the Accounting API and obtain
the client ID and secret for the selected environment. Sandbox and production
credentials are separate. Register
`<publicUrl>/oauth/callback/accounting` as an exact redirect URI. Set the
numeric company/realm ID in deployment configuration, then connect through
the operator UI or `authorize_connector`. After valid OAuth state, the callback
must contain exactly one `realmId` equal to the configured value before any
code exchange. Selecting another company fails authorization. Store app
credentials in deployment secrets; token import and endpoint overrides are
not supported.

OAuth defaults to one shared grant; `authScope: "personal"` instead gives each
owner a grant for the same fixed company. The requested
`com.intuit.quickbooks.accounting` scope permits both reads and writes at Intuit.
This provider defaults to `readOnly: true`. Set `readOnly: false` explicitly in
deployment code to enable the four bounded named writes below. Connector,
endpoint and pool read-only policy still refuses writes before validation or
dispatch. It reuses sealed grants, coordinated refresh,
rotation and revocation. Access tokens last one hour; refresh authorization
requires use within 100 days and expires absolutely after five years. Reconnect
when Intuit requires consent again. Do not assume refresh extends the absolute
window or infer expiry from provider-specific fields.

`get_company_info`, `search_records`, `get_record` and `get_report` are the
named reads. The reviewed record families are customers, vendors, accounts,
items, invoices, bills, received accounting payments and bill payments.
`search_records` accepts at most eight structured AND filters and returns up to
100 rows per page (25 by default; configurable with `defaultPageSize`). Its
signed continuation binds the original arguments, company, environment,
connector and credential owner. Continue with unchanged arguments and cursor.
Search is not a snapshot; concurrent accounting changes can alter later pages.

Reports are allowlisted to ProfitAndLoss, BalanceSheet, CashFlow,
AgedReceivables and AgedPayables. P&L and Cash Flow accept `start_date`; all
accept `end_date` (translated to `report_date` with `aging_method: "Report_Date"`
for AR/AP aging). P&L and Balance Sheet accept `accounting_method` (`Cash` or
`Accrual`). No verified currency override is exposed; inspect the returned
Header.Currency and never combine unlike currencies. Unsupported combinations fail before
dispatch. Report Header, Columns and nested Rows retain section identity,
column metadata and empty amount strings. Check the returned period, basis
and currency; an empty amount is never converted to zero. Responses use the
modernized report service in effect since August 31, 2026. Requests explicitly
use the supported minor-version floor 75.

`quickbooks_api_search` and `quickbooks_api_details` inspect reviewed
operations. `quickbooks_api_read` reaches only indexed record/company/report
GETs inside this company's configured host and path. `/query` is refused;
use the named structured search. Unreviewed entities, arbitrary SQL, URL,
realm, scope and token overrides and arbitrary writes are unavailable. Desktop,
Payments and Payroll APIs are outside this provider.

With `readOnly: false`, `create_customer` accepts only DisplayName and optional
CompanyName. `update_customer` requires caller-observed Id and SyncToken and
uses `sparse: true` for those naming fields; a stale version fails without a
version fetch or overwrite. DisplayName must be unique across customers,
vendors and employees.

`create_invoice` creates a real accounting transaction, never a draft, only
for a verified US company and a customer using USD. The reviewed autosend
contract is US-specific; the initial money contract uses two-decimal USD
units. It requires an observed active customer, currency USD, an explicit positive
exchange rate, transaction/due dates, DocNumber and 1–20 active Service-item
lines. Amounts are positive decimal-unit strings with exactly two fractional
digits, at most 999999999.99 per line. Every line explicitly supplies one unit
and its price. Preflight reads verify the fixed company Country is US, then
recheck the customer currency and item type and activity; they are not an atomic snapshot. No default prices, dates or rates,
and no implicit customer/item creation, are used. QuickBooks computes taxes and
totals, and locale/company rules may reject the narrow request. Inspect the
returned CurrencyRef, ExchangeRate and totals.
Each request after the first charges the same call-admission budget before
dispatch. Returned references, dates, rate and service prices must match the
admitted intent; contradictions produce an unknown, non-retryable outcome.

Creation fixes EmailStatus to `NotSet` and IPN/online/card/ACH/PayPal/Affirm
payment flags to false, accepts no email fields, and never calls a send endpoint.
Intuit's documented autosend path requires company opt-in, enabled online
payments and `NeedToSend` with BillEmail; the fixed creation body withholds
those request conditions.

`update_unsent_invoice` changes only DocNumber. Supply caller-observed Id and
SyncToken and an explicit docNumber. It reads the US company and invoice,
requires USD, explicit NotSet, no DeliveryInfo and every IPN/online/card/ACH/
PayPal/Affirm payment flag explicitly false. Unknown state, send-ready or
delivered state and stale versions fail before POST; no newer version is
substituted. The sparse body preserves omitted delivery/payment fields.
No date edits are exposed. Applying autosend prerequisites to updates is an
inference, not an update-specific Intuit no-email guarantee. NotSet and absent
delivery information cannot prove there was never historical delivery.
Do not reset state to qualify or replace an invoice to bypass a refusal.
Deletes, voids, delivery, payment execution, batch and other accounting writes
remain unavailable. The API hatch refuses POSTs even when named writes are enabled.

Each write requires `requestId`, a stable identifier for the exact intent,
unique across all requests/tools for this company: 1–50 ASCII letters, digits,
underscores or hyphens, beginning with a letter or digit. It is sent as Intuit's
`requestid` query parameter with minorversion 75. The vendor recognizes repeated
content and ID; no retention duration is established. This never permits
Connecta to replay automatically: every dispatched write has one attempt,
including 401, timeout, server failure and malformed success.

Reconcile an unknown create through reads before another intent: customer
DisplayName (including inactive matches when relevant), or invoice DocNumber
plus CustomerRef and currency, dates, lines and computed amounts. DocNumber may
repeat and is not proof by itself. Do not blindly create again with a new ID;
report ambiguity. Reconcile unknown updates by the known record Id and version.
The requestId supplies no lookup endpoint or permanent retention guarantee.

All named and hatch responses apply the same closed privacy projection before
`fields` narrows it. Public Id and SyncToken versions, accounting references,
amounts and minimal display names remain; contact emails/phones/addresses,
bank/card/tax identifiers, private notes, credentials and private URLs are
withheld. No `sensitiveFields` or `raw` option widens these results. Reduce
financial records to task-relevant aggregates before returning them to a user.
`maxResultBytes`, `callAdmission` and the standard provider title/instructions
options remain available. No default admission budget is declared: account for
other integrations sharing the app when configuring one. Intuit documents
500 requests per minute per company and 10 per second per company/app in both
environments; after HTTP 429, wait at least 60 seconds. Local admission is per
runtime and cannot coordinate other deployments' spending.

## Google Meet

```ts
import { meet } from "@zackbart/connecta/providers/meet";

meet("meet", {
  purpose: "Team meetings, attendance and transcripts",
  serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON,
  subject: (identity) => accounts[identity.principal?.id ?? ""],
});
```

Enable the Google Meet REST API in a Google Cloud project. Create a service
account without project IAM roles and store its JSON key as a deployment
secret. A Workspace super administrator adds the key's numeric `client_id` to
Admin console → Security → Access and data control → API controls → Manage
Domain Wide Delegation (or extends the existing entry) with exactly
`https://www.googleapis.com/auth/meetings.space.created,https://www.googleapis.com/auth/meetings.space.readonly,https://www.googleapis.com/auth/meetings.space.settings`.
A grant can take up to 24 hours to apply. [OAuth mode](#gmail) instead takes
`{ oauth, authScope }` and requests exactly those three scopes; enable the
Google Meet REST API in the OAuth client's project. Google classifies
`meetings.space.created` and `meetings.space.readonly` as sensitive, so an
External consent screen needs Google's app verification for them;
`meetings.space.settings` is non-sensitive.

What each scope reaches, as Google documents it:

- `meetings.space.created` creates spaces and reads and manages only the
  spaces this OAuth client or service account created, including ending their
  conferences and managing their members.
- `meetings.space.readonly` reads every space, conference record, participant
  and artifact the user can access.
- `meetings.space.settings` reads and changes the settings of the user's own
  spaces, including ones created in Calendar or the Meet app.

`subject`, account mapping and refusals work as for the other Google products:
calls without a mapped account fail `auth_required`, and no tool argument
selects an account. A missing space or conference record and one the account
cannot see are indistinguishable.

`readOnly: true` lists as not callable and refuses `create_space`, `update_space`,
`end_active_conference` and hatch writes. There is no configurable sensitive
field set: attendee names, People user ids, partial phone numbers, dial-in
PINs, SIP codes and transcript text are requested data on both named tools and
the hatch. Meet cannot list a user's spaces; pair it with Calendar for the
meeting codes in events. Reading recording, transcript and smart-note files
needs a Drive or Docs connection and its scopes.

Gated capabilities. Google produces recordings, transcripts, smart notes and
attendance reports only where the organizer's Workspace edition and admin
policy allow them; smart notes also need Gemini. Only the meeting organizer,
not a co-host, sets auto recording, transcripts and smart notes, and
moderation restrictions apply only while moderation is on. Conference records
and transcript entries are deleted 30 days after a meeting ends. Space members
(co-hosts and people who join without knocking) are reachable only through the
hatch. As of Discovery revision 20261109 the reference marks no Meet method as
Developer Preview; the drift record re-checks this.

Named lists return Google's page sizes: conference records default 25 (at
most 100), participants and sessions 100 (at most 250), recordings, transcripts
and smart notes 10 (at most 100), transcript entries 25 (at most 50, with each
entry's text cut at 3 KiB and `truncated: ["items[].text"]`). Results target
192 KiB; vendor responses are bounded at 8 MiB. Hatch `query.pageSize` accepts
1–500 and Google lowers it to each method's maximum. Google supplies no
idempotency key, so a create, settings change or ended conference is attempted
once. Set `callAdmission` for the deployment's shared quota.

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

Create a private app in the workspace's Intercom Developer Hub and copy its
**access token** (Configure → Authentication). Save it in this connection's
credential slot through the operator UI; configure an encrypted vault as
described in [shared credentials](./auth.md#connect-a-shared-credential). The
single-secret field is `value`, sent as `Authorization: Bearer`. The token is
issued to the teammate who installed the app or last regenerated it, and
Intercom limits its conversation reads to that teammate's conversation access
as well as the app's scopes. Give the app read and write scopes for
conversations, and read scopes for the contacts, companies, tickets, tags,
teams, admins and help content the connection should read. OAuth is not
supported; the connection is always one shared token.

`region` selects the workspace's data-hosting host: `"us"` (default,
`https://api.intercom.io`), `"eu"` (`https://api.eu.intercom.io`) or `"au"`
(`https://api.au.intercom.io`). A token used against another region's host
fails as an authentication error. Every request sends `Intercom-Version: 2.18`,
the pinned contract, overriding the app's own version setting, and
`Accept: application/json`.

`admin` is the Intercom teammate every write acts as. A string is one numeric
admin id for every caller. A function receives the admitted identity, a person
or a declared agent (`identity.agent`), with the call's `signal`, and returns
that caller's admin id or `undefined`, which refuses the write before anything
is sent. It is never called for a call with no admitted caller or an open
deployment's anonymous requests; those writes fail `auth_required`. Find admin
ids with `GET /admins`. Every named write fills `admin_id` from this value;
no tool takes an `admin_id` argument, and the read hatch refuses any request
that names one. `admin` is required unless `readOnly: true`. The provider also
accepts `purpose`, optional `title`, `instructions`, `maxResultBytes`,
`members`, `callAdmission` and the common `readOnly` restriction.

Named writes: `reply_to_conversation` and `close_conversation` are
destructive. The customer receives a reply. A close sends Intercom's
`skip_notifications`, but Intercom documents that flag only as disabling
notifications, and a close can still trigger a satisfaction survey or a
Closed-state workflow message. `add_conversation_note`, `open_conversation`,
`snooze_conversation`, `assign_conversation`, `unassign_conversation`,
`tag_conversation` and `untag_conversation` are writes; open, assign and
unassign also skip notifications, and assigning or unassigning a closed
conversation reopens it. There is
no raw write hatch. A pool can grant the reads alone (`tools: ["support"]`
with `readOnly: true`) or exact write addresses alone, such as
`tools: ["support.add_conversation_note"]`.

`intercom_api_read` covers the reviewed reads of the pinned 2.18 contract,
including the read-only search POSTs for conversations, contacts, companies,
tickets and calls. Auth tokens, data connectors, the conversation stream
token, exports and downloads, the IP allowlist, teammate audit logs, Fin agent
runtime endpoints and call recordings are refused. Attachment, file-attribute
and call recording or transcript URLs are always withheld, and every string
in an admitted response, including subjects, translations and open
attribute maps, has credential-bearing link queries withheld while ordinary
links remain. Contact details are returned as customer data. GET lists that
page with `starting_after` return `page.nextCursor`; search bodies carry
their own `pagination.starting_after`. A conversation read without `query.page`
returns up to 500 newest parts and emits a warning when it reaches that cap. For
oldest-first paging, start with `query.page: 1`. For subsequent GET pages, pass
`page.nextCursor` as top-level `cursor`, keeping the path and other query
arguments including `per_page`, and omit `query.page` or `query.starting_after`
respectively.
Query arrays the contract declares `explode: false` are sent comma-joined.

Intercom's default limit for private apps is 10,000 calls per minute per
workspace, shared by every private app, metered in 10-second windows. The
default per-runtime admission is 1,667 calls in a rolling 10-second window
with concurrency 8, Connecta's choice; other apps share the vendor allowance,
so set `callAdmission` for the workspace's actual share. A 429 returns
`rate_limited` with Retry-After when Intercom sends it, otherwise a 10-second
hint. Requests have a 30-second deadline and an 8 MiB response ceiling.

Intercom's hosted MCP server stays a separate generic connection for
lookups: `remoteMcp()` at `https://mcp.intercom.com/mcp`
(`https://mcp.eu.intercom.com/mcp` in Europe) under a distinct id, as in
[Hosted vendor MCP servers](./integrating.md#hosted-vendor-mcp-servers). `intercom()` refuses the
removed hosted preset's `auth` option. See Intercom's
[REST API overview](https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis),
[authentication](https://developers.intercom.com/docs/build-an-integration/learn-more/authentication)
and [rate limiting](https://developers.intercom.com/docs/references/rest-api/errors/rate-limiting).
