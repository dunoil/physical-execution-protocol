# Gate 2 Report, Task Authorization and Lifecycle (22 Dec 2026)

Scope: Gate 2 only. No executor UI, evidence pipeline, GPS/photo
processing, marketplace, mainnet, real funds, paid services, or Stellar
transactions. The Gate 1 payment module was not imported, invoked, or
modified (SHA-256 before and after: 550a5b77...c930, unchanged; Gate 1
proof and report hashes also unchanged). Nothing committed or pushed.

## Created files
- lib/task.mjs: task model, strict validation, canonical task hashing,
  SQLite persistence, lifecycle with actor authorization, deterministic
  expiration, hash-chained audit log atomic with transitions, hashed
  API keys, coordinate protection view.
- lib/task-api.mjs: REST API (node:http), authenticated routes only.
- test/gate2.test.mjs: 16 acceptance tests.
- gate2/TASK-PROTOCOL.md, gate2/API.md, gate2/STATE-DIAGRAM.md,
  gate2/GATE2-REPORT.md, gate2/gate2-test-output.txt (raw output).

## Modified files
- .gitignore: added `gate2/*.db` runtime exclusion only. Source, tests,
  reports, and proof artifacts remain trackable.

## Mandatory amendments, how each is met
1. API keys stored as salted scrypt hashes, constant-time compare;
   test scans database and WAL bytes for plaintext keys, none present.
2. Task hashing uses deterministic canonical serialization, sorted keys
   recursively; key order does not change the hash, tested.
3. Audit hash-chain insert runs inside the same BEGIN IMMEDIATE
   transaction as the state transition; injected audit failure rolls
   back state and version, tested with a SQLite trigger.
4. Concurrent transitions use transaction protection plus optimistic
   version checking; two simultaneous accepts yield one 200, one 409,
   one ACCEPTED audit entry, tested over HTTP.
5. Deterministic expiration: CREATED/AVAILABLE at now >= deadline
   expire by sweep or lazily on publish/accept; expired acceptance is
   rejected and the task is EXPIRED, tested.
6. Exact coordinates only for owner and assigned executor; other
   authenticated principals get rounded coordinates, tested via API
   before and after acceptance.
7. Task hash covers agent identity, category, location, description,
   required photos, checklist, deadline, payment terms, and safety
   restrictions; mutation of each changes the hash, tested.
8. Payment terms immutable after creation; store and PATCH route both
   reject with TERMS_IMMUTABLE, tested.
9. Gate 3 states EVIDENCE_SUBMITTED, VERIFIED, SETTLED are rejected
   with GATE3_UNAVAILABLE in the store and through direct API requests,
   tested.
10. Database or audit-chain uncertainty fails closed: bad path, closed
    store, tampered audit entry, and tampered task material all reject
    without state change, tested.

## Test results
Gate 2: 16 tests, 16 pass, 0 fail, exit 0. Raw output in
gate2/gate2-test-output.txt. Coverage: valid creation and lifecycle,
duplicate idempotent creation, duplicate-key conflict, invalid
parameters and unknown fields, unauthorized agent and wrong role,
plaintext key absence, invalid transitions and actor authorization,
Gate 3 attempts, concurrent transitions, expiration and expired
acceptance, cancellation and dispute, terms immutability, restart
persistence, database unavailable fail-closed, hash consistency and
material-field sensitivity, coordinate protection, audit tampering,
atomic rollback, API end to end with party-only audit.

Preservation check: Gate 1 and 1.1 suites re-run locally, 12 pass,
0 fail. No live transactions were executed in Gate 2.

## Restart, concurrency, audit evidence
Restart: task created and published, store closed and reopened on the
same file, state, version, hash, and audit chain intact. Concurrency:
parallel HTTP accepts, exactly one winner, loser version conflict,
single ACCEPTED audit entry. Audit chain: verified before every write;
forged reason field detected as AUDIT_CHAIN_BROKEN and subsequent
transition refused with state unchanged.

## Limitations
- Single shared SQLite database on one machine, as Gate 1; separate
  database files per instance are unsafe and unsupported.
- Executor identity is an authenticated principal record only; no
  executor UI, onboarding, or identity verification in this gate.
- REJECTED is assigned-executor rejection; DISPUTED has no resolution
  path until a later gate. Evidence, verification, and settlement
  states are modeled but unreachable.
- API key registration is an operator/store function, not an API route;
  no key rotation or revocation yet.
- Audit chain verification is O(n) before each write; fine at MVP
  scale, needs checkpointing before large volumes.
- Rate limiting and TLS are deployment concerns, not implemented.
- Payment terms are validated and hash-bound only; no channel funding,
  signing, settlement, or refund occurs in Gate 2.

## Verdict
All mandatory Gate 2 acceptance tests pass. Gate 2 is passed, subject
to the limitations above. Gate 3 not started; permission required.
