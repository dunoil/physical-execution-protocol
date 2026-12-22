# Gate 1 Report, Payment Core (22 Dec 2026)

Scope: Gate 1 only. No task protocol, executor UI, evidence pipeline, or physical features.

## Created files (no existing file modified)
- lib/payment.mjs, CommitmentStore (SQLite via node:sqlite, no new dependencies), fail-closed authorization, idempotency, replay/conflict/over-cap/over-authorized/allowlist/unauthorized-signer rejection, binding hash over channel ID + task hash + terms + cumulative amount, submission reconciliation, SQLite MPP Store adapter, fail-closed Horizon balance check.
- test/gate1.test.mjs, 11 automated tests, all pass.
- test/helpers/authorize-child.mjs, test/helpers/crash-child.mjs
- scripts/gate1-live.mjs, fresh USDC testnet rerun through the module.
- gate1/proof-gate1-usdc.json, gate1/gate1-live.log, gate1/gate1-live.db (plus WAL files)

## Protected-file integrity
SHA-256 recorded before modification and verified after with sha256sum -c: all 14 files OK (BUKTI.md, README.md, demo-addresses.json, package.json, lib/proxy.mjs, all spike scripts, all proof JSON, setup.sh, .gitignore). Original spike script was not run directly because it overwrites spike/proof-channel-usdc.json.

## Acceptance tests
Unit (node --test test/gate1.test.mjs): 11 pass, 0 fail. Covers idempotent retry, replay, conflict, over-cap, over-authorized allowance, non-allowlisted, unauthorized signer (role and key), hybrid terms validation, restart mid-session, DB unavailable fail closed, concurrent multi-process requests, crash during persistence rollback, Horizon unavailable fail closed, timeout-after-submission reconciliation (pending/confirmed/failed, never resubmit), MPP store persistence.

Live testnet rerun: channel CCWTHXL77DTSQZZZZIO2NN7FJTJTBYS7ZUBIA3ZD4NLRTZ47GKFR2X3Y, cap 5 USDC, base 3.2 USDC, allowance sub-cap 0.8 authorized 0. Upload e7ec3d1e02798013d50e188a0cd387f9baed91519aaecee152232bd363b996e5, deploy d5c1508e3bfcb4aea83ce99fdcbfe80c8fcf5a90b82a03e23770450cbe6902ad, close c95030049b4aac02cb6e1b8d447b223f11a37da6a1dbf615fdeac6773c7a58e4. Four ticks 0.8 cumulative to 3.2, server and store restarted after tick 2, highest persisted 16000000, replay after restart rejected REPLAY, executor raise attempt rejected UNAUTHORIZED_SIGNER, close reconciliation confirmed via Horizon. Balances buyer 16.8 to 13.6 USDC, expert 3.2 to 6.4 USDC, settlement 3.2, refund 1.8, channel balance 0.

## Limitations
- Task hash and terms binding is an off-chain signed record (binding hash signed by commitment key, stored in SQLite); on-chain commitment bytes bind channel and amount per MPP contract semantics. The contract itself does not know the task.
- Demo keypairs still from local .demo-keys.json; no Freighter or production key management.
- Expert remains fee payer on close, as in the spike.
- Concurrency proven multi-process on one machine SQLite; not distributed.
- Reconciliation marks pending on unknown; operator retry policy for long-pending submissions not yet defined.
- gate1/*.db and WAL files are untracked runtime state, should be gitignored before any commit (protected .gitignore was not modified in Gate 1).
