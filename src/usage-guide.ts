import { META_ROUTES } from "./agent-routes.js";
import { READ_PROGRAM_SOURCE } from "./tool-safety.js";
import { UNCOUNTED_GUEST_FUNCTIONS } from "./guest-functions.js";

/** Self-contained content for the usage skill; independent of skill registration. */
export const USAGE_SKILL = `---
name: usage
description: Choose the endpoint's call and result routes, and recover programs where available.
---

# Connecta usage

## Choose the route

Native callers: call a listed downstream tool with its schema, refresh or search through the host, and use read_result when listed.
On meta endpoints, route as the server instructions say. Read one account with ${META_ROUTES.read}: \`{ "address": "crm.get_account", "args": { "id": "acct_42" } }\`.
On a read-only endpoint search lists writes with \`callable: false\` and each
fails read_only_endpoint; tell the user. Use the served classification. Missing or conflicting read hints default to writes unless a deployment override sets the classification.
Where listed, ${READ_PROGRAM_SOURCE} refuses writes, marked \`callable: false\`.

## Programs: the global and the envelopes

The JavaScript sections apply only to endpoints listing a program tool.

Pass JavaScript \`async () => { ... }\`, no arguments. Do not shadow \`connecta\`.
No imports, require, filesystem, fetch, or timers.

\`connecta.call(address, args, { timeoutMs })\` and
\`connecta.call({ address, args, timeoutMs })\` return \`{ data, format }\`.
Parse \`format: "text"\` only when documented as JSON. Verify collection roots.

\`connecta.read("resource://id/"+encodeURIComponent(uri))\` returns \`{ contents }\` for advertised URIs.

Search/describe return \`{ tools }\`. Check \`catalogErrors\` and \`absence\`; \`stale: true\` tools use an older catalog, but calls check the live one. Search defaults to TypeScript \`signature\`; text schemas have \`schemaFormat: "text"\` and no .properties.
A \`readyCalls\` entry is a complete read: \`connecta.call(entry.address, entry.args)\`. Select the exact tool and
account/environment, inspect its schema, and supply its required keys and types.
\`accountUnspecified: true\`: no account matched. For a write, use the one the user named, otherwise ask; for a read, choose one or query each.

Discover an unfamiliar read and reduce its result:

\`\`\`js
async () => {
  const page = await connecta.search({ connector: "ci", query: "get_run" });
  if (page.catalogErrors.length || page.absence) return page;
  const tool = page.tools.find(t => t.name === "get_run");
  if (!tool) return { gap: "get_run unavailable" };
  const result = await connecta.call(tool.address, { runId: 42 });
  return result.format === "json" ? { status: result.data.status } : result;
}
\`\`\`

## Keep partial successes

Use Promise.allSettled to keep independent successes. Rejections retain \`code\`, \`message\`, \`retryable\`, and \`details\`. Branch on fields. Repair arguments before batching.

After verifying addresses and schemas, keep successful results alongside errors:

\`\`\`js
async () => Promise.allSettled([
  connecta.call("ci.get_run", { runId: 42 }),
  connecta.call("ci.get_job_logs", { jobId: "job_7" })
])
\`\`\`

Host-call budget exhaustion ends the run with budget_exceeded. Catch and
allSettled cannot recover it or return partial output. Bound batches before
starting them; every guest call except ${UNCOUNTED_GUEST_FUNCTIONS} spends host calls.
\`await connecta.budget()\` returns this run's \`{ hostCallsLeft, writesLeft, msLeft }\`;
a loop returns partial work and continuation before they run out. Search pages use row offsets (nextOffset); result pages use UTF-8 byte offsets (nextOffset). Downstream tool data uses its declared cursor when present.
Split remaining reads. Never replay writes for their output.

## Per-connector guides

Fetch a listed guide by its exact name with the skills tool, or
\`connecta.skill(name)\` inside a program; it returns \`{ name, text, format: "text" }\`.
\`guideRequired: true\` is advisory: read that guide first. connector_required and approval_required
remain after schema expansion; schema_truncated clears after exact describe.
Fetch for units, pagination, aliases, or sequences.

## Large results and recovery

Retained output includes resultId and may include nextAction. Failed retention or unpageable text may have neither; report unavailable output, never repeat a write.
Calls can return \`{ format: "paged", valueFormat, resultId?, totalBytes, hint }\` below
or at the 1 MiB transfer ceiling. Follow the hint. Whole JSON can be read and parsed
with \`connecta.result(id, { all: true })\` when its ceiling permits; otherwise page.
IDs last 15 minutes. Use zero-based \`{ page: 0 }\` or UTF-8 \`{ offset }\`, never both;
keep maxBytes fixed. Check \`hostCallsLeft\` and carry the offset and partial work into
later calls before the host-call limit. Reduce a page only when its boundary permits:

\`\`\`js
async () => {
  const page = await connecta.result("result-id", { offset: 0 });
  if (page.hasMore) return { text: page.text, nextOffset: page.nextOffset, hasMore: page.hasMore };
  const data = JSON.parse(page.text);
  return Array.isArray(data) ? { count: data.length } : data;
}
\`\`\`

\`write_outcome_unknown\`, \`writeOutcome: "unknown"\`, and \`reconciliationRequired: true\`
take precedence over generic sign-in or continuation advice. After recovery, reconcile
the target before any fresh write. Never rerun a writing program. Give the user any
approval link in the tool's words; an approved fresh call is a separate deliberate action.
Recovery args may be partial (argsRedacted) or absent (argsOmitted). Non-retryable errors need repair.
host_auth_required needs host connection repair; provider_permission_denied needs
resource-owner access. Auth failures carry the handoff in error.data; give it to the
user or operator.

## Output

Use \`connecta.emit(await connecta.call(address, args))\` for MCP rich output,
or \`for (const b of x.content ?? []) connecta.emit(b)\`. Both forward originals,
including resources and metadata; edits do not change them. Page oversized
native content with \`connecta.result(x.contentResult)\`.
Authored blocks accept text or base64 image/audio; images require canonical
base64 and PNG/JPEG/GIF/WebP MIME. Emit works without await, delivers on success,
and obeys byte/block budgets; text shares the return cap. Return reduced JSON.

`;
