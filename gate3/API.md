# Gate 3 Evidence API

All routes authenticated (x-principal-id, x-api-key). Forbidden and
nonexistent evidence/tasks return uniform 404.

- POST /v1/tasks/:id/evidence (multipart, assigned executor only)
  Parts: metadata JSON {checklistAnswers, claimedLatitude,
  claimedLongitude, attestation, captureTimes{slotId:ms}} plus one file
  part per required slot named by slotId. Header Idempotency-Key.
  Streaming limits: 5 MB/file, 20 MB total, aborted while receiving.
  201 package, 200 idempotent replay.
- GET /v1/tasks/:id/evidence (party only) list packages.
- GET /v1/evidence/:packageId (party only).
- GET /v1/evidence/:packageId/photos/:slotId (party only, private
  no-store, hash re-verified before serving, never static).
- POST /v1/evidence/:packageId/verify (party trigger; executor cannot
  verify own evidence 403; result is server-computed, agent cannot
  alter it). NEEDS_REVIEW resolution is operator-only, no API route.
