# Slides review

- A thumbnail's `contentUrl` opens as the requester for about 30 minutes, so the generic thumbnail operation is refused and only `get_slide_thumbnail` returns one. `Image.contentUrl`, `SheetsChart.contentUrl` and `StretchedPictureFill.contentUrl` carry the same capability and are withheld.
- `Link.url`, `Image.sourceUrl` and the permission-dependent `Video.url` are ordinary data.
- Deck and comment mutations save separately, and Google may report no `commentUpdateState`.
