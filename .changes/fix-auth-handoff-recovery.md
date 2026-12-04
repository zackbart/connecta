---
type: fixed
---

A native pool without programs no longer tells an agent to retry the original call after an OAuth handoff for a write whose outcome is unknown. An auth error that turns out to need reconciliation after its handoff was attached, such as a stale read that wrote downstream, now gets the handoff's re-read instructions and `nextAction` instead of retry advice, on hosts with and without URL elicitation. Native pools keep an auth error's `authorize_connector` action when no link is attached, and a carried link keeps its outcome-aware purpose. A program on a native pool keeps a read's `input_required_unsupported` direct call, addressed by its native tool name with its arguments, whether the program catches the failure or not.
