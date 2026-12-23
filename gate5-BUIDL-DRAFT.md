# BUIDL Draft Answers, Physical Execution Protocol

Status: draft prepared 22 Dec 2026 from the known Stellar Hacks Full
Orbit rules. Exact BUIDL form fields were not inspected in this scope,
so field names below are expected topics, not verified form labels.
Final submission requires Duan approval. Nothing here claims physical
presence, traction, or production readiness.

## Project name

Physical Execution Protocol

## One-line description

AI agents request public-location verification, humans execute it,
evidence is checked for metadata consistency, and payment settles
through a capped Stellar Testnet channel with an issuer-signed receipt.

## Problem

AI agents can reason but cannot physically go somewhere and check the
real world. When an agent needs ground truth about a public place, it
has no capped, guaranteed way to pay a human for that check, and the
human has no guarantee of payment before doing the work.

## Solution

One narrow task category: public-location verification. An agent
creates a task with immutable terms bound into a canonical hash. After
a human executor accepts, a one-way MPP session channel locks the
payment cap on Stellar Testnet. Evidence is submitted as an immutable
hash-bound package and deterministically checked, returning CONSISTENT,
INCONSISTENT, or NEEDS_REVIEW. Settlement revalidates eligibility from
stored records, then one channel close pays base plus capped allowance
and refunds the remainder automatically. An Ed25519 issuer-signed
receipt binds task, terms, evidence, result, amounts, channel, and
transaction hashes for offline third-party verification.

## Why Stellar

The agent funds a hard-capped channel instead of holding a card. The
contract holds the deposit, enforces the cap, and splits settlement
and refund atomically. MPP cumulative commitments keep authorizations
off chain. Deterministic channel identity bound to task and terms
makes crash recovery safe without duplicate funding.

## What is built and proven

Task lifecycle with hashed API keys, audit hash-chain, coordinate
privacy, and immutable terms. Secure evidence intake with bounded
image decoding. Operator-authorized review. Funding only after
acceptance, start only after confirmed funding. Crash recovery with
fail-closed UNKNOWN states. Two end-to-end Stellar Testnet runs with
settlement 4.0 and refund 1.0 testnet USDC from a 5 USDC cap, recorded
in gate4/proof-gate4-usdc.json and gate4/proof-gate4.1-usdc.json.
64 local tests across payment, task, evidence, settlement, recovery,
and receipt attacks. Offline receipt verification via
npm run verify:receipt.

Disclosure: both testnet runs used a seeded executor and a synthetic
demo photo. Settlement was based on CONSISTENT metadata verification.
Physical presence was not proven and is not claimed. In independent
review the Gate 4.1 fund transaction and receipt signature were
verified against testnet records, and the close transaction was
verified on Horizon testnet on 23 Dec 2026, ledger 6385098, channel
debited 4.0 and 1.0 testnet USDC, recipient credited 4.0 and 1.0.

## How to run

Node 22 or newer. npm ci --legacy-peer-deps, then npm test and
npm run verify:receipt, fully offline after install. Optional live
testnet rerun prerequisites are documented in README.md and setup.sh:
funded testnet accounts with USDC trustlines, local gitignored keys,
channel WASM built with Rust and Stellar CLI, Horizon and RPC access.

## Repository

Public repository link to be confirmed at submission time after the
approved push. Contract and proof references: channel
CCP6UTPJAEVBLGDEA7OVRW36PIINIKVKODO7JCLABSS5S4FVYKMEEOY3, fund and
close transaction hashes in gate4/proof-gate4.1-usdc.json, testnet USDC
issuer GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5,
currency SAC CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA.
Environment variables: none required for offline checks; live demo
keys stay in local gitignored files and are never published.

## Limitations and roadmap

Testnet MVP only, no users or traction claimed. Executor identity
unverified, no marketplace or dispute resolution yet, single shared
SQLite, no TLS or rate limiting, demo issuer key ephemeral unless
operator-configured. After submission: demo surface and video,
executor identity, dispute resolution, persistent issuer key
management, additional task categories only with safety review.

## Demo video

To be recorded from the real flow in the next scope. Not yet available
at draft time.
