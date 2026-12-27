// Persistent MinuteMint demo accounts on Stellar testnet.
// Creates buyer, expert, and commitment keypairs once, stores secrets in
// .demo-keys.json at the repo root (gitignored, never commit), funds the
// accounts with Friendbot XLM, and adds the Circle testnet USDC trustline
// to buyer and expert. Public addresses go to demo-addresses.json.
// Idempotent: rerunning reuses existing keys and skips finished steps.
import '../lib/proxy.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';

// Circle testnet USDC issuer on Stellar, from Circle and Stellar docs:
// https://developers.circle.com/stablecoins/quickstarts/transfer-usdc-stellar
// https://developers.stellar.org/docs/build/agentic-payments/x402/quickstart-guide
export const USDC_ISSUER_TESTNET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const HORIZON = 'https://horizon-testnet.stellar.org';
const keysPath = new URL('../.demo-keys.json', import.meta.url);
const addressesPath = new URL('../demo-addresses.json', import.meta.url);
const horizon = new Horizon.Server(HORIZON);
const usdc = new Asset('USDC', USDC_ISSUER_TESTNET);
const usdcSac = usdc.contractId(Networks.TESTNET);

let keys;
if (existsSync(keysPath)) {
  keys = JSON.parse(readFileSync(keysPath, 'utf8'));
  console.log('Reusing existing .demo-keys.json');
} else {
  keys = {
    note: 'MinuteMint testnet demo keys only. Never reuse on mainnet. Never commit.',
    buyer: Keypair.random().secret(),
    expert: Keypair.random().secret(),
    commitment: Keypair.random().secret(),
  };
  writeFileSync(keysPath, JSON.stringify(keys, null, 2), { mode: 0o600 });
  console.log('Created .demo-keys.json (gitignored)');
}

async function accountOrNull(publicKey) {
  try { return await horizon.loadAccount(publicKey); }
  catch (e) { if (e.response && e.response.status === 404) return null; throw e; }
}

async function ensureFundedAndTrustline(role, secret) {
  const kp = Keypair.fromSecret(secret);
  let account = await accountOrNull(kp.publicKey());
  if (!account) {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    if (!res.ok) throw new Error(`Friendbot failed for ${role}: ${res.status}`);
    console.log(`${role}: funded by Friendbot`);
    for (let i = 0; i < 15 && !account; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      account = await accountOrNull(kp.publicKey());
    }
    if (!account) throw new Error(`${role}: account not visible on Horizon after Friendbot`);
  } else {
    console.log(`${role}: account already exists`);
  }
  const hasTrustline = account.balances.some(
    (b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER_TESTNET,
  );
  if (!hasTrustline) {
    const tx = new TransactionBuilder(account, { fee: '100000', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.changeTrust({ asset: usdc }))
      .setTimeout(120)
      .build();
    tx.sign(kp);
    const result = await horizon.submitTransaction(tx);
    console.log(`${role}: USDC trustline added, tx ${result.hash}`);
  } else {
    console.log(`${role}: USDC trustline already present`);
  }
  const fresh = await horizon.loadAccount(kp.publicKey());
  const xlm = fresh.balances.find((b) => b.asset_type === 'native');
  const usdcBal = fresh.balances.find(
    (b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER_TESTNET,
  );
  if (!usdcBal) throw new Error(`${role}: trustline missing after setup`);
  return {
    address: kp.publicKey(),
    xlmBalance: xlm ? xlm.balance : '0',
    usdcBalance: usdcBal.balance,
    usdcTrustline: true,
  };
}

const buyer = await ensureFundedAndTrustline('buyer', keys.buyer);
const expert = await ensureFundedAndTrustline('expert', keys.expert);
const commitment = Keypair.fromSecret(keys.commitment);

const addresses = {
  network: 'stellar:testnet',
  usdcIssuer: USDC_ISSUER_TESTNET,
  usdcSac,
  buyer: buyer.address,
  expert: expert.address,
  commitmentKey: commitment.publicKey(),
  faucet: 'https://faucet.circle.com',
  faucetNetwork: 'Stellar Testnet',
  note: 'Claim testnet USDC for the buyer address. Trustlines are already in place.',
};
writeFileSync(addressesPath, JSON.stringify(addresses, null, 2) + '\n');
console.log(JSON.stringify({ ...addresses, buyerBalances: buyer, expertBalances: expert }, null, 2));
console.log('SETUP OK: demo accounts funded, USDC trustlines verified on Horizon testnet.');
