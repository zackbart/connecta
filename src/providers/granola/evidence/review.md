# Granola review

- The [API introduction](https://docs.granola.ai/introduction) documents a 25-request/5-second burst, 5 requests/second sustained, 429, and HTTP 413 `TRANSCRIPT_TOO_LARGE` recovered through the paginated transcript endpoint. Notes need both a generated summary and a transcript to be listed.
- A missing note, an inaccessible one and an unsummarized one all answer 404.
- The REST API has no key-type introspection, so a supplied key cannot be verified as workspace-owned. [MCP](https://docs.granola.ai/help-center/sharing/integrations/mcp#how-to-connect) takes individual OAuth, not API keys, and no REST operation implements its natural-language search.
- `NoteAttachment.url` grants anyone holding it access, so the whole value is withheld. `Note.web_url` requires Granola access and is kept.
- The candidates `private_notes_text`, `private_notes_markdown` and `space_membership` are note content and membership metadata, not credentials; private notes are null for workspace keys.
