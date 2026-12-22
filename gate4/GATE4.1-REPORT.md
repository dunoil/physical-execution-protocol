# Gate 4.1 Report, P1 Fixes (22 Dec 2026)

Scope: three P1 findings only. No Gate 5, mainnet, real funds, new
dependencies, commit, or push. Gate 4 proof artifact not overwritten
(sha256 246e0ef8...375d before and after).

## P1-A Duplicate funding after crash

Investigation: MPP channel deploy is Soroban createCustomContract.
Contract ID derivation (CAP-46 preimage from deployer address + salt)
was verified against RPC simulation before implementation: derived ID
matched the simulated create return value exactly. Horizon operations
expose the create salt and the asset transfer into the channel, so the
original deploy transaction is findable after a crash.

Fix: salt = SHA-256 over task id, task hash, recipient, currency,
base, allowance sub-cap, cap (`deriveChannelSalt`). Expected contract
ID derived pre-deploy (`deriveContractId`), salt + expected channel ID
persisted with the funding intent before submission (additive columns
deployment_salt, expected_channel_id, unique partial index on FUND
channel identity). Recovery probes ledger state for the expected
contract instance and searches Horizon operations by salt/channel to
reconcile the deploy tx before any retry. Existing channel with cap
balance recovers CONFIRMED with the original tx hash. Balance mismatch,
missing deploy tx, or RPC/Horizon failure: UNKNOWN, fail closed, no
redeploy. Proven absence only then allows same-identity deploy, which
cannot duplicate the channel: if the first deploy lands meanwhile,
the second create collides on chain and transfers nothing. Different
task or altered terms derive a different identity; DB uniqueness
rejects channel reuse across tasks.

Evidence: unit crash/restart/UNKNOWN/reuse tests, plus fresh testnet
demo with simulated crash after deployment: identity persisted,
tx hash null after crash, restart recovered original channel
CCP6UTPJAEVBLGDEA7OVRW36PIINIKVKODO7JCLABSS5S4FVYKMEEOY3, fund tx
e78713c4e2ba5445e7c4181ca5bd9eeb21d920c0ce54429b87961796bfe2cd30,
fundCalls stayed 1. Proof: gate4/proof-gate4.1-usdc.json.

## P1-B Receipt authenticity

Ed25519 issuer signing via Node crypto, no new dependency. Receipt v2
carries issuerId, keyId (SHA-256 of SPKI public key, truncated),
embedded public key copy, and signature over the canonical body
binding task hash, terms hash, manifest hash, verification result,
rule version, amounts, asset/issuer, channel, fund and close tx
references. Private key never serialized. Trust model: verifier pins
issuer public key independently of the receipt (operator config, audit
chain issuer/keyId record, published registry, or proof file) and
passes trustedIssuers; embedded key alone yields trusted:false.
Untrusted key, altered content, invalid signature, missing/mismatched
tx references all rejected. Demo issuer is ephemeral unless operator
configures a persistent key; public key pinned in the 4.1 proof.

## P1-C Receipt arithmetic

Enforced regardless of hash/signature: canonical non-negative integer
smallest-unit strings only (floats, fractions, exponent forms
rejected), allowance <= sub-cap, settlement = base + allowance,
settlement <= cap, refund = cap - settlement, asset code USDC, issuer
GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5, currency
SAC CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA.

## Tests

Full regression Gates 1-4.1: 61 tests, 61 pass, 0 fail. Raw output
gate4/gate4.1-test-output.txt. New: test/gate4.1.test.mjs (5 tests
covering all mandatory scenarios).

## Live testnet demo

Seeded executor, synthetic photo disclosed, presence never claimed.
Cap 5, base 3.2, allowance 0.8, settlement 4.0, refund 1.0 USDC.
Funder 9.6 -> 5.6, recipient 10.4 -> 14.4, channel balance 0, task
SETTLED, receipt valid+trusted against pinned key, tampered receipt
invalid, audit chain 10 entries. Close tx
cc3f6fc75ecf5a03b2b60b5f335efcf42ea5df73eed05527a62affae9c5dec59.

## Preservation

lib/payment.mjs sha256 550a5b77...c930 unchanged. Gate 1 report
71881ca4...3c8, Gate 1 proof a212ba44...38e, Gate 4 proof
246e0ef8...375d unchanged.

## Limitations

Ephemeral demo issuer unless operator key configured; key rotation and
revocation not implemented. Horizon deploy-tx search scans recent
funder operations (5 pages of 200); older deployments beyond that
window stay UNKNOWN fail-closed for operator reconciliation. Single
shared SQLite. No TLS/rate limiting. Executor identity unverified.
DISPUTED frozen. CONSISTENT metadata only, presence not proven.
