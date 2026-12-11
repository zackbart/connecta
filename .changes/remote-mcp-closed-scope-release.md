---
type: fixed
---

A remote MCP connector's request scope, once closed by its request owner or by `closeScope`, keeps none of its connection while the request object is still referenced, for every auth type: its downstream client, transport and catalog, and for an OAuth connector also the OAuth provider its connection attempt used, are collectable from the close on. An open scope keeps its connection as before.
