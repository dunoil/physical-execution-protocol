# Long-Pending Transaction Policy (Gate 1.1, 22 Dec 2026)

Core rule: never blindly resubmit a transaction whose submission status is
uncertain. A signed Stellar envelope has a deterministic hash; the hash is
recorded in the submissions table before or at submission time, and all
recovery is lookup by that exact hash. There is no replacement-transaction
mechanism, and none may be added merely to clear a pending state.

## States

1. Submitted: envelope signed, hash recorded, send attempted or in flight.
   Operator action: none. Wait, then reconcile by hash.
2. Pending confirmation: Horizon lookup returns not-found, empty, or errors
   (timeout, unavailable). This means unknown, not failed. Operator action:
   retry the lookup only, with backoff (suggested 5s, 15s, 60s, then every
   5 minutes). Never resend the envelope, never build a replacement, never
   authorize a new commitment that assumes this one failed. Channel stays
   locked for settlement purposes while a close is pending.
3. Confirmed: Horizon returns the hash with successful=true. Operator
   action: record confirmed, reconcile balances and channel state, then
   mark settled if it was a close. Terminal.
4. Failed: Horizon returns the hash with successful=false. The transaction
   is definitively dead on chain and consumed its sequence number. Operator
   action: record failed, investigate the failure code, and only then may a
   new, separately authorized transaction be constructed with a fresh
   sequence number. This is not a resubmission of the old envelope.
5. Unknown: submission response was lost and no hash was recorded, or the
   local record itself is in doubt. Operator action: fail closed. Do not
   sign anything new for that channel. Recover the hash from logs or the
   signed envelope if it exists anywhere; if it cannot be recovered, treat
   as expired/unrecoverable below and escalate to a human. Unknown is the
   most dangerous state and must be made impossible by recording the hash
   before sending, which the current flow does.
6. Expired or otherwise unrecoverable: pending beyond the envelope time
   bounds plus a safety margin (suggested: maxTime passed by more than
   1 hour and repeated Horizon lookups still not-found), or sequence number
   provably consumed by another confirmed transaction. Operator action:
   human review required. Verify on Horizon and an explorer that the hash
   never landed, verify account sequence and channel state directly, record
   the evidence, and only with documented human approval mark the submission
   expired and authorize a fresh transaction. Automated expiry is forbidden.

## Invariants

- Lookup retries are unlimited and safe; envelope resends are forbidden
  while status is pending or unknown.
- A pending close blocks new authorizations above the closing amount and
  blocks any second close attempt.
- Every state transition is recorded with timestamp and evidence source.
- If Horizon is unavailable, the state is pending, never failed.
