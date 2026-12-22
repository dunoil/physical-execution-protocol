# Gate 2 Task Protocol (22 Dec 2026)

Scope: backend task authorization and lifecycle for one category,
`public-location-verification`. No executor UI, no evidence pipeline, no
GPS or photo processing, no marketplace, no Stellar transactions. The
Gate 1 payment module is not imported or invoked; payment terms are
validated and bound into the task hash only.

## Task material (hashed, immutable)

```json
{
  "version": 1,
  "agentId": "agent-1",
  "category": "public-location-verification",
  "description": "Verify the storefront is open and photograph the exterior signage.",
  "location": { "latitude": -3.287697, "longitude": 114.61394,
                "radiusMeters": 100, "label": "Demo storefront" },
  "requiredPhotos": [{ "id": "front", "instruction": "Photograph the storefront front" }],
  "checklist": [{ "id": "open", "question": "Is the storefront open?", "answerType": "boolean" }],
  "deadline": "2026-12-23T00:00:00.000Z",
  "paymentTerms": { "baseUnits": "32000000", "allowanceSubcapUnits": "8000000",
                    "capUnits": "50000000",
                    "currency": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
                    "recipient": null },
  "safetyRestrictions": { "publicAccessOnly": true, "exteriorOnly": true,
                          "notes": "Public sidewalk only." }
}
```

Validation is strict: unknown or missing fields are rejected at every
level. Coordinates in range, radius 10-5000 m, 1-10 required photos and
1-20 checklist items with unique IDs, deadline in the future and at most
30 days out, `publicAccessOnly` and `exteriorOnly` must be true.
Payment terms: integer-string units, base positive, base + allowance
sub-cap <= cap, cap <= maximum budget (default 1,000,000,000 units =
100 USDC at 7 decimals), currency allowlisted (testnet USDC SAC by
default), recipient null or a Stellar `G...` address.

## Task hash

SHA-256 over deterministic canonical serialization (object keys sorted
recursively, arrays in order, -0 normalized) of the full material above,
including agent identity, location, description, required photos,
checklist, deadline, payment terms, and safety restrictions. Any material
change changes the hash. Stored material is re-hashed on every read and
transition; mismatch fails closed.

## Immutability and idempotency

Payment terms, and the whole material, are immutable after creation.
There is no update path; a materially different task must be created.
Creation is idempotent per (agent, Idempotency-Key): same key and same
material returns the original task, same key with different material is
a conflict. Task IDs are server-generated UUIDs.

## Authorization

Principals (agents, executors) authenticate with an API key stored only
as a salted scrypt hash, never plaintext, compared in constant time.
Every transition checks actor role and identity: owner agent publishes
and cancels, any authenticated executor accepts, only the assigned
executor starts or rejects, owner or assigned executor may dispute.
Expiry is system-only.

## Coordinates privacy

Exact coordinates are returned only to the owner agent and the assigned
executor. Other authenticated principals see coordinates rounded to two
decimals with `exactCoordinatesWithheld: true`.

## Expiration

Deterministic: a CREATED or AVAILABLE task with `now >= deadline` is
expired. A publish or accept attempt at or after the deadline atomically
moves the task to EXPIRED and is rejected; `expireDue()` sweeps due
tasks. Expired tasks can never be accepted.

## Audit log

Every creation and transition appends a hash-chained audit entry
(seq, task, actor, from/to state, reason, prev hash, timestamp) inside
the same SQLite transaction as the state change, so chain update and
transition commit or roll back together. The chain is verified before
every write; tampering or unreadable audit state fails closed.

## Concurrency and persistence

Single shared SQLite database (WAL, synchronous FULL, busy timeout),
`BEGIN IMMEDIATE` transactions, and optimistic version checking on every
transition: concurrent transitions have exactly one winner, losers get a
version conflict. Separate database files per instance are unsafe, as
documented for Gate 1. Database or audit uncertainty fails closed.
