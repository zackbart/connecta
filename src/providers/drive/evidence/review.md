# Drive review

- Discovery marks permission `emailAddress` and `domain` output-only, but creating a user, group or domain permission needs them. `permissions.create` is refused in favor of `share_file` rather than trusting that schema.
- `backgroundImageLink` is a short-lived shared-drive image URL that conveys private content, so it is withheld like `webContentLink`, `exportLinks`, `thumbnailLink` and revision `downloadUrl`.
