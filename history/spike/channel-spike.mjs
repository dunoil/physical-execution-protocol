// MinuteMint channel spike, Stellar testnet only.
// Proves end to end: Friendbot accounts, channel contract deploy with a capped
// deposit, per-minute cumulative commitments through the MPP session intent,
// then one close transaction that settles the expert and refunds the buyer.
// Token note: this spike uses the native XLM Stellar Asset Contract on
// testnet because Friendbot funds it automatically. The product target is
// USDC; the Circle testnet faucet needs a human step, so USDC wiring is a
// later task. The channel mechanics are identical for any SEP-41 token.
import '../lib/proxy.mjs';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { Mppx as ServerMppx, Store, stellar as serverStellar, close, getChannelState } from '@stellar/mpp/channel/server';
import { Mppx as ClientMppx, stellar as clientStellar } from '@stellar/mpp/channel/client';
import { XLM_SAC_TESTNET } from '@stellar/mpp';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const HORIZON = 'https://horizon-testnet.stellar.org';
const WASM_PATH = process.env.WASM_PATH || new URL('../tools/one-way-channel/target/wasm32v1-none/release/channel.wasm', import.meta.url).pathname;
const DEPOSIT = 50_000_000n; // 5 XLM in stroops, the session cap
const TICK = '0.8'; // XLM per minute tick, human readable for the MPP server
const TICKS = 4; // cumulative 3.2 XLM, refund 1.8 XLM
const REFUND_WAITING_PERIOD = 100; // ledgers

const server = new rpc.Server(RPC_URL);
const proof = { network: 'testnet', token: 'XLM SAC ' + XLM_SAC_TESTNET, steps: {} };

async function friendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`);
  if (!res.ok) throw new Error(`Friendbot failed for ${publicKey}: ${res.status}`);
  return res.json();
}

async function xlmBalance(publicKey) {
  const res = await fetch(`${HORIZON}/accounts/${publicKey}`);
  const data = await res.json();
  const native = data.balances.find((b) => b.asset_type === 'native');
  return native ? native.balance : '0';
}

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

async function getAccountRetry(publicKey) {
  for (let i = 0; i < 15; i++) {
    try { return await server.getAccount(publicKey); }
    catch { await new Promise((r) => setTimeout(r, 2000)); }
  }
  return server.getAccount(publicKey);
}

async function buildTx(sourceKeypair, operation) {
  const account = await getAccountRetry(sourceKeypair.publicKey());
  return new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(120)
    .build();
}

const buyer = Keypair.random();
const expert = Keypair.random();
const commitmentKey = Keypair.random();
proof.buyer = buyer.publicKey();
proof.expert = expert.publicKey();
proof.commitmentKey = commitmentKey.publicKey();
writeFileSync(new URL('./.keys.json', import.meta.url), JSON.stringify({
  note: 'Testnet spike keys only. Never reuse on mainnet.',
  buyer: buyer.secret(), expert: expert.secret(), commitment: commitmentKey.secret(),
}, null, 2));

console.log('Funding buyer and expert with Friendbot...');
await friendbot(buyer.publicKey());
await friendbot(expert.publicKey());
proof.balancesBefore = { buyer: await xlmBalance(buyer.publicKey()), expert: await xlmBalance(expert.publicKey()) };
console.log('Balances before:', proof.balancesBefore);

console.log('Uploading channel WASM...');
const wasm = readFileSync(WASM_PATH);
const upload = await submit(await buildTx(buyer, Operation.uploadContractWasm({ wasm })), buyer, 'upload wasm');
proof.steps.uploadWasmTx = upload.hash;
const wasmHash = scValToNative(upload.returnValue);
proof.wasmHash = Buffer.from(wasmHash).toString('hex');
console.log('WASM hash:', proof.wasmHash);

console.log('Deploying channel with 5 XLM capped deposit...');
const constructorArgs = [
  new Address(XLM_SAC_TESTNET).toScVal(),
  new Address(buyer.publicKey()).toScVal(),
  xdr.ScVal.scvBytes(commitmentKey.rawPublicKey()),
  new Address(expert.publicKey()).toScVal(),
  nativeToScVal(DEPOSIT, { type: 'i128' }),
  nativeToScVal(REFUND_WAITING_PERIOD, { type: 'u32' }),
];
const deploy = await submit(await buildTx(buyer, Operation.createCustomContract({
  address: new Address(buyer.publicKey()),
  wasmHash,
  salt: randomBytes(32),
  constructorArgs,
})), buyer, 'deploy channel');
proof.steps.deployTx = deploy.hash;
const channelId = scValToNative(deploy.returnValue).toString();
proof.channelContract = channelId;
console.log('Channel contract:', channelId);

let state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
console.log('Channel state after open:', { balance: state.balance.toString(), from: state.from, to: state.to });
if (state.balance !== DEPOSIT) throw new Error('Channel balance does not match deposit');

// MPP session server: the expert side. Each request costs one minute tick.
const store = Store.memory();
const mppx = ServerMppx.create({
  secretKey: randomBytes(32).toString('hex'),
  methods: [serverStellar.channel({
    channel: channelId,
    commitmentKey: commitmentKey.publicKey(),
    store,
    network: 'stellar:testnet',
    recipient: expert.publicKey(),
    currency: XLM_SAC_TESTNET,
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
console.log(`Expert session server on http://127.0.0.1:${port}`);

// MPP session client: the buyer side. Signs cumulative commitments per tick.
ClientMppx.create({
  methods: [clientStellar.channel({
    commitmentKey,
    allowedChannels: [channelId],
    network: 'stellar:testnet',
    onProgress(event) {
      if (event.type === 'signed') console.log(`  tick signed, cumulative ${event.cumulativeAmount} stroops`);
    },
  })],
});
proof.ticks = [];
for (let i = 1; i <= TICKS; i++) {
  const res = await fetch(`http://127.0.0.1:${port}/minute`);
  const body = await res.json();
  console.log(`Minute ${i}: HTTP ${res.status}`, body);
  if (res.status !== 200) throw new Error(`Tick ${i} failed with HTTP ${res.status}`);
  proof.ticks.push({ minute: i, cumulativeStroops: String(BigInt(Math.round(Number(TICK) * 1e7)) * BigInt(i)) });
}
httpServer.close();

// Close with the highest commitment, 3.2 XLM. The signature is deterministic
// ed25519 over the contract prepared commitment bytes, identical to the one
// the server stored from the last tick.
const closeAmount = 32_000_000n;
const contract = new Contract(channelId);
const simAccount = await getAccountRetry(expert.publicKey());
const simTx = new TransactionBuilder(simAccount, { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('prepare_commitment', nativeToScVal(closeAmount, { type: 'i128' })))
  .setTimeout(30)
  .build();
const sim = await server.simulateTransaction(simTx);
if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('prepare_commitment simulation failed');
const commitmentBytes = scValToNative(sim.result.retval);
const signature = commitmentKey.sign(Buffer.from(commitmentBytes));

console.log('Closing channel, settle 3.2 XLM to expert, refund 1.8 XLM to buyer...');
const closeHash = await close({
  channel: channelId,
  amount: closeAmount,
  signature,
  feePayer: { envelopeSigner: expert },
  network: 'stellar:testnet',
});
proof.steps.closeTx = closeHash;
console.log('Close tx:', closeHash);

state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
console.log('Channel state after close:', { balance: state.balance.toString() });
proof.channelBalanceAfterClose = state.balance.toString();
proof.balancesAfter = { buyer: await xlmBalance(buyer.publicKey()), expert: await xlmBalance(expert.publicKey()) };
console.log('Balances after:', proof.balancesAfter);
proof.explorer = {
  channel: `https://stellar.expert/explorer/testnet/contract/${channelId}`,
  deployTx: `https://stellar.expert/explorer/testnet/tx/${proof.steps.deployTx}`,
  closeTx: `https://stellar.expert/explorer/testnet/tx/${closeHash}`,
};
writeFileSync(new URL('./proof-channel.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
if (state.balance !== 0n) throw new Error('Channel not drained after close');
console.log('SPIKE OK: deposit, 4 cumulative ticks, close, settle and refund all proven on testnet.');
