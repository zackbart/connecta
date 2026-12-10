# People review

- `contacts` covers contacts and groups and supersedes `contacts.readonly`; `contacts.other.readonly` covers other contacts (copying one needs both); `directory.readonly` covers the directory. The five `user.*.read` scopes plus `userinfo.profile` let `people/me` return the user's own emails, phones, addresses, birthday, organizations and profile.
- `otherContacts.search` accepts only `emailAddresses`, `metadata`, `names` and `phoneNumbers` in its mask; `otherContacts.list` also accepts `photos`. Both searches cap `pageSize` at 30 and return no continuation.
- `pageSize` ranges: 1–1000 for connections, contact groups, other contacts and the directory list, 1–500 for directory search.
- Google requires every parameter to match while paging, including page size.
- `people.updateContact` needs `person.metadata.sources` to name the CONTACT source with that source's etag, not the person etag; a stale revision fails with FAILED_PRECONDITION.
- `clientData` is key/value storage other applications write, so its values are withheld. `photos[].url` and `coverPhotos[].url` may be shareable destinations and are withheld.
- Directory calls answer 400 or 403 for accounts outside Google Workspace and where the domain hides the directory.
- A profile the account cannot see and a missing one both answer 404.
