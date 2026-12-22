# Gate 4 Settlement API
Auth: x-principal-id + x-api-key (agent/executor), Idempotency-Key header on fund/settle/close-refund.
POST /v1/tasks/:id/fund (owner agent, ACCEPTED only)
POST /v1/tasks/:id/start (assigned executor, funding CONFIRMED required) {expectedVersion}
POST /v1/tasks/:id/settle (owner agent) {packageId, allowanceAuthorizedUnits}
POST /v1/tasks/:id/close-refund (party, CANCELLED/EXPIRED/REJECTED funded tasks)
GET /v1/tasks/:id/receipt (party only, uniform 404 otherwise)
POST /v1/evidence/:packageId/operator-review (x-operator-id + x-operator-key) {decision, reason}
Payment requires VERIFIED + CONSISTENT. Presence claims never trigger payment.
