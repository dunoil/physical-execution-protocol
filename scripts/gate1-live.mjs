// Gate 1 fresh USDC testnet rerun through lib/payment.mjs. Writes a NEW
// proof file under gate1/; original spike proof files are never touched.
import '../lib/proxy.mjs';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import {
  Address, Asset, Contract, Keypair, Networks, Operation,
  TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import { Mppx as ServerMppx, stellar as serverStellar, close, getChannelState } from '@stellar/mpp/channel/server';
import { Mppx as ClientMppx, stellar as clientStellar } from '@stellar/mpp/channel/client';
import { CommitmentStore, horizonUsdcBalance } from '../lib/payment.mjs';

const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const TOKEN_SAC = new Asset('USDC', ISSUER).contractId(Networks.TESTNET);
const HORIZON = 'https://horizon-testnet.stellar.org';
const RPC_URL = 'https://soroban-testnet.stellar.org';
const WASM_PATH = new URL('../tools/one-way-channel/target/wasm32v1-none/release/channel.wasm', import.meta.url).pathname;
const CAP = 50000000n, TICK_UNITS = 8000000n, TICKS = 4;
const SETTLE = TICK_UNITS * BigInt(TICKS); // 3.2 USDC base, allowance authorized 0
const taskHash = createHash('sha256').update('gate1-physical-verification-demo-task').digest('hex');

const keys = JSON.parse(readFileSync(new URL('../.demo-keys.json', import.meta.url), 'utf8'));
const buyer = Keypair.fromSecret(keys.buyer);
const expert = Keypair.fromSecret(keys.expert);
const commitmentKey = Keypair.fromSecret(keys.commitment);
const terms = { baseUnits: String(SETTLE), allowanceSubcapUnits: '8000000', allowanceAuthorizedUnits: '0',
  capUnits: String(CAP), recipient: expert.publicKey(), currency: TOKEN_SAC };

const bal = (pk) => horizonUsdcBalance({ horizonUrl: HORIZON, publicKey: pk, issuer: ISSUER });
const proof = { gate: 1, network: 'testnet', taskHash, terms, steps: {}, ticks: [], checks: {} };
proof.balancesBefore = { buyerUsdc: await bal(buyer.publicKey()), expertUsdc: await bal(expert.publicKey()) };
console.log('Balances before', proof.balancesBefore);
if (BigInt(Math.round(Number(proof.balancesBefore.buyerUsdc) * 1e7)) < CAP) throw new Error('Buyer USDC below cap, failing closed');

const server = new rpc.Server(RPC_URL);
async function submit(tx, signer, label) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label} send error`);
  let result = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await server.getTransaction(sent.hash);
  }
  if (result.status !== 'SUCCESS') throw new Error(`${label} failed: ${result.status}`);
  console.log(label, sent.hash);
  return { hash: sent.hash, returnValue: result.returnValue };
}
async function buildTx(source, operation) {
  const account = await server.getAccount(source.publicKey());
  return new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
    .addOperation(operation).setTimeout(120).build();
}

const upload = await submit(await buildTx(buyer, Operation.uploadContractWasm({ wasm: readFileSync(WASM_PATH) })), buyer, 'upload wasm');
proof.steps.uploadWasmTx = upload.hash;
const wasmHash = scValToNative(upload.returnValue);
const deploy = await submit(await buildTx(buyer, Operation.createCustomContract({
  address: new Address(buyer.publicKey()), wasmHash, salt: randomBytes(32),
  constructorArgs: [new Address(TOKEN_SAC).toScVal(), new Address(buyer.publicKey()).toScVal(),
    xdr.ScVal.scvBytes(commitmentKey.rawPublicKey()), new Address(expert.publicKey()).toScVal(),
    nativeToScVal(CAP, { type: 'i128' }), nativeToScVal(100, { type: 'u32' })],
})), buyer, 'deploy channel');
proof.steps.deployTx = deploy.hash;
const channelId = scValToNative(deploy.returnValue).toString();
proof.channelContract = channelId;
console.log('Channel', channelId);
let state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
if (state.balance !== CAP) throw new Error('Channel balance != cap');

const dbPath = new URL('../gate1/gate1-live.db', import.meta.url).pathname;
let store = new CommitmentStore(dbPath);
store.registerChannel({ channelId, taskHash, terms });
store.recordSubmission(deploy.hash, 'deploy', channelId);

function startServer() {
  const mppx = ServerMppx.create({ secretKey: randomBytes(32).toString('hex'),
    methods: [serverStellar.channel({ channel: channelId, commitmentKey: commitmentKey.publicKey(),
      store: store.mppStore(), network: 'stellar:testnet', recipient: expert.publicKey(),
      currency: TOKEN_SAC, feePayer: { envelopeSigner: expert } })] });
  const http = createServer(async (req, res) => {
    const webReq = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: new Headers(req.headers) });
    const result = await mppx.channel({ amount: '0.8', description: 'Gate1 tick' })(webReq);
    if (result.status === 402) { res.writeHead(result.challenge.status, Object.fromEntries(result.challenge.headers)); res.end(await result.challenge.text()); return; }
    const receipt = result.withReceipt(Response.json({ tick: 'paid' }));
    res.writeHead(receipt.status, Object.fromEntries(receipt.headers)); res.end(await receipt.text());
  });
  return new Promise((resolve) => http.listen(0, '127.0.0.1', () => resolve({ http, port: http.address().port })));
}

ClientMppx.create({ methods: [clientStellar.channel({ commitmentKey, allowedChannels: [channelId],
  network: 'stellar:testnet', onProgress: (e) => { if (e.type === 'signed') console.log('  signed cumulative', String(e.cumulativeAmount)); } })] });

let srv = await startServer();
for (let i = 1; i <= TICKS; i++) {
  const cumulative = TICK_UNITS * BigInt(i);
  const auth = store.authorize({ channelId, taskHash, terms, cumulativeUnits: cumulative,
    idempotencyKey: `gate1-${channelId}-tick-${i}`, signerRole: 'commitment',
    signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: [channelId] });
  const sig = commitmentKey.sign(Buffer.from(auth.bindingHash, 'hex'));
  store.recordSignature(`gate1-${channelId}-tick-${i}`, sig.toString('base64'));
  const res = await fetch(`http://127.0.0.1:${srv.port}/tick`);
  console.log(`Tick ${i} HTTP ${res.status} cumulative ${cumulative}`);
  if (res.status !== 200) throw new Error(`tick ${i} failed`);
  proof.ticks.push({ tick: i, cumulativeUnits: String(cumulative), bindingHash: auth.bindingHash });
  if (i === 2) { // restart mid-session: server and store fully reopened
    srv.http.close(); store.close();
    store = new CommitmentStore(dbPath);
    proof.checks.highestAfterRestart = store.highest(channelId).highest_units;
    console.log('Restarted, highest persisted:', proof.checks.highestAfterRestart);
    try { store.authorize({ channelId, taskHash, terms, cumulativeUnits: TICK_UNITS, idempotencyKey: 'replay-after-restart',
      signerRole: 'commitment', signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: [channelId] });
      proof.checks.replayAfterRestart = 'NOT REJECTED';
    } catch (e) { proof.checks.replayAfterRestart = e.code; }
    srv = await startServer();
  }
}
srv.http.close();

// Executor trying to raise payment beyond authorized base must be rejected.
try { store.authorize({ channelId, taskHash, terms, cumulativeUnits: SETTLE + TICK_UNITS, idempotencyKey: 'raise-attempt',
  signerRole: 'executor', signerPublicKey: expert.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: [channelId] });
  proof.checks.raiseAttempt = 'NOT REJECTED';
} catch (e) { proof.checks.raiseAttempt = e.code; }

const contract = new Contract(channelId);
const simTx = new TransactionBuilder(await server.getAccount(expert.publicKey()), { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(contract.call('prepare_commitment', nativeToScVal(SETTLE, { type: 'i128' }))).setTimeout(30).build();
const sim = await server.simulateTransaction(simTx);
if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('prepare_commitment simulation failed');
const signature = commitmentKey.sign(Buffer.from(scValToNative(sim.result.retval)));
const closeHash = await close({ channel: channelId, amount: SETTLE, signature,
  feePayer: { envelopeSigner: expert }, network: 'stellar:testnet' });
proof.steps.closeTx = closeHash;
console.log('Close', closeHash);
store.recordSubmission(closeHash, 'close', channelId);
proof.checks.closeReconciliation = await store.reconcileSubmission(closeHash, async (h) => {
  const r = await fetch(`${HORIZON}/transactions/${h}`);
  if (!r.ok) throw new Error(`Horizon HTTP ${r.status}`);
  return r.json();
});
store.markSettled(channelId);

state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
proof.channelBalanceAfterClose = state.balance.toString();
proof.balancesAfter = { buyerUsdc: await bal(buyer.publicKey()), expertUsdc: await bal(expert.publicKey()) };
proof.settlementUnits = String(SETTLE);
proof.refundUnits = String(CAP - SETTLE);
proof.explorer = { channel: `https://stellar.expert/explorer/testnet/contract/${channelId}`,
  deployTx: `https://stellar.expert/explorer/testnet/tx/${deploy.hash}`,
  closeTx: `https://stellar.expert/explorer/testnet/tx/${closeHash}` };
writeFileSync(new URL('../gate1/proof-gate1-usdc.json', import.meta.url), JSON.stringify(proof, null, 2));
store.close();
console.log(JSON.stringify(proof, null, 2));
if (state.balance !== 0n) throw new Error('Channel not zero after close');
console.log('GATE1 LIVE OK');
