---
type: fixed
---

The operator UI moves focus to the No access heading when a bearer token entered on the sign-in gate is denied, to the member page heading after a member's bearer sign-in, and to the heading of the page that replaces the role-pending page or the Cloudflare Access gate after Retry. Focus lands only when it was lost, so a control the operator moved to in the meantime keeps it, and a slow admission past the read deadline still lands when it arrives. Only the read a sign-in or Retry starts can land focus, so a later background or return-to-tab read never moves it.
