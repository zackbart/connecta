---
type: fixed
---

When a custom connector is unavailable, its listing falls back to the catalog Connecta still holds fresh, marked stale. Before, the fallback worked only once that catalog had expired. Deleting a credential or invalidating a catalog while any fallback is being checked now always retires it.
