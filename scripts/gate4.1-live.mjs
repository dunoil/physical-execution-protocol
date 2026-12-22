// Gate 4.1 fresh testnet demo: deterministic funding identity, simulated
// crash after deployment before channel/tx persistence, restart
// recovery of the ORIGINAL channel (no second deployment), evidence,
// CONSISTENT verification, settlement, issuer-signed receipt verified
// against an independently pinned public key. Seeded executor,
// synthetic demo photo disclosed, testnet USDC only.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { TaskStore, CATEGORY } from '../lib/task.mjs';
import { EvidenceStore } from '../lib/evidence.mjs';
import { SettlementStore } from '../lib/settlement.mjs';
import { StellarChannelAdapter, TOKEN_SAC } from '../lib/stellar-channel.mjs';
import { verifyReceipt } from '../lib/receipt.mjs';
const { PNG } = createRequire(import.meta.url)('pngjs');
const keys = JSON.parse(readFileSync(new URL('../.demo-keys.json', import.meta.url), 'utf8'));
const { Keypair } = await import('@stellar/stellar-sdk');
const recipient = Keypair.fromSecret(keys.expert).publicKey();
const LAT = -3.287697, LON = 114.61394;
for (const p of ['../gate4/gate4.1-live.db','../gate4/gate4.1-live.db-wal','../gate4/gate4.1-live.db-shm',
  '../gate4/commitments41.db','../gate4/commitments41.db-wal','../gate4/commitments41.db-shm'])
  rmSync(new URL(p, import.meta.url), { force: true });
rmSync(new URL('../gate4/evidence-files-41', import.meta.url), { recursive: true, force: true });

const store = new TaskStore(new URL('../gate4/gate4.1-live.db', import.meta.url).pathname);
store.registerPrincipal('agent-demo', 'agent', 'agent-demo-secret-0001');
store.registerPrincipal('exec-demo', 'executor', 'exec-demo-secret-00001');
const evidence = new EvidenceStore(store, { dir: new URL('../gate4/evidence-files-41', import.meta.url).pathname });
const adapter = new StellarChannelAdapter({ keys,
  commitmentDbPath: new URL('../gate4/commitments41.db', import.meta.url).pathname });
let fundCalls = 0;
const origFund = adapter.fund.bind(adapter);
adapter.fund = async (...a) => { fundCalls++; return origFund(...a); };
let crash = true;
const settlement = new SettlementStore(store, evidence, adapter, { hooks: {
  afterExternal: async (kind) => {
    if (kind === 'FUND' && crash) { crash = false; throw new Error('simulated crash after deployment'); } } } });
const agent = store.authenticate('agent-demo', 'agent-demo-secret-0001');
const exec = store.authenticate('exec-demo', 'exec-demo-secret-00001');
const proof = { gate: '4.1', network: 'testnet', seededExecutor: true, syntheticDemoPhoto: true,
  semantics: 'Settled on CONSISTENT metadata verification. Physical presence not proven.',
  issuer: { issuerId: settlement.issuer.issuerId, keyId: settlement.issuer.keyId,
    publicKey: settlement.issuer.publicKey, ephemeralDemoIssuer: settlement.issuer.ephemeral,
    trust: 'Pin this public key independently of the receipt (config/audit/proof) before trusting.' } };
proof.balancesBefore = await adapter.balances();
console.log('Balances before', proof.balancesBefore);
if (Number(proof.balancesBefore.funderUsdc) < 5) throw new Error('funder USDC below cap, failing closed');
const { task } = store.createTask(agent, {
  category: CATEGORY,
  description: 'Verify the storefront is open and photograph the exterior signage.',
  location: { latitude: LAT, longitude: LON, radiusMeters: 100, label: 'Demo storefront' },
  requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
  checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
  deadline: new Date(Date.now() + 3600_000).toISOString(),
  paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000',
    currency: TOKEN_SAC, recipient },
  safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' },
}, 'gate41-live-task-001');
proof.taskId = task.taskId; proof.taskHash = task.taskHash;
store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
try {
  await settlement.fundTask(agent, task.taskId, { idempotencyKey: 'gate41-live-fund-1' });
  throw new Error('expected simulated crash');
} catch (e) {
  if (!/simulated crash/.test(e.message)) throw e;
  proof.crashSimulated = 'after deployment, before channel/tx persistence';
  console.log('Crash simulated after deployment');
}
const opAfterCrash = store.db.prepare("SELECT * FROM payment_ops WHERE kind='FUND'").get();
proof.afterCrash = { state: opAfterCrash.state, expectedChannelId: opAfterCrash.expected_channel_id,
  deploymentSalt: opAfterCrash.deployment_salt, txHashRecorded: opAfterCrash.tx_hash, fundCalls };
console.log('After crash', proof.afterCrash);
// Restart: new SettlementStore, same DB/chain/issuer.
const settlement2 = new SettlementStore(store, evidence, adapter, { issuer: settlement.issuer });
const funded = await settlement2.fundTask(agent, task.taskId, { idempotencyKey: 'gate41-live-fund-1' });
proof.funding = funded; proof.fundCallsAfterRecovery = fundCalls;
console.log('Recovered funding', funded, 'fundCalls', fundCalls);
if (funded.state !== 'CONFIRMED' || !funded.recovered || fundCalls !== 1
    || funded.channelId !== opAfterCrash.expected_channel_id)
  throw new Error('deterministic recovery failed');
settlement2.startTask(exec, task.taskId, store.getTaskRow(task.taskId).version);
const png = new PNG({ width: 64, height: 64 });
for (let i = 0; i < png.data.length; i += 4) { png.data[i]=40; png.data[i+1]=140; png.data[i+2]=90; png.data[i+3]=255; }
const { package: pkg } = await evidence.submitEvidence(exec, task.taskId, {
  idempotencyKey: 'gate41-live-evidence-1', checklistAnswers: [{ id: 'open', answer: true }],
  claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
  photos: [{ slotId: 'front', buffer: PNG.sync.write(png), claimedCaptureAt: Date.now() }] });
proof.evidencePackageId = pkg.packageId; proof.manifestHash = pkg.manifestHash;
const verified = evidence.verifyPackage(pkg.packageId);
proof.verification = { result: verified.result, ruleVersion: verified.ruleVersion };
if (verified.result !== 'CONSISTENT') throw new Error('evidence not CONSISTENT');
const settled = await settlement2.settle(agent, task.taskId, pkg.packageId,
  { allowanceAuthorizedUnits: '8000000', idempotencyKey: 'gate41-live-settle-1' });
proof.settlement = settled;
proof.taskState = store.getTaskRow(task.taskId).state;
proof.channelBalanceAfterClose = (await adapter.channelState(funded.channelId)).balanceUnits;
proof.balancesAfter = await adapter.balances();
// Independent verification: pinned key from proof/config, not receipt.
const pinned = { [proof.issuer.keyId]: { issuerId: proof.issuer.issuerId, publicKey: proof.issuer.publicKey } };
proof.receiptVerification = verifyReceipt(settled.receipt, { trustedIssuers: pinned,
  expected: { fundTxHash: funded.txHash, closeTxHash: settled.txHash, channelId: funded.channelId } });
proof.tamperedReceiptVerification = verifyReceipt(
  { ...settled.receipt, settlementUnits: '50000000', refundUnits: '0' }, { trustedIssuers: pinned });
proof.auditChain = store.verifyAuditChain();
proof.explorer = {
  channel: `https://stellar.expert/explorer/testnet/contract/${funded.channelId}`,
  fundTx: `https://stellar.expert/explorer/testnet/tx/${funded.txHash}`,
  closeTx: `https://stellar.expert/explorer/testnet/tx/${settled.txHash}` };
writeFileSync(new URL('../gate4/proof-gate4.1-usdc.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
if (proof.taskState !== 'SETTLED' || proof.channelBalanceAfterClose !== '0'
  || !proof.receiptVerification.valid || !proof.receiptVerification.trusted
  || proof.tamperedReceiptVerification.valid)
  throw new Error('Gate 4.1 live checks failed');
store.close(); adapter.commitments.close();
console.log('GATE4.1 LIVE OK');
