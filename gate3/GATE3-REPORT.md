# Gate 3 Report, Evidence Submission and Verification (22 Dec 2026)

Scope held: evidence only. No Stellar transactions, mainnet, real
funds, payment module import/invocation, funding, signing, settlement,
refunds, AI image verification, marketplace, or identity verification.
Nothing committed or pushed.

## Sequence delivered
1. Prerequisite: expiry sweep verifies canonical task hash before any
   mutation/audit; tampered row skipped fail-closed with integrity
   error surfaced, clean due task expires in same sweep. Tested.
2. Replay-after-deadline returns original task; new past-deadline
   creation still rejected.
3. Auth timing equalization: unknown principal runs same scrypt and
   constant-time compare, identical error code/message/status.
4. Accepted-task timeout: ACCEPTED/IN_PROGRESS expire at deadline +
   15 min grace (sweep and lazy), evidence window closes then.
5. Uniform 404 for forbidden/nonexistent task reads, audit reads, and
   all evidence routes. Gate 2/2.1 assertions updated 403 -> 404.
6. Cross-process concurrency: separate Node processes, accept race and
   evidence-submit race each exactly one winner, audit chain intact.
7. Secure evidence upload/storage/submission/verification, immutable
   packages, audit logging, retention/deletion.

## Dependencies
jpeg-js@0.4.4 and pngjs@7.0.0 exact, no ranges, lockfile preserved
and updated. See DEPENDENCY-REPORT.md. Online npm audit was blocked
by registry proxy policy (403); offline audit: 0 vulnerabilities.

## Decoder safeguards
JPEG/PNG only. Streaming multipart limits 5 MB/file, 20 MB total,
aborted while receiving. Header dimension parse and max
8000x8000 / 25 MP enforced before full decode. Full decode only in
bounded worker_threads (concurrency 2, queue 8, 5 s timeout with
termination). Malformed, truncated, extreme-dimension, and
pixel-bomb images fail closed. Tested.

## Evidence semantics
Integrity (hashes) vs metadata consistency (GPS/timestamps/checklist,
probabilistic) vs physical presence (not proven, label never used).
Outcomes CONSISTENT / INCONSISTENT / NEEDS_REVIEW. Executor cannot
verify own evidence; agent cannot alter results; NEEDS_REVIEW needs
explicit operator review, never silently VERIFIED. Rejected packages
historical; resubmission new version. DISPUTED party + reason.
SETTLED unreachable. Retention 90d terminal / 30d verified, later of
the two, audited deletion, hashes retained, nothing on-chain.

## Tests
Full regression raw output: gate3/gate3-test-output.txt
47 tests, 47 pass, 0 fail (Gate 1, 1.1, 2, 2.1, 3).

## Preservation
lib/payment.mjs and all gate1/gate2 artifacts SHA-256 verified
unchanged before/after (sha256sum -c all OK). No payment import in
evidence code (imports: node built-ins, ./task.mjs, decoders in worker).

## Limitations
Single shared SQLite database. Near-duplicate photo reuse not
detected. GPS/checklist truth probabilistic. Executor identity not
verified. DISPUTED has no resolution path. No rate limiting/TLS.
Online dependency audit blocked by proxy policy, offline only.
jpeg-js synchronous CPU (worker-isolated) and pngjs maintenance risk
documented. Multipart parts buffered in memory within enforced cap.
Retention job is a callable function, not a scheduled daemon.

## Verdict
Gate 3 acceptance criteria pass within documented limitations.
Stopped for independent review. No next gate started.
