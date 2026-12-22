# Gate 2.1 Report, P1 Fixes Only (22 Dec 2026)

Scope: three P1 findings from independent Gate 2 review. No Gate 3, no UI,
no evidence pipeline, no GPS/photo, no Stellar transactions, payment module
neither imported nor invoked, no new dependencies, no commit or push.

## Modified files
- lib/task.mjs: P1 fixes (below).
- test/gate2.test.mjs: one assertion updated to stricter P1 behavior
  (unassigned executor read of accepted task now 403, was rounded 200).

## Created files
- test/gate2.1.test.mjs: 6 P1 regression tests.
- gate2/gate2.1-test-output.txt: complete raw output, Gate 2 suite plus
  Gate 2.1 suite, 22 tests, 22 pass, 0 fail, exit 0.
- gate2/GATE2.1-REPORT.md: this report.

## P1 fixes
1. Single-task GET authorization: `isTaskParty()` and `taskView()` in
   lib/task.mjs. Full task only for owner agent or assigned executor.
   Unassigned executor gets limited discovery view only while task is
   AVAILABLE and unassigned: category, deadline, rounded coordinates with
   exactCoordinatesWithheld, radius, photo/checklist counts. No description,
   location label, checklist, required photos, safety notes, payment terms,
   agent/executor IDs, task hash, or exact coordinates. All other principals
   get FORBIDDEN 403. Applies consistently to single GET, list, create,
   and transition responses because all use taskView().
2. Integrity verification: `#verifiedRow()` in lib/task.mjs recomputes
   canonical task hash from stored material and throws TASK_HASH_MISMATCH
   503 on mismatch or unreadable material. Used by getTaskRow(),
   listTasks(), and createTask() idempotent replay (verified before
   conflict check and before return). Fail closed, no state mutation.
3. Lazy expiration authorization: transition() in lib/task.mjs now resolves
   transition rule, actor authorization, and expectedVersion before the
   deterministic expiration branch. Unauthorized, invalid, system-only, or
   version-conflicting requests throw without expiring the task or writing
   audit entries. Authorized requests on due CREATED/AVAILABLE tasks still
   expire deterministically with system audit entry, then EXPIRED error.

## Regression evidence
test/gate2.1.test.mjs covers: agent A cannot read agent B task, owner read
and empty foreign list; executor cannot read CREATED task, limited AVAILABLE
discovery with leak scan, assigned full read, unassigned 403 after accept;
tampered material rejected by list (store and API 503) with audit unchanged;
tampered material rejected on idempotent replay, clean replay functional;
unauthorized and wrong-version requests cannot trigger lazy expiration or
audit entries, authorized accept expires deterministically; authorized owner
publish expires, unrelated agent cannot. Existing Gate 2 suite 16/16 still
passes, including authorized reads, list, idempotency, concurrency,
expiration sweep, terms immutability, Gate 3 unreachability.

## Gate 1 / 1.1 preservation
SHA-256 recorded before Gate 2.1 and verified after with sha256sum -c, all
OK: lib/payment.mjs 550a5b77c5f7cf608e459ad6b7b72e40d7232d82acec2a1173d618105c99c930,
gate1/GATE1-REPORT.md 71881ca474399a6a2b81c0ae4c0303e39de16d818e8477f08ec0e9d4e6b283c8,
gate1/proof-gate1-usdc.json a212ba4451979650514a68a158739f5b79584fa8835046b9421a3f2fac7d938e,
plus 13 of 14 manifest protected files byte-identical to baseline;
.gitignore hash unchanged during Gate 2.1 (Gate 2 runtime exclusion only).
Prior evidence files untouched.

## Updated limitations
Unchanged from Gate 2 except P1s closed: single shared SQLite database only,
separate files unsafe; executor principal record only, no identity
verification; DISPUTED terminal, no resolution; ACCEPTED/IN_PROGRESS tasks
have no timeout path; no API key rotation/revocation; no rate limiting or
TLS; authentication timing may reveal principal existence; idempotent replay
after deadline still validates deadline first (P2, not in scope); audit
verification O(n) per write; discovery view reveals rounded area, deadline,
and counts to any authenticated executor while AVAILABLE, by design.

Gate 3 was not started. Stop for independent review.
