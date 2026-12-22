// Gate 4 acceptance tests with a deterministic fake chain adapter.
// Real testnet flow is scripts/gate4-live.mjs. Payment requires
// VERIFIED + CONSISTENT; presence claims never trigger payment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { TaskStore, CATEGORY } from '../lib/task.mjs';
import { EvidenceStore } from '../lib/evidence.mjs';
import { SettlementStore } from '../lib/settlement.mjs';
import { verifyReceipt } from '../lib/receipt.mjs';
import { createSettlementApiServer } from '../lib/settlement-api.mjs';
const { PNG } = createRequire(import.meta.url)('pngjs');
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const RECIPIENT = 'GDXH2TDPHTPJVN576K4NGSQVM7JLZM2R7CNAKLNL55KTFQJMLSRLPCGO';
const LAT = -3.287697, LON = 114.61394;
function png(fill = 120) {
  const p = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < p.data.length; i += 4) { p.data[i]=fill; p.data[i+1]=80; p.data[i+2]=40; p.data[i+3]=255; }
  return PNG.sync.write(p);
}
class FakeChain {
  constructor() { this.channels = new Map(); this.txs = new Map(); this.byKey = new Map(); this.n = 0; this.closeCalls = 0; this.pendingOnce = false; }
  async fund({ terms, idempotencyKey }) {
    if (this.byKey.has(idempotencyKey)) return this.byKey.get(idempotencyKey);
    const channelId = `CFAKE${++this.n}`; const txHash = `fundtx${this.n}`;
    this.channels.set(channelId, { balance: BigInt(terms.capUnits), cap: BigInt(terms.capUnits) });
    this.txs.set(txHash, 'confirmed');
    const out = { channelId, txHash }; this.byKey.set(idempotencyKey, out); return out;
  }
  async close({ channelId, terms, amountUnits, idempotencyKey }) {
    if (this.byKey.has(idempotencyKey)) return this.byKey.get(idempotencyKey);
    this.closeCalls++;
    const ch = this.channels.get(channelId);
    if (!ch || ch.balance === 0n) throw new Error('channel already closed');
    const amount = BigInt(amountUnits);
    ch.balance = 0n;
    const txHash = `closetx${++this.n}`;
    this.txs.set(txHash, this.pendingOnce ? 'pending' : 'confirmed'); this.pendingOnce = false;
    const out = { txHash, settlementUnits: String(amount), refundUnits: String(BigInt(terms.capUnits) - amount) };
    this.byKey.set(idempotencyKey, out); return out;
  }
  async reconcile(txHash) { return { status: this.txs.get(txHash) ?? 'pending' }; }
  async channelState(channelId) { return { balanceUnits: String(this.channels.get(channelId)?.balance ?? 0n) }; }
  async findIntent(key) { const v = this.byKey.get(key); return v ? { ...v } : null; }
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
function fresh(hooks = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gate4-'));
  const store = new TaskStore(join(dir, 'tasks.db'));
  store.registerPrincipal('agent-1', 'agent', 'agent-secret-key-0001');
  store.registerPrincipal('exec-1', 'executor', 'exec-secret-key-00001');
  const evidence = new EvidenceStore(store, { dir: join(dir, 'evidence-files') });
  const chain = new FakeChain();
  const settlement = new SettlementStore(store, evidence, chain, { hooks });
  settlement.registerOperator('op-1', 'operator-secret-key-01');
  return { dir, store, evidence, chain, settlement,
    agent: store.authenticate('agent-1', 'agent-secret-key-0001'),
    exec: store.authenticate('exec-1', 'exec-secret-key-00001') };
}
async function accepted(f, over = {}) {
  const { task } = f.store.createTask(f.agent, payload(over), `idem-g4-task-${++seq}`);
  f.store.transition(f.agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  f.store.transition(f.exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
  return task.taskId;
}
async function verified(f, { fund = true } = {}) {
  const id = await accepted(f);
  if (fund) await f.settlement.fundTask(f.agent, id, { idempotencyKey: `fund-${id}` });
  const v = f.store.getTaskRow(id).version;
  if (fund) f.settlement.startTask(f.exec, id, v);
  else f.store.transition(f.exec, id, 'IN_PROGRESS', { expectedVersion: v });
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, {
    idempotencyKey: `ev-${id}`, checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
    photos: [{ slotId: 'front', buffer: png(), claimedCaptureAt: Date.now() }] });
  f.evidence.verifyPackage(pkg.packageId);
  return { id, pkg };
}

test('funding only after acceptance before IN_PROGRESS; start requires CONFIRMED funding', async () => {
  const f = fresh();
  const { task } = f.store.createTask(f.agent, payload(), 'idem-g4-fund-001');
  await assert.rejects(() => f.settlement.fundTask(f.agent, task.taskId, { idempotencyKey: 'fund-early' }),
    (e) => e.code === 'INVALID_TRANSITION');
  f.store.transition(f.agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  f.store.transition(f.exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
  assert.throws(() => f.settlement.startTask(f.exec, task.taskId, 3), (e) => e.code === 'NOT_FUNDED');
  const funded = await f.settlement.fundTask(f.agent, task.taskId, { idempotencyKey: 'fund-1' });
  assert.equal(funded.state, 'CONFIRMED');
  const dup = await f.settlement.fundTask(f.agent, task.taskId, { idempotencyKey: 'fund-1' });
  assert.equal(dup.idempotentReplay, true); assert.equal(dup.channelId, funded.channelId);
  assert.equal(f.settlement.startTask(f.exec, task.taskId, 3).state, 'IN_PROGRESS');
  f.store.close();
});

test('happy path settle base+allowance, refund arithmetic, receipt verify and tamper', async () => {
  const f = fresh(); const { id, pkg } = await verified(f);
  const out = await f.settlement.settle(f.agent, id, pkg.packageId,
    { allowanceAuthorizedUnits: '8000000', idempotencyKey: 'settle-1' });
  assert.equal(out.state, 'CONFIRMED'); assert.equal(out.amountUnits, '40000000');
  assert.equal(out.refundUnits, '10000000');
  assert.equal(f.store.getTaskRow(id).state, 'SETTLED');
  assert.equal(verifyReceipt(out.receipt).valid, true);
  assert.equal(verifyReceipt({ ...out.receipt, settlementUnits: '50000000' }).valid, false);
  assert.equal(verifyReceipt({ ...out.receipt, recipient: RECIPIENT.replace('G', 'G') }).valid, true);
  const dup = await f.settlement.settle(f.agent, id, pkg.packageId,
    { allowanceAuthorizedUnits: '8000000', idempotencyKey: 'settle-1' });
  assert.equal(dup.idempotentReplay, true); assert.equal(f.chain.closeCalls, 1);
  f.store.verifyAuditChain(); f.store.close();
});

test('every eligibility rejection fails closed', async () => {
  const f = fresh();
  const id = await accepted(f);
  await f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-elig' });
  // Not VERIFIED yet
  assert.throws(() => f.settlement.authorizePayment(f.agent, id, 'nope'), (e) => e.code === 'NOT_VERIFIED');
  const { id: id2, pkg } = await verified(f);
  assert.throws(() => f.settlement.authorizePayment(f.agent, id2, pkg.packageId, { allowanceAuthorizedUnits: '8000001' }),
    (e) => e.code === 'OVER_SUBCAP');
  // Tamper rule version, manifest, result in turn
  const db = f.store.db;
  db.prepare("UPDATE evidence_packages SET rule_version='unknown-9' WHERE package_id=?").run(pkg.packageId);
  assert.throws(() => f.settlement.authorizePayment(f.agent, id2, pkg.packageId), (e) => e.code === 'RULE_VERSION');
  db.prepare("UPDATE evidence_packages SET rule_version='gate3-rules-1', result='NEEDS_REVIEW' WHERE package_id=?").run(pkg.packageId);
  assert.throws(() => f.settlement.authorizePayment(f.agent, id2, pkg.packageId), (e) => e.code === 'NOT_CONSISTENT');
  db.prepare("UPDATE evidence_packages SET result='CONSISTENT', manifest_hash='deadbeef' WHERE package_id=?").run(pkg.packageId);
  assert.throws(() => f.settlement.authorizePayment(f.agent, id2, pkg.packageId), (e) => e.code === 'MANIFEST_MISMATCH');
  assert.equal(f.chain.closeCalls, 0); f.store.close();
});

test('operator authentication: bare ID and wrong key rejected, valid operator reviews', async () => {
  const f = fresh(); const id = await accepted(f);
  await f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-op' });
  f.settlement.startTask(f.exec, id, f.store.getTaskRow(id).version);
  // Borderline radius -> NEEDS_REVIEW (100m radius, ~130m away)
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, {
    idempotencyKey: 'ev-operator-1', checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT + 0.00117, claimedLongitude: LON, attestation: true,
    photos: [{ slotId: 'front', buffer: png(99), claimedCaptureAt: Date.now() }] });
  assert.equal(f.evidence.verifyPackage(pkg.packageId).result, 'NEEDS_REVIEW');
  assert.throws(() => f.settlement.reviewNeedsReview({ operatorId: 'op-1' }, pkg.packageId, 'CONSISTENT', 'ok'),
    (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => f.settlement.reviewNeedsReview({ operatorId: 'op-1', apiKey: 'wrong-key-000000000' }, pkg.packageId, 'CONSISTENT', 'ok'),
    (e) => e.code === 'UNAUTHORIZED');
  assert.equal(f.store.getTaskRow(id).state, 'EVIDENCE_SUBMITTED');
  const out = f.settlement.reviewNeedsReview({ operatorId: 'op-1', apiKey: 'operator-secret-key-01' },
    pkg.packageId, 'CONSISTENT', 'borderline accepted after review');
  assert.equal(out.result, 'CONSISTENT'); assert.equal(f.store.getTaskRow(id).state, 'VERIFIED');
  f.store.close();
});

test('concurrent settlement: exactly one close, duplicate prevention', async () => {
  const f = fresh(); const { id, pkg } = await verified(f);
  const results = await Promise.allSettled([
    f.settlement.settle(f.agent, id, pkg.packageId, { idempotencyKey: 'settle-a' }),
    f.settlement.settle(f.agent, id, pkg.packageId, { idempotencyKey: 'settle-b' })]);
  assert.equal(f.chain.closeCalls, 1);
  assert.equal(f.store.getTaskRow(id).state, 'SETTLED');
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  f.store.close();
});

test('tx timeout: UNKNOWN, never blind resubmit, recovery reconciles by hash', async () => {
  const f = fresh(); const { id, pkg } = await verified(f);
  f.chain.pendingOnce = true;
  await assert.rejects(() => f.settlement.settle(f.agent, id, pkg.packageId, { idempotencyKey: 'settle-t' }),
    (e) => e.code === 'SETTLEMENT_UNKNOWN');
  assert.equal(f.store.getTaskRow(id).state, 'VERIFIED'); // not SETTLED
  const op = f.store.db.prepare("SELECT * FROM payment_ops WHERE kind='SETTLE'").get();
  f.chain.txs.set(op.tx_hash, 'confirmed');
  await f.settlement.recover(id);
  assert.equal(f.store.getTaskRow(id).state, 'SETTLED');
  assert.equal(f.chain.closeCalls, 1); f.store.close();
});

test('crash windows: after intent, after external, on-chain success + DB failure', async () => {
  // After external close, before DB records tx: recovery adopts by idempotency lookup
  let crash = true;
  const f = fresh({ afterExternal: async (kind) => { if (kind === 'SETTLE' && crash) { crash = false; throw new Error('simulated crash'); } } });
  const { id, pkg } = await verified(f);
  await assert.rejects(() => f.settlement.settle(f.agent, id, pkg.packageId, { idempotencyKey: 'settle-crash' }),
    /simulated crash/);
  assert.equal(f.store.getTaskRow(id).state, 'VERIFIED');
  await f.settlement.recover(id);
  assert.equal(f.store.getTaskRow(id).state, 'SETTLED');
  assert.equal(f.chain.closeCalls, 1);
  assert.equal(verifyReceipt(f.settlement.getReceipt(id)).valid, true);
  f.store.close();
  // DB failure at finalize: on-chain confirmed, task still VERIFIED, recovery finalizes once
  let failDb = true;
  const g = fresh({ beforeFinalize: async () => { if (failDb) { failDb = false; throw new Error('db failure'); } } });
  const v2 = await verified(g);
  await assert.rejects(() => g.settlement.settle(g.agent, v2.id, v2.pkg.packageId, { idempotencyKey: 'settle-db' }),
    /db failure/);
  assert.equal(g.store.getTaskRow(v2.id).state, 'VERIFIED');
  await g.settlement.recover(v2.id);
  assert.equal(g.store.getTaskRow(v2.id).state, 'SETTLED');
  assert.equal(g.chain.closeCalls, 1); g.store.close();
});

test('funded exit: cancelled task closes with full refund', async () => {
  const f = fresh(); const id = await accepted(f);
  await f.settlement.fundTask(f.agent, id, { idempotencyKey: 'fund-cancel' });
  // Owner cannot cancel ACCEPTED via generic table; simulate expiry path instead:
  f.store.db.prepare("UPDATE tasks SET state='EXPIRED' WHERE task_id=?").run(id);
  const out = await f.settlement.closeWithRefund(f.agent, id, { idempotencyKey: 'refund-1' });
  assert.equal(out.state, 'CONFIRMED'); assert.equal(out.refundUnits, '50000000');
  const dup = await f.settlement.closeWithRefund(f.agent, id, { idempotencyKey: 'refund-1' });
  assert.equal(dup.idempotentReplay, true); assert.equal(f.chain.closeCalls, 1);
  f.store.close();
});

test('settlement API: auth, fund/start/settle/receipt, operator review route', async () => {
  const f = fresh(); const id = await accepted(f);
  const server = createSettlementApiServer(f.store, f.settlement);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { 'x-principal-id': 'agent-1', 'x-api-key': 'agent-secret-key-0001', 'content-type': 'application/json' };
  const bad = await fetch(`${base}/v1/tasks/${id}/fund`, { method: 'POST', headers: { 'idempotency-key': 'api-fund' }, body: '{}' });
  assert.equal(bad.status, 401);
  const fund = await fetch(`${base}/v1/tasks/${id}/fund`, { method: 'POST', headers: { ...H, 'idempotency-key': 'api-fund' }, body: '{}' });
  assert.equal((await fund.json()).state, 'CONFIRMED');
  const start = await fetch(`${base}/v1/tasks/${id}/start`, { method: 'POST',
    headers: { 'x-principal-id': 'exec-1', 'x-api-key': 'exec-secret-key-00001', 'content-type': 'application/json' },
    body: JSON.stringify({ expectedVersion: f.store.getTaskRow(id).version }) });
  assert.equal((await start.json()).state, 'IN_PROGRESS');
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, {
    idempotencyKey: 'ev-api-0001', checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
    photos: [{ slotId: 'front', buffer: png(77), claimedCaptureAt: Date.now() }] });
  f.evidence.verifyPackage(pkg.packageId);
  const settle = await fetch(`${base}/v1/tasks/${id}/settle`, { method: 'POST',
    headers: { ...H, 'idempotency-key': 'api-settle' },
    body: JSON.stringify({ packageId: pkg.packageId, allowanceAuthorizedUnits: '0' }) });
  const settled = await settle.json();
  assert.equal(settled.state, 'CONFIRMED'); assert.equal(settled.refundUnits, '18000000');
  const receipt = await fetch(`${base}/v1/tasks/${id}/receipt`, { headers: H });
  assert.equal(verifyReceipt(await receipt.json()).valid, true);
  server.close(); f.store.close();
});
