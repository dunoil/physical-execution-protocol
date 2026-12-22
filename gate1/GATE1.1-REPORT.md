# Gate 1.1 Audit-Closure Report (22 Dec 2026)

Scope: audit closure only. No Gate 2 or 3, no task API, executor UI, or
evidence pipeline, no mainnet, no real funds, no new dependencies, no live
testnet transactions, no commit or push. Local fixtures only. Original Gate 1
report and proof preserved untouched.

## A. Evidence preservation
gate1/GATE1.1-INTEGRITY-MANIFEST.md: actual SHA-256 values for all 14
protected files. Original baseline values were not preserved in the Gate 1
report; baseline is reconstructed verifiably from git HEAD bbb4984, all 14
files tracked there. Result: 13 of 14 byte-identical across baseline, post
Gate 1, and post Gate 1.1; .gitignore changed intentionally in this phase.
Complete raw test output: gate1/gate1.1-test-output.txt, 12 tests, 12 pass,
0 fail, exit code 0 (11 original Gate 1 tests plus 1 new recovery test).

## B. Repository hygiene
.gitignore additions: gate1/*.db, gate1/*.db-wal, gate1/*.db-shm, *.db-wal,
*.db-shm, and !gate1/*.log so the permanent Gate 1 live log stays trackable.
Source, tests, reports, and proof JSON are not ignored, verified with
git check-ignore and git ls-files --others --exclude-standard, which lists
only source, tests, reports, proof, and log. Nothing is staged
(git diff --cached empty). No secret-pattern matches in new files.
.demo-keys.json and spike/.keys.json remain ignored. Nothing committed or
pushed.

## C. Signed-but-unreturned recovery
Deterministic recovery is safe under the existing signer architecture and is
now implemented minimally in lib/payment.mjs and tested locally:
- pendingCommitments() identifies authorized, signature-not-recorded rows.
- authorize() idempotent replay now returns state and recorded signature.
- recordSignature() is idempotent for the identical signature, rejects a
  different signature with CONFLICT, rejects unknown keys fail-closed.
- Ed25519 signing is deterministic (verified locally with the installed
  Stellar SDK), so re-signing the stored binding hash after a crash
  reproduces the identical signature. No new authorization is created.
Test test/gate1.1-recovery.test.mjs with helper
test/helpers/sign-crash-child.mjs: child authorizes and commits, signs,
writes only the SHA-256 of its signature as evidence, then SIGKILLs itself
before recording or returning. Parent restarts, finds exactly one pending
commitment, re-signs the stored binding hash, signature hash matches the
pre-crash hash byte for byte, records it, pending clears, same-key
different-amount conflicts, different signature conflicts, idempotent retry
returns the identical recorded commitment, and after markSettled further
authorization is CHANNEL_CLOSED with highest unchanged. No duplicate
settlement path. Fixture keypair generated fresh in the test, no real keys.

## D. Long-pending transaction policy
gate1/PENDING-TX-POLICY.md: Submitted, Pending confirmation, Confirmed,
Failed, Unknown, Expired/unrecoverable, with operator actions for each.
Never blindly resubmit an uncertain transaction; lookup retries only; no
replacement-transaction mechanism; automated expiry forbidden, human review
with on-chain evidence required.

## E. Deployment assumptions
gate1/DEPLOYMENT-ASSUMPTIONS.md: single shared SQLite database on one
machine is a hard requirement; separate database files split replay and
idempotency protection and are a deployment error; distributed support
requires a shared serializable store or single writer, unique-constraint
enforcement, and tested failover, none of which exists or is claimed.
Backup and corruption: restart proven, corruption recovery not implemented,
fail-closed on DB loss, no backup schedule or rebuild procedure yet.

## Updated known limitations
- Task hash and terms binding remains off-chain; contract binds channel and
  amount only.
- Demo keypairs local; no Freighter or production key management. Expert
  remains close fee payer.
- Single-machine, single-database only. Split-database instances unsafe.
- Database corruption: fail closed, no recovery, no backups yet.
- Long-pending policy is documented, not automated; expiry needs a human.
- Recovery assumes the commitment key is available after restart; if the
  key itself is lost, pending commitments cannot be completed and the
  channel must be closed or refunded by other contract paths, untested.
- Original Gate 1 baseline hash values were reconstructed from git, not
  preserved at the time; future phases must preserve values when recorded.

## Modified and created files in Gate 1.1
Modified: .gitignore, lib/payment.mjs (recovery support only).
Created: gate1/GATE1.1-INTEGRITY-MANIFEST.md, gate1/gate1.1-test-output.txt,
gate1/PENDING-TX-POLICY.md, gate1/DEPLOYMENT-ASSUMPTIONS.md,
gate1/GATE1.1-REPORT.md, test/gate1.1-recovery.test.mjs,
test/helpers/sign-crash-child.mjs.
Untouched: all protected spike scripts and proof files, GATE1-REPORT.md,
proof-gate1-usdc.json, gate1-live.log.

## Recommendation
GO for Gate 2, subject to Duan approval. Gate 1.1 objectives are closed:
evidence reproducible, hygiene fixed, recovery proven locally, deployment
assumption documented, pending policy defined. Remaining limitations are
known, bounded, and do not block a testnet MVP. Gate 2 is not started.
