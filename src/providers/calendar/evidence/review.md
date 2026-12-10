# Calendar review

- `https://www.googleapis.com/auth/calendar` is the only scope that covers sharing rules, calendar administration and events together.
- `acl.insert` is destructive because sharing a calendar discloses its events. The watch methods and `channels.stop` are refused: a push channel delivers to a caller-supplied webhook and returns a channel token.
- `events.patch` replaces the whole `attendees` array, and a stale `If-Match` ETag answers 412 ([version resources](https://developers.google.com/calendar/api/guides/version-resources)). `attendeesOmitted: true` with only the user's own entry updates just that participant's response ([Event resource](https://developers.google.com/calendar/api/v3/reference/events)).
- Google documents no idempotency key. `conferenceData.createRequest.requestId` deduplicates only conference creation.
- A conference entry point's `accessCode`, `passcode`, `password` and `pin` are a third-party conference's join secrets and are withheld. `meetingCode` is visible in every guest's Meet link and `conferenceData.signature` is Google's integrity check over conference data; both are kept.
- In a free/busy reply, `groups[id]` holds a group's member calendar ids or its errors (such as `groupTooBig`); member busy intervals are under `calendars`.
- Calendar answers 404 alike for an unknown id and one the user cannot see.
