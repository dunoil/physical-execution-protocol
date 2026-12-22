#!/usr/bin/env bash
# Physical Execution Protocol repeatable setup. Safe to run again.
# Offline judging path needs only Node 22+ and: npm ci --legacy-peer-deps,
# then npm test and npm run verify:receipt. No secrets or funded accounts.
# This script additionally prepares the optional live testnet rerun: it
# installs Node deps from the lockfile, Stellar CLI from the official
# binary release script, and the Rust toolchain needed to build the
# one-way-channel contract WASM. A live rerun also needs testnet accounts
# funded with XLM and testnet USDC trustlines, keys in a local gitignored
# .demo-keys.json (never committed), and network access to Stellar
# Testnet Horizon/RPC. Everything here is free and testnet only.
set -euo pipefail
cd "$(dirname "$0")"

echo "== Node =="
node --version
npm --version
# Exact versions are pinned in package.json and package-lock.json.
# @stellar/mpp 0.7.1 peers @stellar/stellar-sdk ^15.1.0 and mppx ^0.6.29,
# but testnet runs protocol 30, which SDK 15.1 cannot parse, and SDK 17.5
# breaks mpp internal ScVal parsing. SDK 16.4.1 is the working middle, so
# installs use legacy peer resolution. mppx 0.6.x peers viem, pinned 2.51.0.
npm ci --legacy-peer-deps || npm install --legacy-peer-deps

echo "== Stellar CLI =="
if command -v stellar >/dev/null 2>&1; then
  stellar --version | head -1
else
  # Official install script, downloads the prebuilt binary release.
  curl -fsSL https://github.com/stellar/stellar-cli/raw/main/install.sh | sh
  stellar --version | head -1
fi

echo "== Rust (only needed to build the channel contract WASM) =="
export PATH="$HOME/.cargo/bin:$PATH"
if command -v rustup >/dev/null 2>&1; then
  rustup toolchain install stable --profile minimal
  rustup default stable
  rustup target add wasm32v1-none
  cargo --version
else
  echo "rustup not found. Install from https://rustup.rs then run this script again."
  echo "The Node app and charge fallback do not need Rust. The channel spike does,"
  echo "because the one-way-channel WASM is built from source."
fi

echo "== Channel contract source =="
# The channel contract is the official stellar-experimental/one-way-channel,
# used as deployed, not forked. Clone it next to the project tools and build.
if [ ! -d tools/one-way-channel/.git ]; then
  mkdir -p tools
  git clone --depth 1 https://github.com/stellar-experimental/one-way-channel.git tools/one-way-channel
fi
if command -v cargo >/dev/null 2>&1; then
  (cd tools/one-way-channel && stellar contract build)
  ls -l tools/one-way-channel/target/wasm32v1-none/release/channel.wasm
fi

echo "Setup done. Offline checks: npm test && npm run verify:receipt"
echo "Live testnet scripts (create testnet transactions): scripts/gate4-live.mjs, scripts/gate4.1-live.mjs"
