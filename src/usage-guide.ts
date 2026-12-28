import { META_ROUTES } from "./agent-routes.js";
import { READ_PROGRAM_SOURCE } from "./tool-safety.js";
import { UNCOUNTED_GUEST_FUNCTIONS } from "./guest-functions.js";

/** Self-contained content for the usage skill; independent of skill registration. */
export const USAGE_SKILL = `---
name: usage
description: Choose call and result routes; recover programs where available.
---

# Connecta usage

## Choose the route

Native callers: call listed tools by schema via host search; use read_result when listed.
Else follow the server instructions. Read one account with ${META_ROUTES.read}: \`{ "address": "crm.get_account", "args": { "id": "acct_42" } }\`.
On a read-only endpoint search lists writes with \`callable: false\` and each
fails read_only_endpoint; tell the user. Missing or conflicting read hints mean a write unless overridden.
Where listed, ${READ_PROGRAM_SOURCE} refuses writes, marked \`callable: false\`.

## Programs, where listed

Pass JavaScript \`async () => { ... }\`, no arguments. Do not shadow \`connecta\`.
No imports, require, filesystem, fetch, or timers.

\`connecta.call(address, args, { timeoutMs })\` and
\`connecta.call({ address, args, timeoutMs })\` return \`{ data, format }\`.
Parse \`format: "text"\` only when documented as JSON. Verify collection roots.

\`connecta.read("resource://id/"+encodeURIComponent(uri))\` returns \`{ contents }\` for advertised URIs.

Search/describe return \`{ tools }\`. Check \`catalogErrors\` and \`absence\`; \`staleListings\`, \`stale: true\`: older catalogs; proceed, calls check live. Search defaults to TypeScript \`signature\`; text schemas have \`schemaFormat: "text"\` and no .properties.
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
  return result.format === "json"
    ? { status: result.data.status, jobId: result.data.failedJobId } : result;
}
\`\`\`

## Keep partial successes

Use Promise.allSettled to keep independent successes. Rejections retain \`code\`, \`message\`, \`retryable\`, and \`details\`. Branch on fields. Repair arguments before batching.

Read JSON and text after verifying addresses and schemas:

\`\`\`js
async () => {
  const settled = await Promise.allSettled([
    connecta.call("ci.get_run", { runId: 42 }),
    connecta.call("ci.get_job_logs", { jobId: "job_7" }),
    connecta.call("ci.get_run", { runId: "wrong-type" })
  ]);
  return settled.map(s => s.status === "rejected"
    ? { error: s.reason.code, retryable: s.reason.retryable }
    : s.value.format === "text"
      ? { text: s.value.data.split("\\n").filter(line => line.startsWith("ERROR")) }
      : { status: s.value.data.status });
}
\`\`\`

Passing the host-call budget is an uncatchable budget_exceeded with no output;
finished reads may keep a \`resultId\` in \`calls\`. Bound batches before
starting them; every guest call except ${UNCOUNTED_GUEST_FUNCTIONS} spends host calls.
\`await connecta.budget()\` returns this run's \`{ hostCallsLeft, writesLeft, msLeft }\`;
a loop returns what it has, with a cursor, before they run out. Search offsets count rows; result offsets, UTF-8 bytes.
Split remaining reads. Never replay writes for their output.

## Per-connector guides

Fetch a listed guide by its exact name with the skills tool, or
\`connecta.skill(name)\` inside a program; it returns \`{ name, text, format: "text" }\`.
\`guideRequired: true\` is advisory: read that guide first. connector_required and approval_required
remain after schema expansion; schema_truncated clears after exact describe.
Fetch for units, pagination, aliases, or sequences.

## Large results and recovery

Without resultId or nextAction, output is unavailable; never repeat a write.
Calls can return \`{ format: "paged", valueFormat, resultId?, totalBytes, hint }\` below
or at the 1 MiB transfer ceiling. Follow the hint. \`connecta.result(id, { all: true })\`
reads whole JSON when its ceiling permits; otherwise page.
IDs last 15 minutes. Use zero-based \`{ page: 0 }\` or UTF-8 \`{ offset }\`, never both;
keep maxBytes fixed. When a handle's hint offers the loop, read and reduce the result
in one program and leave maxBytes unset. Otherwise read the pages the hint allows,
return the reduction with nextOffset before the host-call limit, and resume by
resultId in a new program. This example assumes a result documented as JSON:

\`\`\`js
async () => {
  let text = "", offset = 0, page;
  do {
    page = await connecta.result("result-id", { offset });
    text += page.text;
    offset = page.nextOffset;
  } while (page.hasMore);
  return JSON.parse(text).items.map(item => item.id);
}
\`\`\`

\`write_outcome_unknown\`, \`writeOutcome: "unknown"\`, and \`reconciliationRequired: true\`
override sign-in or continuation advice. After recovery, reconcile
the target before any fresh write. Never rerun a writing program. Give the user any
approval link in the tool's words; a call after approval is new.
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
