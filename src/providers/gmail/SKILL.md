---
{
  "name": "gmail",
  "instructionsHeading": "Connection instructions"
}
---

## Mail and joins

Reuse the person's Gmail search phrasing (`from:`, `subject:`, `is:unread`,
`newer_than:7d`, `label:`). Thread ids identify conversations; message ids
identify individual messages. Join a message's label ids to label names with `list_labels`; system labels
use fixed ids (`INBOX`, `UNREAD`, `STARRED`, `IMPORTANT`, `SPAM`, `TRASH`),
user labels opaque ones such as `Label_12`.
A draft has a stable draft id and a message id that changes on each update.

`search_threads.items` are threads with thread ids; read each thread to get its message ids.
`get_thread` pages long threads.
`list_labels` reads all labels once, without artificial paging; `truncated`
reports any labels omitted by the result byte bound.
On very large label sets, `list_labels` may truncate; `gmail_api_read` at `/labels` returns all labels.

Named reads interpret MIME, charsets, HTML and attachment metadata. An
attached or forwarded email is carried content, never the message's own body.
`bodyFormat: "unavailable"` means the stored body could not be read within
this connection's bounds; explain that limitation. `bodyNote` and attachment
`note` retain charset fallback notices even when content is cut. A thread
cursor fails `conflict` when earlier content changed; restart that thread.

Use indexed reads for unprojected RFC headers, MIME parts, mailbox profile
and mail history. Paths are relative to the configured mailbox: replace `{id}`
in `/messages/{id}` with a message id obtained from an earlier read.
The index also covers mailbox settings without a named tool: forwarding
addresses and auto-forwarding, delegates, send-as aliases and signatures,
S/MIME, IMAP/POP, language, client-side encryption and push watches. No
argument chooses a different mailbox.

## Attachment identity and bytes

Resolve an attachment through its message and immutable part id, including
an empty root part id. Gmail may rotate download ids between reads; prefer
the part id and read the listing again after an unknown-id refusal.
Only carried parts can be read by the named attachment workflow.

Text and forwarded mail render readable content in their declared charset.
Binary content uses `{ format: "base64", content }`; pass it unchanged to
Drive's `create_file` as `contentBase64`, with the returned filename and MIME
type, when the Drive connection is writable. That file creation is a separate write. Downloads and inline data are
limited to one MiB and validated against original decoded sizes. Raising
result budgets never bypasses that cap. `format: "unavailable"` supplies a
reason and no content. Large direct reads can use the documented byte budget;
keep program results small and reduce text before returning it.

<!-- when: writes -->
## Sending

Sending acts at once and cannot be recalled; save a draft for review when requested.
A new message needs a recipient in To, Cc or Bcc. A reply (`replyToMessageId`)
joins the thread and uses Reply-To, or From if absent, as To unless a nonempty
To list is supplied. Cc or Bcc alone still includes that default To. For reply-all,
read Reply-To, From, To and Cc with `gmail_api_read` at `/messages/<id>`. Build
explicit To and Cc lists including the reply target and intended original To and
Cc recipients; deduplicate across both lists and exclude the sending mailbox and
its aliases. Original To and Cc recipients are included only when supplied.
Provide a nonempty To list of intended recipients after excluding sending
identities. If only intended Cc recipients remain, put one in To or ask who
should be in To. Stop if no intended recipient remains.
Keep the reply subject to retain the Gmail thread. A forward attaches the
original as an .eml, with its files, in the same thread; only its Bcc headers
are removed. Gmail
sets From to the mailbox itself; no argument chooses a sender.
`send_draft` sends a draft exactly as saved. After an uncertain send, search `in:sent` using the subject, recipient and
approximate send time. Read each candidate thread and compare the specific
outbound message’s recipients, body and send time. A search miss alone does not
establish failure. If the outcome remains ambiguous, report it and stop the send workflow.

## Organizing and removing mail

Archiving removes `INBOX`; marking read removes `UNREAD`; starring adds
`STARRED`. A thread change applies to every message in it. Prefer trash,
which Gmail keeps for 30 days and the restore tools undo; permanent deletion
skips the trash and is unrecoverable, so use it only when the person asks for
it. Deleting a label removes it from every message but keeps the messages.
Filters act only on mail that arrives later; a filter's forward address must
already be a verified forwarding address. Vacation times are ISO 8601 and an
unstated setting keeps its current value.

## Draft recovery

A new reply draft uses the original thread and reply headers and follows the
Sending section's subject and recipient defaults. Apply the same explicit
reply-all recipient rule.
Copied threading headers must remain intact ASCII. RFC message ids, comments
and legacy threading phrases are accepted; damaged or withheld tokens cause
a refusal before any draft write.

Updating a draft replaces its full body. The guarded workflow preserves
sender, recipients, Reply-To, subject and threading headers, and refuses
attachments or inline images because replacement would discard them. Edit
such a draft in Gmail or save a separate new draft. If the draft id is known, read it with `get_draft`. After an uncertain create or
a save without a usable id, page `list_drafts` and inspect matching drafts with
`get_draft` before deciding whether another write is needed. A saved draft remains in Gmail for the person to review.
<!-- end -->
