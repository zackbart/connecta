---
type: fixed
---

A sent credential whose text held part of a prompt's input key, such as an access token containing `connecta`, no longer renames the key of the connection prompt or of a relayed downstream prompt. A client answering under the key it was shown is now heard: a decline of the connection prompt ends the call instead of running the read again and prompting again, and a relayed decline reaches the downstream. Credentials that spell such a key are still redacted wherever else they appear.
