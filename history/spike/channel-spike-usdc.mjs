// MinuteMint channel spike with Circle testnet USDC, Stellar testnet only.
// Same flow as channel-spike.mjs (XLM) but token-parameterized and using the
// persistent demo accounts from .demo-keys.json. Run setup first:
//   npm run setup:demo
// Then claim testnet USDC for the buyer at https://faucet.circle.com
// (network: Stellar Testnet). This script refuses to run until the buyer
// holds enough USDC. Overrides: TOKEN_SAC, DEPOSIT_UNITS, TICK, TICKS.
import '../lib/proxy.mjs';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  Address, Asset, Contract, Horizon, Keypair, Networks, Operation,
  TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { Mppx as ServerMppx, Store, stellar as serverStellar, close, getChannelState } from '@stellar/mpp/channel/server';
import { Mppx as ClientMppx, stellar as clientStellar } from '@stellar/mpp/channel/client';

const USDC_ISSUER_TESTNET = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const TOKEN_SAC = process.env.TOKEN_SAC
  || new Asset('USDC', USDC_ISSUER_TESTNET).contractId(Networks.TESTNET);
const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const WASM_PATH = process.env.WASM_PATH
  || new URL('../tools/one-way-channel/target/wasm32v1-none/release/channel.wasm', import.meta.url).pathname;
// Stellar classic assets use 7 decimals, so 5 USDC is 50,000,000 units.
const DEPOSIT = BigInt(process.env.DEPOSIT_UNITS || '50000000');
const TICK = process.env.TICK || '0.8';
const TICKS = Number(process.env.TICKS || '4');
const REFUND_WAITING_PERIOD = 100;
const TICK_UNITS = BigInt(Math.round(Number(TICK) * 1e7));
const CLOSE_AMOUNT = TICK_UNITS * BigInt(TICKS);
if (CLOSE_AMOUNT > DEPOSIT) throw new Error('Ticks exceed deposit cap');

const keysPath = new URL('../.demo-keys.json', import.meta.url);
if (!existsSync(keysPath)) throw new Error('Missing .demo-keys.json, run npm run setup:demo first');
const keys = JSON.parse(readFileSync(keysPath, 'utf8'));
const buyer = Keypair.fromSecret(keys.buyer);
const expert = Keypair.fromSecret(keys.expert);
const commitmentKey = Keypair.fromSecret(keys.commitment);

const horizon = new Horizon.Server(HORIZON);
async function usdcBalance(publicKey) {
  const account = await horizon.loadAccount(publicKey);
  const bal = account.balances.find(
    (b) => b.asset_code === 'USDC' && b.asset_issuer === USDC_ISSUER_TESTNET,
  );
  if (!bal) throw new Error(`No USDC trustline on ${publicKey}, run npm run setup:demo`);
  return bal.balance;
}
const buyerUsdc = await usdcBalance(buyer.publicKey());
console.log(`Buyer ${buyer.publicKey()} USDC balance: ${buyerUsdc}`);
if (BigInt(Math.round(Number(buyerUsdc) * 1e7)) < DEPOSIT) {
  throw new Error(
    `Buyer needs at least ${Number(DEPOSIT) / 1e7} testnet USDC. `
    + 'Claim at https://faucet.circle.com with network Stellar Testnet, then rerun.',
  );
}

const server = new rpc.Server(RPC_URL);
const proof = { network: 'testnet', token: 'USDC SAC ' + TOKEN_SAC, steps: {} };
proof.buyer = buyer.publicKey();
proof.expert = expert.publicKey();
proof.commitmentKey = commitmentKey.publicKey();
proof.balancesBefore = { buyerUsdc, expertUsdc: await usdcBalance(expert.publicKey()) };

async function submit(tx, signer, label) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label} send error: ${JSON.stringify(sent.errorResult)}`);
  let result = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await server.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} failed: ${result.status}`);
  console.log(`${label}: ${sent.hash}`);
  return { hash: sent.hash, returnValue: result.returnValue };
}
async function buildTx(sourceKeypair, operation) {
  const account = await server.getAccount(sourceKeypair.publicKey());
  return new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(120).build();
}

console.log('Uploading channel WASM...');
const wasm = readFileSync(WASM_PATH);
const upload = await submit(await buildTx(buyer, Operation.uploadContractWasm({ wasm })), buyer, 'upload wasm');
proof.steps.uploadWasmTx = upload.hash;
const wasmHash = scValToNative(upload.returnValue);
proof.wasmHash = Buffer.from(wasmHash).toString('hex');

console.log(`Deploying channel with ${Number(DEPOSIT) / 1e7} USDC capped deposit...`);
const constructorArgs = [
  new Address(TOKEN_SAC).toScVal(),
  new Address(buyer.publicKey()).toScVal(),
  xdr.ScVal.scvBytes(commitmentKey.rawPublicKey()),
  new Address(expert.publicKey()).toScVal(),
  nativeToScVal(DEPOSIT, { type: 'i128' }),
  nativeToScVal(REFUND_WAITING_PERIOD, { type: 'u32' }),
];
const deploy = await submit(await buildTx(buyer, Operation.createCustomContract({
  address: new Address(buyer.publicKey()), wasmHash, salt: randomBytes(32), constructorArgs,
})), buyer, 'deploy channel');
proof.steps.deployTx = deploy.hash;
const channelId = scValToNative(deploy.returnValue).toString();
proof.channelContract = channelId;
console.log('Channel contract:', channelId);

let state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
if (state.balance !== DEPOSIT) throw new Error('Channel balance does not match deposit');

const store = Store.memory();
const mppx = ServerMppx.create({
  secretKey: randomBytes(32).toString('hex'),
  methods: [serverStellar.channel({
    channel: channelId,
    commitmentKey: commitmentKey.publicKey(),
    store,
    network: 'stellar:testnet',
    recipient: expert.publicKey(),
    currency: TOKEN_SAC,
    feePayer: { envelopeSigner: expert },
  })],
});
const httpServer = createServer(async (req, res) => {
  const webReq = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: new Headers(req.headers) });
  const result = await mppx.channel({ amount: TICK, description: 'One minute of expert time' })(webReq);
  if (result.status === 402) {
    res.writeHead(result.challenge.status, Object.fromEntries(result.challenge.headers));
    res.end(await result.challenge.text());
    return;
  }
  const receipt = result.withReceipt(Response.json({ minute: 'paid', at: new Date().toISOString() }));
  res.writeHead(receipt.status, Object.fromEntries(receipt.headers));
  res.end(await receipt.text());
});
await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
const port = httpServer.address().port;

ClientMppx.create({
  methods: [clientStellar.channel({
    commitmentKey,
    allowedChannels: [channelId],
    network: 'stellar:testnet',
    onProgress(event) {
      if (event.type === 'signed') console.log(`  tick signed, cumulative ${event.cumulativeAmount} units`);
    },
  })],
});
proof.ticks = [];
for (let i = 1; i <= TICKS; i++) {
  const res = await fetch(`http://127.0.0.1:${port}/minute`);
  const body = await res.json();
  console.log(`Minute ${i}: HTTP ${res.status}`, body);
  if (res.status !== 200) throw new Error(`Tick ${i} failed with HTTP ${res.status}`);
  proof.ticks.push({ minute: i, cumulativeUnits: String(TICK_UNITS * BigInt(i)) });
}
httpServer.close();

const contract = new Contract(channelId);
const simAccount = await server.getAccount(expert.publicKey());
const simTx = new TransactionBuilder(simAccount, { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('prepare_commitment', nativeToScVal(CLOSE_AMOUNT, { type: 'i128' })))
  .setTimeout(30).build();
const sim = await server.simulateTransaction(simTx);
if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('prepare_commitment simulation failed');
const commitmentBytes = scValToNative(sim.result.retval);
const signature = commitmentKey.sign(Buffer.from(commitmentBytes));

console.log('Closing channel, settle used minutes to expert, refund rest to buyer...');
const closeHash = await close({
  channel: channelId, amount: CLOSE_AMOUNT, signature,
  feePayer: { envelopeSigner: expert }, network: 'stellar:testnet',
});
proof.steps.closeTx = closeHash;
console.log('Close tx:', closeHash);

state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
proof.channelBalanceAfterClose = state.balance.toString();
proof.balancesAfter = {
  buyerUsdc: await usdcBalance(buyer.publicKey()),
  expertUsdc: await usdcBalance(expert.publicKey()),
};
proof.explorer = {
  channel: `https://stellar.expert/explorer/testnet/contract/${channelId}`,
  deployTx: `https://stellar.expert/explorer/testnet/tx/${proof.steps.deployTx}`,
  closeTx: `https://stellar.expert/explorer/testnet/tx/${closeHash}`,
};
writeFileSync(new URL('./proof-channel-usdc.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
if (state.balance !== 0n) throw new Error('Channel not drained after close');
console.log('USDC SPIKE OK: deposit, cumulative ticks, close, settle and refund proven on testnet.');
