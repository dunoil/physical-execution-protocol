# Gate 2 State Diagram

```
                 owner publish            executor accept         assigned start
  CREATED --------------------> AVAILABLE ----------------> ACCEPTED ------------> IN_PROGRESS
     |                             |                           |                        |
     | owner cancel                | owner cancel              | assigned reject        | party dispute
     v                             v                           v                        v
  CANCELLED                     CANCELLED                   REJECTED                  DISPUTED
     |                             |                           |
     | system expiry               | system expiry             | party dispute
     v                             v                           v
  EXPIRED                       EXPIRED                     DISPUTED
```

Gate 3 states exist in the model but are unreachable in Gate 2:

```
  IN_PROGRESS -x-> EVIDENCE_SUBMITTED -x-> VERIFIED -x-> SETTLED
                    (Gate 3, GATE3_UNAVAILABLE through all Gate 2 routes)
```

Rules:
- Expiry applies only to CREATED and AVAILABLE at `now >= deadline`,
  deterministically, by sweep or lazily on publish/accept attempt.
- ACCEPTED records the executor; only that executor may start or reject.
- DISPUTED may be entered by the owner agent or assigned executor from
  ACCEPTED or IN_PROGRESS. Dispute resolution is a later gate.
- REJECTED, CANCELLED, EXPIRED, DISPUTED are terminal in Gate 2.
- Every transition requires the current optimistic `version` and writes
  a hash-chained audit entry in the same transaction.
