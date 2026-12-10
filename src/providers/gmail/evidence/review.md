# Gmail review

## Classification and scopes

- `filters.create` is destructive: a filter can trash, forward or relabel future mail. `watch` starts or replaces the mailbox's Pub/Sub push channel. `messages.import` is SMTP delivery as far as Gmail's classification goes.
- `https://mail.google.com/` is the only Gmail scope that admits `messages.delete`, `threads.delete` and `batchDelete`. Settings writes such as `updateImap`, `filters.create`, `delegates.create` and `forwardingAddresses.create` accept only a settings scope, and administrative settings need domain-wide delegation.

## Value safety

- Withheld: `smtpMsa.password` (documented write-only), S/MIME `pkcs12` and `encryptedKeyPassword`, and CSE `kaclsKeyMetadata.kaclsData` (the KACLS-wrapped private key).
- Kept: send-as `signature` (HTML user content), S/MIME `pem` (a public certificate chain), and CSE key metadata ids and URIs.
- Send-as requests can carry an SMTP password, so their vendor error text is withheld.

## Vendor behavior

- Gmail sets `From` to the mailbox; a draft update keeps the draft's sender.
- Gmail threads a sent message by `threadId`, matching `References` and subject ([threading](https://developers.google.com/workspace/gmail/api/guides/threads)). Replies set `In-Reply-To` and `References` per [RFC 5322 section 3.6.4](https://www.rfc-editor.org/rfc/rfc5322.html#section-3.6.4); copied ids accept the obsolete forms of [section 4.5.4](https://www.rfc-editor.org/rfc/rfc5322.html#section-4.5.4).
- A forwarded `message/rfc822` entity must use a 7bit or 8bit identity encoding ([RFC 2046 section 5.2.1](https://www.rfc-editor.org/rfc/rfc2046.html#section-5.2.1)). The whole original travels base64url inside one JSON request.
- Adjacent RFC 2047 encoded words are read with the whitespace between them removed ([RFC 2047 section 6.2](https://www.rfc-editor.org/rfc/rfc2047.html#section-6.2)), so raw-message admission scans both forms.
- `settings.updateVacation` replaces the whole resource.
- `batchModify` and `batchDelete` take at most 1,000 ids and answer with an empty body.
