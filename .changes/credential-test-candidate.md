---
type: fixed
---

A credential test hook that reads `ctx.credential` now sees the credential under test. Test and save no longer lets such a hook check the previously saved value and record the untested candidate as verified.
