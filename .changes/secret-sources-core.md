---
type: added
---

Shared credential fields can be bound to an entry in an external secret store instead of holding a stored value. Configure stores in `secretSources`, each with a unique `id`, a `title`, a `scheme` and an `allow` list of vaults or reference prefixes, and bind a field through `PUT /ui/credentials/<id>` with `binding` or `bindings`. Connecta resolves each reference once per request inside the credential read, redacts resolved values like stored ones, refuses values shorter than 8 characters, and maps store failures to `auth_required` or retryable `unavailable` without exposing the reference or the store's text. Only maintainers can bind, only on shared credentials, and bindings live beside values in the same encrypted record. The `SecretSource` contract, `SecretSourceError` and the `checkSecretSource` conformance suite are exported; `encryptedCredentialVault` gains `setBound` and returns bindings from `snapshot`. No store-specific source ships yet.
