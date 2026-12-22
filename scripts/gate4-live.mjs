// Gate 4 fresh E2E Stellar Testnet demo. Seeded executor, synthetic
// demo photo (disclosed), testnet USDC only. Agent task -> accept ->
// fund channel -> start -> evidence -> CONSISTENT -> settle base +
// allowance -> refund unused -> receipt verify + tamper rejection.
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
for (const p of ['../gate4/gate4-live.db', '../gate4/gate4-live.db-wal', '../gate4/gate4-live.db-shm',
  '../gate4/commitments.db', '../gate4/commitments.db-wal', '../gate4/commitments.db-shm'])
  rmSync(new URL(p, import.meta.url), { force: true });
rmSync(new URL('../gate4/evidence-files', import.meta.url), { recursive: true, force: true });

const store = new TaskStore(new URL('../gate4/gate4-live.db', import.meta.url).pathname);
store.registerPrincipal('agent-demo', 'agent', 'agent-demo-secret-0001');
store.registerPrincipal('exec-demo', 'executor', 'exec-demo-secret-00001');
const evidence = new EvidenceStore(store, { dir: new URL('../gate4/evidence-files', import.meta.url).pathname });
const adapter = new StellarChannelAdapter({ keys,
  commitmentDbPath: new URL('../gate4/commitments.db', import.meta.url).pathname });
const settlement = new SettlementStore(store, evidence, adapter);
settlement.registerOperator('op-demo', 'operator-demo-secret-1');
const agent = store.authenticate('agent-demo', 'agent-demo-secret-0001');
const exec = store.authenticate('exec-demo', 'exec-demo-secret-00001');
const proof = { gate: 4, network: 'testnet', seededExecutor: true, syntheticDemoPhoto: true,
  semantics: 'Settled on CONSISTENT metadata verification. Physical presence not proven.' };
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
}, 'gate4-live-task-001');
proof.taskId = task.taskId; proof.taskHash = task.taskHash;
store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
const funded = await settlement.fundTask(agent, task.taskId, { idempotencyKey: 'gate4-live-fund-1' });
proof.funding = funded; console.log('Funded', funded);
if (funded.state !== 'CONFIRMED') throw new Error('funding not confirmed');
settlement.startTask(exec, task.taskId, store.getTaskRow(task.taskId).version);
const png = new PNG({ width: 64, height: 64 });
for (let i = 0; i < png.data.length; i += 4) { png.data[i]=40; png.data[i+1]=140; png.data[i+2]=90; png.data[i+3]=255; }
const { package: pkg } = await evidence.submitEvidence(exec, task.taskId, {
  idempotencyKey: 'gate4-live-evidence-1', checklistAnswers: [{ id: 'open', answer: true }],
  claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
  photos: [{ slotId: 'front', buffer: PNG.sync.write(png), claimedCaptureAt: Date.now() }] });
proof.evidencePackageId = pkg.packageId; proof.manifestHash = pkg.manifestHash;
const verified = evidence.verifyPackage(pkg.packageId);
proof.verification = { result: verified.result, ruleVersion: verified.ruleVersion };
console.log('Verification', proof.verification);
if (verified.result !== 'CONSISTENT') throw new Error('evidence not CONSISTENT');
const settled = await settlement.settle(agent, task.taskId, pkg.packageId,
  { allowanceAuthorizedUnits: '8000000', idempotencyKey: 'gate4-live-settle-1' });
proof.settlement = settled; console.log('Settled', settled.state, settled.txHash);
proof.taskState = store.getTaskRow(task.taskId).state;
proof.channelBalanceAfterClose = (await adapter.channelState(funded.channelId)).balanceUnits;
proof.balancesAfter = await adapter.balances();
proof.receiptVerification = verifyReceipt(settled.receipt);
proof.tamperedReceiptVerification = verifyReceipt({ ...settled.receipt, settlementUnits: '50000000' });
proof.auditChain = store.verifyAuditChain();
proof.explorer = {
  channel: `https://stellar.expert/explorer/testnet/contract/${funded.channelId}`,
  fundTx: `https://stellar.expert/explorer/testnet/tx/${funded.txHash}`,
  closeTx: `https://stellar.expert/explorer/testnet/tx/${settled.txHash}` };
writeFileSync(new URL('../gate4/proof-gate4-usdc.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
if (proof.taskState !== 'SETTLED' || proof.channelBalanceAfterClose !== '0'
  || !proof.receiptVerification.valid || proof.tamperedReceiptVerification.valid)
  throw new Error('Gate 4 live checks failed');
store.close(); adapter.commitments.close();
console.log('GATE4 LIVE OK');
