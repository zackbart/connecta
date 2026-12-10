# Planning Center review

The ten pinned source documents hold 1,753 operations. Composition omits People
`send_verification`, whose path is empty; it needs a corrected vendor route
before it can be reviewed.

## Refusals

- Publishing `generate_download_url` mints a private signed link with no declared fields; signature-parameter rules cannot cover opaque path or token links.
- Webhooks `rotate_secret` returns a new signing key that is always withheld, so the receiver could never be updated.
- While a product is excluded, People lists, rules, conditions and results are refused: a list evaluates its conditions, Giving ones included, at read time. Workflow cards are stored People records and stay readable.

## Value safety

- Webhook subscription `authenticity_secret`, Services organization `secret` and Services Person `ical_code` (private calendar-feed access) are credentials.
- Webhook Event `payload` is string-encoded JSON, and delivery `request_body`, `response_body`, `request_headers` and `response_headers` are opaque stored strings that include third-party content, so whole values are withheld.
- Groups Resource `file_download_url`, Services Attachment `url` and `thumbnail_url`, AttachmentActivity `attachment_url` and SongbookStatus `url` are private download destinations. Attachment `linked_url` and Groups `link_url` are user-supplied links.
- Scanner false positives: Services Person `signature` is profile text, Arrangement `alternate_keys` and `/keys` links are musical keys, `assign_tags` and `assign_campuses` are assignment actions, and PersonalAccessToken exposes no token value.

## Errors and totals

- 403 means denied resource access and 404 means not found in every pin. Only People declares 409 `NotUniqueError` (duplicate record).
- `meta.total_count` is the collection count, distinct from the page's `meta.count`; the [Ruby client](https://github.com/planningcenter/pco_api_ruby) shows 409 total records on a 25-record page.
