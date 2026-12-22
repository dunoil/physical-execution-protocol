# Gate 3 Verification Methodology (rule version gate3-rules-1)

Deterministic server-side rules, result written once:
manifest hash, task binding, stored-file hash re-check, duplicate
photo hash across packages, capture time not before task creation,
not after submission (+5 min tolerance), not after deadline+grace,
claimed coordinates within radius (borderline to 1.5x radius is
NEEDS_REVIEW, beyond is OUTSIDE_RADIUS).
Outcomes: CONSISTENT, INCONSISTENT with reason codes, NEEDS_REVIEW.
No AI image verification. GPS/timestamps/hashes are consistency
signals, not proof of physical presence.
