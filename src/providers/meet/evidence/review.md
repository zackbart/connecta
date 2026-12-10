# Meet review

- No method is refused: each acts only on spaces the user owns or this app created, which Google enforces per scope.
- Members' `pageSize` maximum is 500, and Google coerces larger sizes per method; a members batch takes at most 500 updates.
- `meetingUri`, `meetingCode`, SIP access codes and phone PINs are join details the organizer shares with invitees and Calendar already shows. They admit one person to one meeting under the space's access type, so they are kept.
- Drive and Docs destinations are file ids and browser links opened with the reader's own access; no response carries a vendor-minted signed URL.
- Artifacts exist only where the organizer's Workspace edition, admin policy and, for smart notes, Gemini allow.
- Meet cannot list spaces, so an uncertain `create_space` cannot be reconciled by a read.
