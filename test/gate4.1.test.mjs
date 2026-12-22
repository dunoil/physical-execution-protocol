// Gate 4.1 P1 regression tests: deterministic funding recovery,
// issuer-authenticated receipts, strict receipt arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { TaskStore, CATEGORY } from '../lib/task.mjs';
import { EvidenceStore } from '../lib/evidence.mjs';
import { SettlementStore, termsHash } from '../lib/settlement.mjs';
import { buildReceipt, verifyReceipt, createReceiptIssuer } from '../lib/receipt.mjs';
import { deriveChannelSalt, deriveContractId } from '../lib/stellar-channel.mjs';
const { PNG } = createRequire(import.meta.url)('pngjs');
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const RECIPIENT = 'GDXH2TDPHTPJVN576K4NGSQVM7JLZM2R7CNAKLNL55KTFQJMLSRLPCGO';
const FUNDER = 'GB26WXCJXBSBLZDSBD2SSOFMTPQTECAYTXZXY2T6NAP5VCHCLLGHDCJV';
const LAT = -3.287697, LON = 114.61394;
function png(fill = 120) {
  const p = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < p.data.length; i += 4) { p.data[i]=fill; p.data[i+1]=80; p.data[i+2]=40; p.data[i+3]=255; }
  return PNG.sync.write(p);
}
// Fake chain with deterministic task-bound identity mirroring the real
// adapter contract: plan before submit, probe before retry, same-salt
// redeploy collides instead of duplicating.
class DeterministicFakeChain {
  constructor() { this.channels = new Map(); this.txs = new Map(); this.fundCalls = 0; this.closeCalls = 0; this.probeFails = false; }
  planFunding({ taskId, taskHash, terms }) {
    const salt = deriveChannelSalt({ taskId, taskHash, terms });
    return { saltHex: salt.toString('hex'), channelId: deriveContractId(FUNDER, salt) };
  }
  async recoverFunding({ channelId, terms }) {
    if (this.probeFails) throw new Error('RPC unavailable');
    const ch = this.channels.get(channelId);
    if (!ch) return { exists: false };
    return { exists: true, channelId, txHash: ch.txHash,
      balanceUnits: String(ch.balance), balanceMatchesCap: ch.balance === BigInt(terms.capUnits) };
  }
  async fund({ terms, saltHex, expectedChannelId }) {
    this.fundCalls++;
    if (this.channels.has(expectedChannelId)) throw new Error('contract already exists');
    const txHash = createHash('sha256').update('fund' + saltHex).digest('hex');
    this.channels.set(expectedChannelId, { balance: BigInt(terms.capUnits), txHash });
    this.txs.set(txHash, 'confirmed');
    return { channelId: expectedChannelId, txHash };
  }
  async close({ channelId, terms, amountUnits }) {
    this.closeCalls++;
    const ch = this.channels.get(channelId);
    if (!ch || ch.balance === 0n) throw new Error('channel already closed');
    ch.balance = 0n;
    const txHash = createHash('sha256').update('close' + channelId).digest('hex');
    this.txs.set(txHash, 'confirmed');
    return { txHash, settlementUnits: String(BigInt(amountUnits)),
      refundUnits: String(BigInt(terms.capUnits) - BigInt(amountUnits)) };
  }
  async reconcile(txHash) { return { status: this.txs.get(txHash) ?? 'pending' }; }
  async channelState(channelId) { return { balanceUnits: String(this.channels.get(channelId)?.balance ?? 0n) }; }
  async findIntent() { return null; }
}
function payload(over = {}) {
  return { category: CATEGORY,
    description: 'Verify the storefront is open and photograph the exterior signage.',
    location: { latitude: LAT, longitude: LON, radiusMeters: 100, label: 'Demo storefront' },
    requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
    checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000', currency: SAC, recipient: RECIPIENT },
    safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' }, ...over };
}
let seq = 0;
function fresh(hooks = {}, issuerOpts) {
  const dir = mkdtempSync(join(tmpdir(), 'gate41-'));
  const store = new TaskStore(join(dir, 'tasks.db'));
  store.registerPrincipal('agent-1', 'agent', 'agent-secret-key-0001');
  store.registerPrincipal('exec-1', 'executor', 'exec-secret-key-00001');
  const evidence = new EvidenceStore(store, { dir: join(dir, 'evidence-files') });
  const chain = new DeterministicFakeChain();
  const settlement = new SettlementStore(store, evidence, chain, { hooks, issuer: issuerOpts });
  return { dir, store, evidence, chain, settlement,
    agent: store.authenticate('agent-1', 'agent-secret-key-0001'),
    exec: store.authenticate('exec-1', 'exec-secret-key-00001') };
}
async function accepted(f, over = {}) {
  const { task } = f.store.createTask(f.agent, payload(over), `idem-g41-task-${++seq}`);
  f.store.transition(f.agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  f.store.transition(f.exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
  return task.taskId;
}
async function settled(f) {
  const id = await accepted(f);
  await f.settlement.fundTask(f.agent, id, { idempotencyKey: `fund-${id}` });
  f.settlement.startTask(f.exec, id, f.store.getTaskRow(id).version);
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, {
    idempotencyKey: `ev-${id}`, checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
    photos: [{ slotId: 'front', buffer: png(), claimedCaptureAt: Date.now() }] });
  f.evidence.verifyPackage(pkg.packageId);
  const out = await f.settlement.settle(f.agent, id, pkg.packageId,
    { allowanceAuthorizedUnits: '8000000', idempotencyKey: `settle-${id}` });
  return { id, pkg, out };
}

test('P1-A crash after deployment before channel persistence: restart recovers original, no duplicate', async () => {
  let crash = true;
  const f = fresh({ afterExternal: async (kind) => {
    if (kind === 'FUND' && crash) { crash = false; throw new Error('simulated crash after deploy'); } } });
  const id = await accepted(f);
  await assert.rejects(() => f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-crash' }),
    /simulated crash/);
  assert.equal(f.chain.fundCalls, 1);
  const opBefore = f.store.db.prepare("SELECT * FROM payment_ops WHERE kind='FUND'").get();
  assert.ok(opBefore.expected_channel_id, 'identity persisted before submission');
  assert.ok(opBefore.deployment_salt, 'salt persisted before submission');
  assert.equal(opBefore.tx_hash, null, 'crash before tx hash persistence');
  // Restart: new SettlementStore over same DB and chain.
  const settlement2 = new SettlementStore(f.store, f.evidence, f.chain);
  const recovered = await settlement2.fundTask(f.agent, id, { idempotencyKey: 'fund-crash' });
  assert.equal(recovered.state, 'CONFIRMED');
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.channelId, opBefore.expected_channel_id);
  assert.ok(recovered.txHash, 'deploy tx reconciled from chain evidence');
  assert.equal(f.chain.fundCalls, 1, 'no second deployment');
  assert.equal(f.chain.channels.size, 1);
  f.store.close();
});

test('P1-A uncertain deployment remains UNKNOWN and fails closed, never redeploys', async () => {
  let crash = true;
  const f = fresh({ afterExternal: async (kind) => {
    if (kind === 'FUND' && crash) { crash = false; throw new Error('crash'); } } });
  const id = await accepted(f);
  await assert.rejects(() => f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-unknown' }), /crash/);
  f.chain.probeFails = true; // reconciliation unavailable
  await assert.rejects(() => f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-unknown' }),
    (e) => e.code === 'FUND_UNKNOWN');
  assert.equal(f.chain.fundCalls, 1, 'no blind redeploy while UNKNOWN');
  const op = f.store.db.prepare("SELECT * FROM payment_ops WHERE kind='FUND'").get();
  assert.equal(op.state, 'UNKNOWN');
  f.chain.probeFails = false;
  const recovered = await f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-unknown' });
  assert.equal(recovered.state, 'CONFIRMED'); assert.equal(f.chain.fundCalls, 1);
  f.store.close();
});

test('P1-A deterministic identity binds task and terms; other task cannot reuse channel', async () => {
  const f = fresh();
  const id1 = await accepted(f); const id2 = await accepted(f);
  const t1 = f.store.getTaskRow(id1), t2 = f.store.getTaskRow(id2);
  const p1 = f.chain.planFunding({ taskId: id1, taskHash: t1.taskHash, terms: t1.material.paymentTerms });
  const p2 = f.chain.planFunding({ taskId: id2, taskHash: t2.taskHash, terms: t2.material.paymentTerms });
  assert.notEqual(p1.channelId, p2.channelId);
  const altered = f.chain.planFunding({ taskId: id1, taskHash: t1.taskHash,
    terms: { ...t1.material.paymentTerms, capUnits: '60000000' } });
  assert.notEqual(altered.channelId, p1.channelId, 'altered terms derive different identity');
  const funded1 = await f.settlement.fundTask(f.agent, id1, { idempotencyKey: 'fund-a' });
  const funded2 = await f.settlement.fundTask(f.agent, id2, { idempotencyKey: 'fund-b' });
  assert.notEqual(funded1.channelId, funded2.channelId);
  // DB uniqueness: forcing task2 identity onto task1 channel is rejected.
  assert.throws(() => f.store.db.prepare(
    "UPDATE payment_ops SET expected_channel_id=? WHERE task_id=? AND kind='FUND'")
    .run(funded1.channelId, id2), /UNIQUE/);
  f.store.close();
});

test('P1-B issuer-signed receipt: trusted verification, altered, invalid sig, untrusted key, tx refs', async () => {
  const f = fresh(); const { id, out } = await settled(f);
  const receipt = out.receipt;
  const trusted = f.settlement.trustedIssuers();
  const ok = verifyReceipt(receipt, { trustedIssuers: trusted,
    expected: { fundTxHash: receipt.fundTxHash, closeTxHash: receipt.closeTxHash, channelId: receipt.channelId } });
  assert.equal(ok.valid, true); assert.equal(ok.trusted, true);
  // Altered content
  assert.equal(verifyReceipt({ ...receipt, settlementUnits: '50000000' }, { trustedIssuers: trusted }).valid, false);
  // Invalid signature (valid shape, wrong bytes)
  const badSig = Buffer.alloc(64, 9).toString('base64');
  assert.equal(verifyReceipt({ ...receipt, signature: badSig }, { trustedIssuers: trusted }).valid, false);
  // Untrusted issuer: attacker re-signs altered receipt with own key
  const attacker = createReceiptIssuer({ issuerId: receipt.issuerId });
  const forged = buildReceipt({ ...receipt, settlementUnits: '50000000', refundUnits: '0',
    signature: undefined, receiptHash: undefined, issuerId: undefined, keyId: undefined,
    issuerPublicKey: undefined }, attacker);
  const forgedCheck = verifyReceipt(forged, { trustedIssuers: trusted });
  assert.equal(forgedCheck.valid, false);
  assert.ok(forgedCheck.errors.some((e) => e.includes('untrusted')));
  // Missing / mismatched transaction references
  assert.equal(verifyReceipt({ ...receipt, closeTxHash: '' }, { trustedIssuers: trusted }).valid, false);
  assert.equal(verifyReceipt(receipt, { trustedIssuers: trusted,
    expected: { closeTxHash: 'f'.repeat(64) } }).valid, false);
  assert.equal(verifyReceipt({ ...receipt, fundTxHash: receipt.closeTxHash },
    { trustedIssuers: trusted }).valid, false);
  // No private key material in receipt
  assert.ok(!JSON.stringify(receipt).includes('PRIVATE KEY'));
  f.store.close();
});

test('P1-C receipt arithmetic enforced even with valid hash and signature', async () => {
  const issuer = createReceiptIssuer({ issuerId: 'test-issuer' });
  const terms = payload().paymentTerms;
  const base = { taskId: 't1', taskHash: 'a'.repeat(64), termsHash: termsHash(terms),
    evidenceManifestHash: 'b'.repeat(64), verificationResult: 'CONSISTENT', ruleVersion: 'gate3-rules-1',
    channelId: 'C' + 'A'.repeat(55), fundTxHash: 'c'.repeat(64), closeTxHash: 'd'.repeat(64),
    baseUnits: '32000000', allowanceAuthorizedUnits: '8000000', allowanceSubcapUnits: '8000000',
    settlementUnits: '40000000', refundUnits: '10000000', capUnits: '50000000',
    recipient: RECIPIENT, currency: SAC };
  const trusted = issuer.trustedEntry();
  assert.equal(verifyReceipt(buildReceipt(base, issuer), { trustedIssuers: trusted }).valid, true);
  const cases = [
    { baseUnits: '-1' },                                   // negative base
    { allowanceAuthorizedUnits: '-5' },                    // negative allowance
    { allowanceAuthorizedUnits: '8000001', settlementUnits: '40000001', refundUnits: '9999999' }, // over sub-cap
    { baseUnits: '45000000', settlementUnits: '53000000', refundUnits: '-3000000' }, // over cap
    { refundUnits: '9999999' },                            // incorrect refund
    { settlementUnits: '39000000', refundUnits: '11000000' }, // settlement != base+allowance
    { baseUnits: '32000000.5' },                           // fractional smallest unit
    { baseUnits: 32000000.5 },                             // float number
    { allowanceAuthorizedUnits: '8e6' },                   // non-canonical
    { assetIssuer: 'GBADISSUER' },                         // issuer binding
    { currency: 'C' + 'B'.repeat(55) },                    // currency binding
  ];
  for (const over of cases) {
    const r = buildReceipt({ ...base, ...over }, issuer); // valid hash + signature
    const check = verifyReceipt(r, { trustedIssuers: trusted });
    assert.equal(check.valid, false, JSON.stringify(over));
  }
});
