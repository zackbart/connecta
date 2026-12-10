# Intercom review

## Regenerating the conversion

Intercom publishes its OpenAPI description only as YAML, in
[intercom/Intercom-OpenAPI](https://github.com/intercom/Intercom-OpenAPI).
`openapi.document.json` is that YAML parsed with `yaml` (no alias limit), with
every `example` and `examples` key removed except where a schema's `properties`
names such a field, serialized with two-space indentation and a trailing
newline. To move the pin, convert the new YAML the same way, update `digest`,
`revision` and `url` in `openapi.json`, then run
`pnpm run providers:spec --provider intercom`, `pnpm run providers:generate` and
`pnpm run providers:check --record --provider intercom`.

## Vendor behavior

- A plain comment reply reopens a closed conversation, and assigning or unassigning a closed conversation reopens it unless `skip_reopen` is set.
- Attachment URLs download without authentication and file attribute URLs are temporary, so `part_attachment.url`, `file_attribute.url` and the call recording and transcription URLs are withheld.
- `email_address_headers` and `otp_email_verification_failed.reason` are customer data and event metadata, not credentials.
- Without `page`, a conversation read returns the 500 most recent parts and `conversation_parts.total_count` counts only those. With `page`, parts come oldest first.
- Search pages through `pagination.starting_after` inside the request body, which the hatch's paging adapters do not bind.
- Intercom documents no authentication-before-execution for writes.
