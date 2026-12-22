# Gate 3 Evidence Protocol

Public-location verification only. Exterior photography from publicly
accessible places, no trespassing, no people as subject, executor
attestation required at submission.

Semantics (never conflated):
- File integrity: SHA-256 proves bytes unchanged since submission.
- Metadata consistency: GPS, timestamps, radius, checklist agree,
  assessed probabilistically.
- Physical presence: NOT proven. "Physically verified" is never used.
  VERIFIED means evidence passed consistency verification.

Package: immutable once submitted. Manifest is canonical serialization
of task hash, executor, photo hashes by slot, checklist answers,
claimed coordinates, capture timestamps, submission time. Manifest
hash binds evidence to the exact task. Rejected packages remain
historical; resubmission is a new version. Photos JPEG/PNG only, full
decode validation in bounded workers, exact required slots.

Lifecycle: IN_PROGRESS -> EVIDENCE_SUBMITTED (assigned executor) ->
VERIFIED (system CONSISTENT) or back to IN_PROGRESS (INCONSISTENT with
reason codes) or stays EVIDENCE_SUBMITTED (NEEDS_REVIEW, operator-only
explicit review). DISPUTED by either party with mandatory reason from
ACCEPTED, IN_PROGRESS, EVIDENCE_SUBMITTED, VERIFIED. SETTLED
unreachable. Accepted/in-progress tasks expire at deadline + 15 min
grace; evidence window closes at the same instant.

Retention: files deleted 90 days after terminal state or 30 days after
verification, whichever later, never while DISPUTED. Deletion audited;
hashes, manifest, checklist, audit metadata retained. Photographs and
exact coordinates never go on-chain; Gate 3 has no chain contact.
