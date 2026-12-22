# Threat Model Addendum, Gate 4.1

- Duplicate funding after crash: deterministic task/terms-bound salt
  and pre-derived contract ID persisted with intent; recovery probes
  ledger instance + Horizon deploy tx by salt/channel before retry;
  UNKNOWN fails closed; same-salt redeploy cannot create a second
  channel or second cap transfer. Residual: deploy tx older than the
  Horizon scan window stays UNKNOWN for operator reconciliation.
- Channel reuse across tasks/altered terms: identity derivation binds
  task id, task hash, recipient, currency, base, sub-cap, cap; unique
  DB index on FUND channel identity; persisted identity mismatch
  fails closed.
- Receipt forgery: Ed25519 issuer signature over canonical body;
  trust only via independently pinned public key; embedded key is not
  trust. Residual: ephemeral demo issuer and no rotation/revocation
  until operator key management is configured.
- Receipt arithmetic attacks: integer smallest-unit validation,
  sub-cap/cap/refund equations, asset/issuer/SAC binding enforced
  even for validly signed receipts, so a compromised or buggy issuer
  cannot make inconsistent amounts verify.
- Presence claims: unchanged, payment settles on CONSISTENT metadata
  verification only.
