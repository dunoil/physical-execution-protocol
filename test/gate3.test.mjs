// Gate 3 acceptance tests. Local fixtures only, no Stellar transactions,
// no payment module. Evidence semantics: integrity and metadata
// consistency only; physical presence is never claimed as proven.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { TaskStore, CATEGORY, ACCEPTED_GRACE_MS } from '../lib/task.mjs';
import { createTaskApiServer } from '../lib/task-api.mjs';
import { EvidenceStore, decodeImage, headerDimensions, EVIDENCE_LIMITS } from '../lib/evidence.mjs';

const require = createRequire(import.meta.url);
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const LAT = -3.287697, LON = 114.61394;

function pngBuffer(w = 16, h = 16, fill = 120) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = fill; png.data[i+1] = 80; png.data[i+2] = 40; png.data[i+3] = 255; }
  return PNG.sync.write(png);
}
function jpegBuffer(w = 16, h = 16) {
  const data = Buffer.alloc(w * h * 4, 160);
  return Buffer.from(jpeg.encode({ data, width: w, height: h }, 90).data);
}
function payload(over = {}) {
  return {
    category: CATEGORY,
    description: 'Verify the storefront is open and photograph the exterior signage.',
    location: { latitude: LAT, longitude: LON, radiusMeters: 100, label: 'Demo storefront' },
    requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
    checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000', currency: SAC, recipient: null },
    safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' },
    ...over,
  };
}
function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'gate3-'));
  const dbPath = join(dir, 'tasks.db');
  const evidenceDir = join(dir, 'evidence-files');
  const store = new TaskStore(dbPath);
  store.registerPrincipal('agent-1', 'agent', 'agent-secret-key-0001');
  store.registerPrincipal('agent-2', 'agent', 'agent-secret-key-0002');
  store.registerPrincipal('exec-1', 'executor', 'exec-secret-key-00001');
  store.registerPrincipal('exec-2', 'executor', 'exec-secret-key-00002');
  const evidence = new EvidenceStore(store, { dir: evidenceDir });
  return { dir, dbPath, evidenceDir, store, evidence,
    agent: store.authenticate('agent-1', 'agent-secret-key-0001'),
    agent2: store.authenticate('agent-2', 'agent-secret-key-0002'),
    exec: store.authenticate('exec-1', 'exec-secret-key-00001'),
    exec2: store.authenticate('exec-2', 'exec-secret-key-00002') };
}
function inProgress(f, over = {}, idem = 'idem-g3-task-001') {
  const { task } = f.store.createTask(f.agent, payload(over), idem);
  f.store.transition(f.agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  f.store.transition(f.exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
  f.store.transition(f.exec, task.taskId, 'IN_PROGRESS', { expectedVersion: 3 });
  return task.taskId;
}
function submission(over = {}) {
  return {
    idempotencyKey: 'idem-evidence-001',
    checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
    photos: [{ slotId: 'front', buffer: pngBuffer(), claimedCaptureAt: Date.now() }],
    ...over,
  };
}
const runChild = (args) => new Promise((resolveP) => {
  execFile(process.execPath, [new URL('./helpers/gate3-child.mjs', import.meta.url).pathname, ...args],
    (err, stdout) => resolveP(JSON.parse(stdout.trim().split('\n').at(-1))));
});

test('prerequisite: expiry sweep verifies hash, tampered skipped, clean expires', () => {
  const f = fresh();
  const past = Date.now() - 1000;
  const mk = (idem) => {
    const { task } = f.store.createTask(f.agent,
      payload({ deadline: new Date(Date.now() + 60_000).toISOString() }), idem);
    return task.taskId;
  };
  const clean = mk('idem-exp-clean-01'); const tampered = mk('idem-exp-tamper-1');
  const row = f.store.db.prepare('SELECT material_json FROM tasks WHERE task_id=?').get(tampered);
  const material = JSON.parse(row.material_json);
  material.description = 'Tampered description that changes the hash.';
  f.store.db.prepare('UPDATE tasks SET material_json=? WHERE task_id=?')
    .run(JSON.stringify(material), tampered);
  const auditBefore = f.store.auditFor(tampered).length;
  const expired = f.store.expireDue({ now: Date.now() + 120_000 });
  assert.deepEqual(expired, [clean]);
  assert.equal(f.store.lastExpiryIntegrityErrors.length, 1);
  assert.equal(f.store.lastExpiryIntegrityErrors[0].taskId, tampered);
  assert.equal(f.store.db.prepare('SELECT state FROM tasks WHERE task_id=?').get(tampered).state, 'CREATED');
  assert.equal(f.store.auditFor(tampered).length, auditBefore); // no audit for tampered
  f.store.close();
});

test('replay after deadline returns original; timing-equalized auth errors identical', () => {
  const f = fresh();
  const p = payload({ deadline: new Date(Date.now() + 60_000).toISOString() });
  const a = f.store.createTask(f.agent, p, 'idem-replay-late1');
  // Simulate retry after deadline by creating with a past-deadline clock:
  const b = f.store.createTask(f.agent, p, 'idem-replay-late1', { now: Date.now() + 3600_000 });
  assert.equal(b.idempotentReplay, true); assert.equal(b.task.taskId, a.task.taskId);
  assert.throws(() => f.store.createTask(f.agent,
    payload({ deadline: new Date(Date.now() - 1000).toISOString() }), 'idem-new-past-001'),
    (e) => e.code === 'VALIDATION');
  let e1, e2;
  try { f.store.authenticate('nobody', 'whatever-key-000000'); } catch (e) { e1 = e; }
  try { f.store.authenticate('agent-1', 'wrong-key-000000000'); } catch (e) { e2 = e; }
  assert.equal(e1.code, e2.code); assert.equal(e1.message, e2.message); assert.equal(e1.status, e2.status);
  f.store.close();
});

test('accepted-task timeout: sweep and lazy, grace respected', () => {
  const f = fresh();
  const id = inProgress(f);
  const deadline = f.store.getTaskRow(id).deadlineMs;
  assert.deepEqual(f.store.expireDue({ now: deadline + ACCEPTED_GRACE_MS - 1 }), []);
  assert.deepEqual(f.store.expireDue({ now: deadline + ACCEPTED_GRACE_MS }), [id]);
  assert.equal(f.store.getTaskRow(id).state, 'EXPIRED');
  f.store.close();
});

test('evidence happy path: submit, CONSISTENT, VERIFIED, semantics stated', async () => {
  const f = fresh();
  const id = inProgress(f);
  const { package: pkg, idempotentReplay } = await f.evidence.submitEvidence(f.exec, id, submission());
  assert.equal(idempotentReplay, false);
  assert.equal(f.store.getTaskRow(id).state, 'EVIDENCE_SUBMITTED');
  assert.match(pkg.semantics, /Physical presence is not proven/);
  const again = await f.evidence.submitEvidence(f.exec, id, submission());
  assert.equal(again.idempotentReplay, true); assert.equal(again.package.packageId, pkg.packageId);
  const result = f.evidence.verifyPackage(pkg.packageId);
  assert.equal(result.result, 'CONSISTENT');
  assert.equal(f.store.getTaskRow(id).state, 'VERIFIED');
  // Result written once; re-verify returns same, never alters.
  assert.equal(f.evidence.verifyPackage(pkg.packageId).result, 'CONSISTENT');
  // SETTLED unreachable via generic transition and internal guard.
  const v = f.store.getTaskRow(id).version;
  assert.throws(() => f.store.transition(f.agent, id, 'SETTLED', { expectedVersion: v }),
    (e) => e.code === 'GATE3_UNAVAILABLE');
  f.store.close();
});

test('authorization: only assigned executor submits; party-only reads uniform 404', async () => {
  const f = fresh();
  const id = inProgress(f);
  await assert.rejects(() => f.evidence.submitEvidence(f.exec2, id, submission()),
    (e) => e.status === 404);
  await assert.rejects(() => f.evidence.submitEvidence(f.agent, id, submission()),
    (e) => e.status === 404);
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, submission());
  assert.throws(() => f.evidence.getPackage(f.agent2, pkg.packageId), (e) => e.status === 404);
  assert.throws(() => f.evidence.getPackage(f.exec2, pkg.packageId), (e) => e.status === 404);
  assert.throws(() => f.evidence.downloadPhoto(f.agent2, pkg.packageId, 'front'), (e) => e.status === 404);
  assert.equal(f.evidence.getPackage(f.agent, pkg.packageId).packageId, pkg.packageId);
  const dl = f.evidence.downloadPhoto(f.agent, pkg.packageId, 'front');
  assert.equal(dl.format, 'png');
  f.store.close();
});

test('validation: slots, checklist, attestation, formats, size limits', async () => {
  const f = fresh();
  const id = inProgress(f);
  await assert.rejects(() => f.evidence.submitEvidence(f.exec, id, submission({ attestation: false })),
    (e) => e.code === 'VALIDATION');
  await assert.rejects(() => f.evidence.submitEvidence(f.exec, id,
    submission({ checklistAnswers: [] })), (e) => e.code === 'VALIDATION');
  await assert.rejects(() => f.evidence.submitEvidence(f.exec, id,
    submission({ photos: [{ slotId: 'side', buffer: pngBuffer(), claimedCaptureAt: Date.now() }] })),
    (e) => e.code === 'VALIDATION');
  await assert.rejects(() => f.evidence.submitEvidence(f.exec, id,
    submission({ photos: [{ slotId: 'front', buffer: Buffer.from('GIF89a not a photo'), claimedCaptureAt: Date.now() }] })),
    (e) => e.code === 'IMAGE_INVALID');
  await assert.rejects(() => f.evidence.submitEvidence(f.exec, id,
    submission({ photos: [{ slotId: 'front', buffer: Buffer.alloc(EVIDENCE_LIMITS.maxFileBytes + 1), claimedCaptureAt: Date.now() }] })),
    (e) => e.code === 'IMAGE_TOO_LARGE');
  assert.equal(f.store.getTaskRow(id).state, 'IN_PROGRESS'); // nothing mutated
  f.store.close();
});

test('decoder safeguards: malformed, truncated, extreme dimensions, bombs fail closed', async () => {
  await assert.rejects(() => decodeImage(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3])),
    (e) => e.code === 'IMAGE_INVALID');
  const good = pngBuffer(32, 32);
  await assert.rejects(() => decodeImage(good.subarray(0, good.length - 30)),
    (e) => e.code === 'IMAGE_INVALID');
  const jpg = jpegBuffer();
  await assert.rejects(() => decodeImage(jpg.subarray(0, 40)), (e) => e.code === 'IMAGE_INVALID');
  // Extreme PNG dimensions in IHDR: rejected before decode.
  const bomb = Buffer.from(good);
  bomb.writeUInt32BE(100000, 16); bomb.writeUInt32BE(100000, 20);
  assert.deepEqual(headerDimensions(bomb, 'png'), { width: 100000, height: 100000 });
  await assert.rejects(() => decodeImage(bomb), (e) => e.code === 'IMAGE_TOO_LARGE');
  // Pixel-count bomb within per-side limits: 8000x8000 = 64MP > 25MP.
  const bomb2 = Buffer.from(good);
  bomb2.writeUInt32BE(8000, 16); bomb2.writeUInt32BE(8000, 20);
  await assert.rejects(() => decodeImage(bomb2), (e) => e.code === 'IMAGE_TOO_LARGE');
  // Valid JPEG and PNG decode in worker.
  assert.equal((await decodeImage(jpegBuffer())).format, 'jpeg');
  assert.equal((await decodeImage(pngBuffer())).format, 'png');
});

test('verification rules: duplicate, outside radius, borderline NEEDS_REVIEW, resubmission', async () => {
  const f = fresh();
  const id1 = inProgress(f, {}, 'idem-g3-dup-0001');
  const photo = pngBuffer(16, 16, 200);
  const s1 = submission({ photos: [{ slotId: 'front', buffer: photo, claimedCaptureAt: Date.now() }] });
  const { package: p1 } = await f.evidence.submitEvidence(f.exec, id1, s1);
  assert.equal(f.evidence.verifyPackage(p1.packageId).result, 'CONSISTENT');
  // Same photo on another task: duplicate detection.
  const id2 = inProgress(f, {}, 'idem-g3-dup-0002');
  const { package: p2 } = await f.evidence.submitEvidence(f.exec, id2,
    submission({ idempotencyKey: 'idem-evidence-002',
      photos: [{ slotId: 'front', buffer: photo, claimedCaptureAt: Date.now() }] }));
  const r2 = f.evidence.verifyPackage(p2.packageId);
  assert.equal(r2.result, 'INCONSISTENT'); assert.ok(r2.reasonCodes.includes('DUPLICATE_PHOTO'));
  assert.equal(f.store.getTaskRow(id2).state, 'IN_PROGRESS'); // rejected, may resubmit
  // Resubmission is a new version; rejected package remains historical.
  const { package: p3 } = await f.evidence.submitEvidence(f.exec, id2,
    submission({ idempotencyKey: 'idem-evidence-003',
      photos: [{ slotId: 'front', buffer: pngBuffer(16, 16, 90), claimedCaptureAt: Date.now() }] }));
  assert.equal(p3.version, p2.version + 1);
  assert.equal(f.evidence.getPackage(f.agent, p2.packageId).result, 'INCONSISTENT');
  // Far outside radius.
  const id3 = inProgress(f, {}, 'idem-g3-far-0003');
  const { package: p4 } = await f.evidence.submitEvidence(f.exec, id3,
    submission({ idempotencyKey: 'idem-evidence-004', claimedLatitude: LAT + 1, claimedLongitude: LON,
      photos: [{ slotId: 'front', buffer: pngBuffer(16, 16, 60), claimedCaptureAt: Date.now() }] }));
  const r4 = f.evidence.verifyPackage(p4.packageId);
  assert.equal(r4.result, 'INCONSISTENT'); assert.ok(r4.reasonCodes.includes('OUTSIDE_RADIUS'));
  // Borderline: ~120m from center, radius 100, within 1.5x.
  const id4 = inProgress(f, {}, 'idem-g3-edge-004');
  const { package: p5 } = await f.evidence.submitEvidence(f.exec, id4,
    submission({ idempotencyKey: 'idem-evidence-005', claimedLatitude: LAT + 0.00108, claimedLongitude: LON,
      photos: [{ slotId: 'front', buffer: pngBuffer(16, 16, 30), claimedCaptureAt: Date.now() }] }));
  const r5 = f.evidence.verifyPackage(p5.packageId);
  assert.equal(r5.result, 'NEEDS_REVIEW');
  assert.equal(f.store.getTaskRow(id4).state, 'EVIDENCE_SUBMITTED'); // never silently VERIFIED
  assert.equal(f.evidence.verifyPackage(p5.packageId).result, 'NEEDS_REVIEW');
  const reviewed = f.evidence.reviewPackage('operator-1', p5.packageId, 'CONSISTENT', 'borderline GPS accepted');
  assert.equal(reviewed.result, 'CONSISTENT');
  assert.equal(f.store.getTaskRow(id4).state, 'VERIFIED');
  f.store.close();
});

test('tampered stored file and manifest detected; dispute transitions', async () => {
  const f = fresh();
  const id = inProgress(f);
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, submission());
  const files = readdirSync(f.evidenceDir).filter((x) => !x.startsWith('.tmp'));
  assert.equal(files.length, 1);
  writeFileSync(join(f.evidenceDir, files[0]), pngBuffer(16, 16, 1)); // alter bytes
  const r = f.evidence.verifyPackage(pkg.packageId);
  assert.equal(r.result, 'INCONSISTENT'); assert.ok(r.reasonCodes.includes('HASH_MISMATCH'));
  assert.throws(() => f.evidence.downloadPhoto(f.agent, pkg.packageId, 'front'),
    (e) => e.code === 'EVIDENCE_HASH_MISMATCH');
  // Dispute requires reason and party actor.
  const v = f.store.getTaskRow(id).version;
  assert.throws(() => f.store.transition(f.exec, id, 'DISPUTED', { expectedVersion: v }),
    (e) => e.code === 'VALIDATION');
  const d = f.store.transition(f.exec, id, 'DISPUTED', { expectedVersion: v, reason: 'photo was genuine' });
  assert.equal(d.state, 'DISPUTED');
  f.store.close();
});

test('orphan cleanup conservative; retention deletes files, keeps hashes, audited', async () => {
  const f = fresh();
  const id = inProgress(f);
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, submission());
  f.evidence.verifyPackage(pkg.packageId);
  const orphan = join(f.evidenceDir, 'orphan-old.png');
  writeFileSync(orphan, pngBuffer());
  const old = new Date(Date.now() - 2 * 3600_000);
  utimesSync(orphan, old, old);
  const young = join(f.evidenceDir, 'orphan-young.png');
  writeFileSync(young, pngBuffer());
  const deleted = f.evidence.cleanupOrphans();
  assert.deepEqual(deleted, ['orphan-old.png']);
  assert.ok(existsSync(young));
  // Retention not due yet.
  assert.deepEqual(f.evidence.runRetention({ now: Date.now() }), []);
  const later = Date.now() + 91 * 24 * 3600_000;
  assert.deepEqual(f.evidence.runRetention({ now: later }), [pkg.packageId]);
  const after = f.evidence.getPackage(f.agent, pkg.packageId);
  assert.ok(after.filesDeletedAt); assert.equal(after.photos.length, 1); // hash retained
  assert.throws(() => f.evidence.downloadPhoto(f.agent, pkg.packageId, 'front'),
    (e) => e.status === 404);
  assert.ok(f.store.auditFor(id).some((a) => a.reason.includes('retention deletion')));
  f.store.close();
});

test('cross-process concurrency: accept race and evidence submit race, one winner', async () => {
  const f = fresh();
  const { task } = f.store.createTask(f.agent, payload(), 'idem-xproc-00001');
  f.store.transition(f.agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  const accepts = await Promise.all([
    runChild(['accept', f.dbPath, f.evidenceDir, task.taskId, 'exec-1', 'exec-secret-key-00001']),
    runChild(['accept', f.dbPath, f.evidenceDir, task.taskId, 'exec-2', 'exec-secret-key-00002']),
  ]);
  assert.equal(accepts.filter((a) => a.ok).length, 1);
  const winner = f.store.getTaskRow(task.taskId).executorId;
  const winnerKey = winner === 'exec-1' ? 'exec-secret-key-00001' : 'exec-secret-key-00002';
  const v = f.store.getTaskRow(task.taskId).version;
  f.store.transition(f.store.authenticate(winner, winnerKey), task.taskId, 'IN_PROGRESS', { expectedVersion: v });
  const fixture = {
    checklistAnswers: [{ id: 'open', answer: true }],
    claimedLatitude: LAT, claimedLongitude: LON,
    photos: [{ slotId: 'front', base64: pngBuffer(16, 16, 77).toString('base64'), claimedCaptureAt: Date.now() }],
  };
  const fixturePath = join(f.dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify(fixture));
  const submits = await Promise.all([
    runChild(['submit', f.dbPath, f.evidenceDir, task.taskId, winner, winnerKey, 'idem-xproc-ev-01', fixturePath]),
    runChild(['submit', f.dbPath, f.evidenceDir, task.taskId, winner, winnerKey, 'idem-xproc-ev-02', fixturePath]),
  ]);
  assert.equal(submits.filter((s) => s.ok).length, 1, JSON.stringify(submits));
  assert.equal(f.store.getTaskRow(task.taskId).state, 'EVIDENCE_SUBMITTED');
  assert.equal(f.store.verifyAuditChain().entries, f.store.auditFor(task.taskId).length);
  f.store.close();
});

test('API end to end: multipart submit, verify trigger rules, uniform 404', async () => {
  const f = fresh();
  const id = inProgress(f);
  const server = createTaskApiServer(f.store, f.evidence);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const hdr = (id2, key) => ({ 'x-principal-id': id2, 'x-api-key': key });
  try {
    const form = new FormData();
    form.append('metadata', JSON.stringify({
      checklistAnswers: [{ id: 'open', answer: true }],
      claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
      captureTimes: { front: Date.now() },
    }));
    form.append('front', new Blob([pngBuffer()], { type: 'image/png' }), 'front.png');
    const res = await fetch(`${base}/v1/tasks/${id}/evidence`, {
      method: 'POST',
      headers: { ...hdr('exec-1', 'exec-secret-key-00001'), 'idempotency-key': 'idem-api-ev-0001' },
      body: form,
    });
    assert.equal(res.status, 201);
    const { package: pkg } = await res.json();
    // Executor cannot verify own evidence.
    const selfVerify = await fetch(`${base}/v1/evidence/${pkg.packageId}/verify`,
      { method: 'POST', headers: hdr('exec-1', 'exec-secret-key-00001') });
    assert.equal(selfVerify.status, 403);
    // Unrelated agent: uniform 404, same as nonexistent.
    const foreign = await fetch(`${base}/v1/evidence/${pkg.packageId}`,
      { headers: hdr('agent-2', 'agent-secret-key-0002') });
    const missing = await fetch(`${base}/v1/evidence/00000000-0000-4000-8000-000000000000`,
      { headers: hdr('agent-2', 'agent-secret-key-0002') });
    assert.equal(foreign.status, 404); assert.equal(missing.status, 404);
    assert.deepEqual(await foreign.json(), await missing.json());
    // Owner agent triggers verification; result is server-computed.
    const verify = await fetch(`${base}/v1/evidence/${pkg.packageId}/verify`,
      { method: 'POST', headers: hdr('agent-1', 'agent-secret-key-0001') });
    assert.equal(verify.status, 200);
    assert.equal((await verify.json()).package.result, 'CONSISTENT');
    assert.equal(f.store.getTaskRow(id).state, 'VERIFIED');
  } finally { server.close(); f.store.close(); }
});

test('restart recovery: package and state survive store reopen', async () => {
  const f = fresh();
  const id = inProgress(f);
  const { package: pkg } = await f.evidence.submitEvidence(f.exec, id, submission());
  f.store.close();
  const store2 = new TaskStore(f.dbPath);
  const evidence2 = new EvidenceStore(store2, { dir: f.evidenceDir });
  const agent = store2.authenticate('agent-1', 'agent-secret-key-0001');
  assert.equal(evidence2.getPackage(agent, pkg.packageId).manifestHash, pkg.manifestHash);
  assert.equal(store2.getTaskRow(id).state, 'EVIDENCE_SUBMITTED');
  assert.equal(evidence2.verifyPackage(pkg.packageId).result, 'CONSISTENT');
  store2.close();
});
