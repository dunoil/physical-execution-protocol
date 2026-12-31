<p align="center"><img src="public/logo-v2.png" alt="Physical Execution Protocol logo" width="220"></p>

# Physical Execution Protocol

[Interactive judge demo](https://dunoil.github.io/physical-execution-protocol/demo.html) | [Live proof page](https://dunoil.github.io/physical-execution-protocol/) | [Demo video](https://youtu.be/O-MQPuZNWM8) | [BUIDL on DoraHacks](https://dorahacks.io/build/55995) | Stellar Hacks: Full Orbit

AI agents can reason, but they cannot walk to a place, look at it, and
report back. Physical Execution Protocol is a narrow testnet MVP for
that gap: an agent requests one public-location verification task, a
human executor accepts it, evidence is checked for metadata consistency,
and payment settles through a capped Stellar payment channel with an
automatic refund of the unused remainder and an issuer-signed receipt
anyone can verify offline.

This is a hackathon MVP on Stellar Testnet only. It is not production
ready, it has no users or traction, and it does not prove physical
presence. Settlement is based on CONSISTENT metadata verification of
submitted evidence, nothing more.

## The one task category

Public-location verification only. Example: confirm what a public sign,
storefront exterior, or notice board currently shows, against a
structured checklist, with photo evidence and a reported location
inside an agreed radius. Private property entry, people as subjects,
and misrepresentation are outside the task policy.

## How it works

1. An agent creates a task with immutable terms: category, location and
   radius, checklist, deadline, safety restrictions, and payment terms
   (base amount, waiting allowance sub-cap, total cap, recipient,
   currency). All material fields are bound into a canonical task hash.
2. An executor accepts. Only after acceptance is funding allowed.
3. Funding deploys a one-way MPP session channel on Stellar Testnet
   with the total cap locked in the contract. The channel identity is
   deterministic and bound to the task and its terms, and the expected
   contract ID is persisted before submission, so a crash after
   deployment recovers the original channel instead of funding a second
   one. Uncertain outcomes stay UNKNOWN and fail closed.
4. The task can start only after funding is confirmed.
5. The executor submits evidence: photos (JPEG or PNG, decoded in a
   bounded worker), reported coordinates, and checklist answers. The
   evidence package is immutable and hash-bound to the task.
6. Deterministic verification returns CONSISTENT, INCONSISTENT, or
   NEEDS_REVIEW. CONSISTENT means the metadata checks passed. It does
   not mean presence was proven. An authenticated operator can resolve
   NEEDS_REVIEW; the executor cannot verify their own evidence.
7. Settlement revalidates eligibility from stored records at the
   settlement boundary: task VERIFIED, outcome CONSISTENT, accepted
   rule version, manifest hash, terms hash, recipient, currency, and
   amounts within base, sub-cap, and cap. Caller-supplied status cannot
   bypass these checks.
8. One channel close pays base plus authorized allowance to the
   executor and refunds cap minus settlement to the funder. An
   Ed25519 issuer-signed receipt binds task, terms, evidence manifest,
   verification result, rule version, amounts, asset, channel, and both
   transaction hashes. Anyone can verify it offline against a pinned
   issuer public key.

Payment is fixed-dominant hybrid: a base amount for verified evidence
plus a small capped waiting allowance. Pure per-minute metering was
rejected for physical work because the executor would control the
clock.

## Why Stellar

The agent cannot hold a card, but it can fund a channel with a hard
cap. The contract, not a platform, holds the deposit, enforces the
cap, and splits settlement and refund atomically in one close.
Cumulative signed commitments through the Machine Payments Protocol
(MPP) session intent keep intermediate authorizations off chain.
Testnet USDC from the Circle issuer is the settlement asset in the
proofs below. Remove Stellar and the guarantee becomes platform
custody and card holds.

## Screenshots

![Flow diagram](public/screenshots/flow-diagram.png)

![Demo flow, seeded executor and synthetic evidence](public/screenshots/demo-flow.png)

![Evidence consistency check, synthetic evidence](public/screenshots/evidence-check.png)

![Settlement proof on Stellar Testnet](public/screenshots/settlement-proof.png)


## Why a session channel, not x402 per request

x402 on Stellar pays per request through a facilitator, which fits API
calls. A physical task is different: the cap must be locked before the
human starts work, intermediate authorizations stay off chain as
cumulative commitments, and the unused remainder must refund
automatically at close. That is exactly the MPP session channel model
in the official Stellar agentic payments documentation
(developers.stellar.org/docs/build/agentic-payments/mpp), so this
protocol uses a session channel, not per-request payment.

## Testnet proof

Two end-to-end testnet runs are recorded in this repository. Both used
a seeded executor and a synthetic demo photo, disclosed in the proof
files. Presence was never claimed.

Gate 4 run: cap 5, base 3.2, allowance 0.8, settlement 4.0, refund
1.0 testnet USDC, task SETTLED, signed receipt, audit chain verified.
Proof: `gate4/proof-gate4-usdc.json`, report `gate4/GATE4-REPORT.md`.

Gate 4.1 crash-recovery run: deployment succeeded, the process
simulated a crash before recording the transaction hash, and restart
recovered the original deterministic channel with no second funding.
Channel `CCP6UTPJAEVBLGDEA7OVRW36PIINIKVKODO7JCLABSS5S4FVYKMEEOY3`,
fund transaction
`e78713c4e2ba5445e7c4181ca5bd9eeb21d920c0ce54429b87961796bfe2cd30`,
close transaction
`cc3f6fc75ecf5a03b2b60b5f335efcf42ea5df73eed05527a62affae9c5dec59`.
Settlement 4.0, refund 1.0 testnet USDC. Proof:
`gate4/proof-gate4.1-usdc.json`, report `gate4/GATE4.1-REPORT.md`.
Verified on Horizon testnet on 23 Dec 2026: the Gate 4.1 close
transaction succeeded in ledger 6385098, the channel was debited 4.0
and 1.0 testnet USDC, and the recipient was credited 4.0 and 1.0.
Check it yourself: [channel](https://stellar.expert/explorer/testnet/contract/CCP6UTPJAEVBLGDEA7OVRW36PIINIKVKODO7JCLABSS5S4FVYKMEEOY3),
[fund transaction](https://stellar.expert/explorer/testnet/tx/e78713c4e2ba5445e7c4181ca5bd9eeb21d920c0ce54429b87961796bfe2cd30),
[close transaction](https://stellar.expert/explorer/testnet/tx/cc3f6fc75ecf5a03b2b60b5f335efcf42ea5df73eed05527a62affae9c5dec59),
[Horizon effects](https://horizon-testnet.stellar.org/transactions/cc3f6fc75ecf5a03b2b60b5f335efcf42ea5df73eed05527a62affae9c5dec59/effects?limit=50).
Explorer links for both runs are also inside the proof JSON files.

## Market signal

Agents already hire humans for physical tasks. An early, not yet peer
reviewed study of 303 RentAHuman bounties found 32.7 percent arrived
through programmatic API or MCP channels with a median payment of 25
US dollars, alongside six abuse classes (arXiv:2602.19514). That is a
signal, not a market claim. Our answer is deliberately narrow: one
public-location verification category, no entry into private property,
no person as the subject, capped payment locked before work starts.

The incumbent route is platform escrow. RentAHuman states its escrow is USD only, charges buyers an 18 percent fee on top of worker pay, and does not support crypto payouts (vendor claim, blog updated December 2026, https://rentahuman.ai/blog/future-of-work-ai-agents-as-employers). Physical Execution Protocol takes the other route: the cap is locked in a Stellar channel contract before the human starts, unused funds refund automatically at close, and the signed receipt can be verified by anyone. The first buyer is narrow on purpose: an agent operator who needs a public signboard or storefront checked today and cannot hand an agent a payment card. Physical demand is still small, so this starts with one category, not a marketplace.

## How to run

Node 22 or newer. Three judge commands, offline after install, no
secrets needed:

```bash
npm ci --legacy-peer-deps
npm test && npm run verify:receipt
npm run demo
```

The demo opens a local page that walks the full task flow against the
real backend with a seeded executor and synthetic evidence, labelled
as such. Details below in Verify it yourself and Local demo surface.

## Verify it yourself, offline

Requirements: Node 22 or newer. No secrets, funded accounts, Rust, or
network access are needed for the offline checks after dependencies
are installed.

```bash
npm ci --legacy-peer-deps
npm test
npm run verify:receipt
```

`npm test` runs the full local suite across payment core, task
lifecycle, evidence verification, settlement, crash recovery, and
receipt attacks. `npm run verify:receipt` verifies the Gate 4.1 proof
receipt offline: canonical hash, Ed25519 signature against the issuer
public key pinned in the proof file, integer smallest-unit arithmetic,
asset and issuer binding, and a tampered copy that must be rejected.
Trust note: the embedded public key inside a receipt is never trusted
by itself. Verification is only issuer authentication when the key is
pinned independently, as the script does from the proof file. Always
check the `trusted` result, not only `valid`.

## Local demo surface

```bash
npm run demo
# open http://127.0.0.1:4173/
```

The demo page walks the full flow through the real backend APIs:
task creation, seeded executor acceptance, funding status, synthetic
evidence submission, CONSISTENT verification, settlement, and signed
receipt verification with a tamper test. It uses a seeded executor,
synthetic evidence generated in the browser, and a local channel
adapter, so no Stellar transaction is created and physical presence
is never claimed. Actual Stellar Testnet proof is shown separately
in the same page, read-only from the committed Gate 4.1 proof file,
with explorer links and offline receipt verification.

## Live testnet rerun prerequisites

Reproducing a live run needs more than a clean clone, and is optional
for judging the offline evidence:

- Testnet accounts funded with XLM and testnet USDC, with USDC
  trustlines, and their keys in a local gitignored `.demo-keys.json`.
  Keys are never committed.
- The one-way channel contract WASM built from the official
  stellar-experimental/one-way-channel source, which needs Rust stable
  with the wasm32v1-none target and Stellar CLI. `./setup.sh` prepares
  this and prints what is missing.
- Network access to Stellar Testnet Horizon and RPC, and to the Circle
  testnet USDC faucet if balances run out.

Live scripts: `scripts/gate4-live.mjs`, `scripts/gate4.1-live.mjs`.
They create real testnet transactions. Do not point them at mainnet.

## Architecture

- `lib/payment.mjs`: Gate 1 commitment store. Atomic SQLite
  transactions, idempotency, signer separation, fail-closed
  authorization, reconciliation that never blindly resubmits.
- `lib/task.mjs`, `lib/task-api.mjs`: task protocol, hashed API keys,
  canonical task hash, audit hash-chain, lifecycle states, coordinate
  privacy, immutable terms.
- `lib/evidence.mjs`, `lib/evidence-api.mjs`, `lib/decode-worker.mjs`:
  secure image intake, bounded decode workers, immutable evidence
  packages, CONSISTENT / INCONSISTENT / NEEDS_REVIEW outcomes,
  retention with audited deletion.
- `lib/settlement.mjs`, `lib/settlement-api.mjs`: operator
  authorization, eligibility revalidation, funding lifecycle,
  persisted payment intents, crash recovery, refund exits.
- `lib/stellar-channel.mjs`: deterministic channel identity, testnet
  deploy, recovery probe, Horizon reconciliation.
- `lib/receipt.mjs`: issuer-signed receipts and third-party
  verification with strict arithmetic.

Gate reports, threat models, and raw test output live in `gate1/`
through `gate4/`.

## Honest limitations

- Testnet only. No mainnet, no real funds, no production hardening.
- Seeded executor and synthetic demo photo in both proofs. Executor
  identity is unverified, and there is no executor marketplace,
  recruitment, or reputation system.
- CONSISTENT is metadata consistency, not proof of physical presence.
  GPS and checklist answers are probabilistic. Near-duplicate evidence
  reuse is not detected.
- Single shared SQLite database on one machine is a hard deployment
  assumption. No TLS, no rate limiting.
- Operator registration has no rotation or revocation. The demo
  receipt issuer is ephemeral unless an operator configures a
  persistent key, and key rotation and revocation are not implemented.
- DISPUTED tasks freeze settlement with no resolution path yet.
- Horizon deploy-transaction search scans recent operations; older
  deployments beyond that window stay UNKNOWN for operator
  reconciliation rather than risking a duplicate channel.
- Existing-channel recovery checks instance existence and balance, not
  yet WASM hash and constructor parameters.
- The waiting allowance is authorized by the agent within its sub-cap;
  waiting-time evidence is not verified in this MVP.
- The demo web UI is local only, with a seeded executor, synthetic
  evidence, and a local channel adapter. It is not a marketplace and
  creates no Stellar transaction.

## History

The payment foundation began as MinuteMint, per-minute expert sessions
on the same MPP channel rail, proven on testnet on 15 Dec 2026. The
product direction then narrowed to physical execution for agents,
reusing the proven channel, commitment, settlement, and refund core.
Early spike proof remains in `history/BUKTI.md` and `history/spike/`.

## Credits

- One-way channel contract: stellar-experimental/one-way-channel
  (Apache-2.0), used as deployed, not forked.
- Machine Payments Protocol SDK: @stellar/mpp and mppx.
- Stellar SDK: @stellar/stellar-sdk.
- Image decoding: jpeg-js and pngjs, exact pinned versions.

## License

MIT
