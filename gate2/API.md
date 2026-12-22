# Gate 2 REST API

Base: `createTaskApiServer(store)` from `lib/task-api.mjs` (node:http, no
new dependencies). Every route requires authentication headers:

```
X-Principal-Id: agent-1
X-Api-Key: <key>
```

Keys are stored only as salted scrypt hashes. Missing or invalid
credentials return `401 UNAUTHORIZED`. Errors are JSON:
`{ "error": { "code": "...", "message": "..." } }`.

## Routes

### POST /v1/tasks (agent only)
Headers: auth + `Idempotency-Key` (8-200 chars, required).
Body: task payload per TASK-PROTOCOL.md, strict fields.
Returns `201 { task, idempotentReplay: false }`, or `200` with
`idempotentReplay: true` for an identical retry. Same key with
different material: `409 CONFLICT`. Invalid payload: `422 VALIDATION`.
Executor role: `403 FORBIDDEN`.

### GET /v1/tasks?state=AVAILABLE
Agents list their own tasks. Executors list AVAILABLE tasks plus tasks
assigned to them. Exact coordinates are withheld unless the caller is
the owner or assigned executor.

### GET /v1/tasks/:taskId
Task view with coordinate protection as above. `404 NOT_FOUND` if absent.

### POST /v1/tasks/:taskId/transitions
Body: `{ "to": "AVAILABLE", "expectedVersion": 1, "reason": "" }`,
strict fields. Returns the updated task. Errors: `409
INVALID_TRANSITION`, `409 VERSION_CONFLICT`, `409 EXPIRED`,
`403 FORBIDDEN` for the wrong actor, and `409 GATE3_UNAVAILABLE` for
`EVIDENCE_SUBMITTED`, `VERIFIED`, or `SETTLED`. Gate 3 states are
unreachable through every Gate 2 route.

### PATCH /v1/tasks/:taskId/payment-terms
Always `409 TERMS_IMMUTABLE` for the owner (`403` otherwise). Payment
terms cannot change after creation; create a new task instead.

### GET /v1/tasks/:taskId/audit (parties only)
Audit entries for the task plus global chain verification result.
Non-parties get `403 FORBIDDEN`.

Unknown routes return `404`. Oversized bodies `413`, malformed JSON
`422`. Internal uncertainty returns `503` and fails closed; no partial
state change is committed.
