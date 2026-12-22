// Gate 2 acceptance tests. Local fixtures only, no Stellar transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore, TaskError, computeTaskHash, canonicalize, CATEGORY } from '../lib/task.mjs';
import { createTaskApiServer } from '../lib/task-api.mjs';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
function payload(over = {}) {
  return {
    category: CATEGORY,
    description: 'Verify the storefront is open and photograph the exterior signage.',
    location: { latitude: -3.287697, longitude: 114.61394, radiusMeters: 100, label: 'Demo storefront' },
    requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
    checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000', currency: SAC, recipient: null },
    safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' },
    ...over,
  };
}
function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'gate2-'));
  const dbPath = join(dir, 'tasks.db');
  const store = new TaskStore(dbPath);
  store.registerPrincipal('agent-1', 'agent', 'agent-secret-key-0001');
  store.registerPrincipal('agent-2', 'agent', 'agent-secret-key-0002');
  store.registerPrincipal('exec-1', 'executor', 'exec-secret-key-00001');
  store.registerPrincipal('exec-2', 'executor', 'exec-secret-key-00002');
  return { store, dbPath, dir,
    agent: store.authenticate('agent-1', 'agent-secret-key-0001'),
    agent2: store.authenticate('agent-2', 'agent-secret-key-0002'),
    exec: store.authenticate('exec-1', 'exec-secret-key-00001'),
    exec2: store.authenticate('exec-2', 'exec-secret-key-00002') };
}
async function withApi(store, fn) {
  const server = createTaskApiServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { id, key, body, idem } = {}) => {
    const res = await fetch(base + path, { method,
      headers: { 'content-type': 'application/json',
        ...(id ? { 'x-principal-id': id, 'x-api-key': key } : {}),
        ...(idem ? { 'idempotency-key': idem } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  try { return await fn(call); } finally { server.close(); }
}
const A1 = { id: 'agent-1', key: 'agent-secret-key-0001' };
const E1 = { id: 'exec-1', key: 'exec-secret-key-00001' };
const E2 = { id: 'exec-2', key: 'exec-secret-key-00002' };

test('valid creation, publish, accept, start lifecycle with audit chain', () => {
  const { store, agent, exec } = freshStore();
  const { task, idempotentReplay } = store.createTask(agent, payload(), 'idem-create-0001');
  assert.equal(idempotentReplay, false); assert.equal(task.state, 'CREATED'); assert.equal(task.version, 1);
  assert.match(task.taskHash, /^[0-9a-f]{64}$/);
  let t = store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  t = store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 2 });
  assert.equal(t.executorId, 'exec-1');
  t = store.transition(exec, task.taskId, 'IN_PROGRESS', { expectedVersion: 3 });
  assert.equal(t.state, 'IN_PROGRESS'); assert.equal(t.version, 4);
  assert.equal(store.auditFor(task.taskId).length, 4);
  assert.equal(store.verifyAuditChain().entries, 4);
  store.close();
});

test('duplicate creation idempotent, duplicate key conflict, task id uniqueness', () => {
  const { store, agent } = freshStore();
  const p = payload();
  const a = store.createTask(agent, p, 'idem-dup-000001');
  const b = store.createTask(agent, p, 'idem-dup-000001');
  assert.equal(b.idempotentReplay, true); assert.equal(b.task.taskId, a.task.taskId);
  assert.throws(() => store.createTask(agent, payload({ description: 'A different description entirely here.' }), 'idem-dup-000001'),
    (e) => e.code === 'CONFLICT');
  const c = store.createTask(agent, p, 'idem-dup-000002');
  assert.notEqual(c.task.taskId, a.task.taskId);
  store.close();
});

test('invalid parameters and unknown fields rejected', () => {
  const { store, agent } = freshStore();
  const bad = [
    payload({ category: 'delivery' }),
    payload({ location: { latitude: 91, longitude: 0, radiusMeters: 100, label: 'x' } }),
    payload({ deadline: new Date(Date.now() - 1000).toISOString() }),
    payload({ paymentTerms: { baseUnits: '0', allowanceSubcapUnits: '0', capUnits: '10', currency: SAC, recipient: null } }),
    payload({ paymentTerms: { baseUnits: '40000000', allowanceSubcapUnits: '20000000', capUnits: '50000000', currency: SAC, recipient: null } }),
    payload({ paymentTerms: { baseUnits: '1', allowanceSubcapUnits: '0', capUnits: '2000000000', currency: SAC, recipient: null } }),
    payload({ paymentTerms: { baseUnits: '1', allowanceSubcapUnits: '0', capUnits: '10', currency: 'USD', recipient: null } }),
    payload({ safetyRestrictions: { publicAccessOnly: false, exteriorOnly: true, notes: '' } }),
    { ...payload(), surprise: true },
    payload({ checklist: [] }),
  ];
  bad.forEach((p, i) => assert.throws(() => store.createTask(agent, p, `idem-bad-00000${i}`),
    (e) => e.code === 'VALIDATION', `case ${i}`));
  store.close();
});

test('unauthorized agent and wrong role rejected', async () => {
  const { store, exec } = freshStore();
  assert.throws(() => store.authenticate('agent-1', 'wrong-key-000000000'), (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => store.authenticate('nobody', 'whatever-key-000000'), (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => store.createTask(exec, payload(), 'idem-role-00001'), (e) => e.code === 'FORBIDDEN');
  await withApi(store, async (call) => {
    assert.equal((await call('GET', '/v1/tasks')).status, 401);
    assert.equal((await call('POST', '/v1/tasks', { ...E1, body: payload(), idem: 'idem-api-role01' })).status, 403);
  });
  store.close();
});

test('plaintext API key absence in persistent storage', () => {
  const { store, dbPath, dir } = freshStore();
  store.close();
  const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)));
  const all = Buffer.concat(bytes).toString('latin1');
  for (const secret of ['agent-secret-key-0001', 'exec-secret-key-00001'])
    assert.equal(all.includes(secret), false, 'plaintext key found in storage');
  assert.ok(dbPath.endsWith('tasks.db'));
});

test('invalid transitions, actor authorization, Gate 3 states unavailable via store and API', async () => {
  const { store, agent, agent2, exec } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-trans-0001');
  assert.throws(() => store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 1 }),
    (e) => e.code === 'INVALID_TRANSITION');
  assert.throws(() => store.transition(agent2, task.taskId, 'AVAILABLE', { expectedVersion: 1 }),
    (e) => e.code === 'FORBIDDEN');
  for (const s of ['EVIDENCE_SUBMITTED', 'VERIFIED', 'SETTLED'])
    assert.throws(() => store.transition(agent, task.taskId, s, { expectedVersion: 1 }),
      (e) => e.code === 'GATE3_UNAVAILABLE');
  await withApi(store, async (call) => {
    for (const s of ['EVIDENCE_SUBMITTED', 'VERIFIED', 'SETTLED']) {
      const r = await call('POST', `/v1/tasks/${task.taskId}/transitions`,
        { ...A1, body: { to: s, expectedVersion: 1 } });
      assert.equal(r.status, 409); assert.equal(r.json.error.code, 'GATE3_UNAVAILABLE');
    }
    const r = await call('POST', `/v1/tasks/${task.taskId}/transitions`,
      { ...A1, body: { to: 'AVAILABLE', expectedVersion: 1, extra: 1 } });
    assert.equal(r.status, 422);
  });
  assert.equal(store.getTaskRow(task.taskId).state, 'CREATED');
  store.close();
});

test('concurrent transitions: one winner, version conflict for loser', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-conc-00001');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  await withApi(store, async (call) => {
    const [r1, r2] = await Promise.all([
      call('POST', `/v1/tasks/${task.taskId}/transitions`, { ...E1, body: { to: 'ACCEPTED', expectedVersion: 2 } }),
      call('POST', `/v1/tasks/${task.taskId}/transitions`, { ...E2, body: { to: 'ACCEPTED', expectedVersion: 2 } }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
  });
  const t = store.getTaskRow(task.taskId);
  assert.equal(t.state, 'ACCEPTED'); assert.equal(t.version, 3);
  assert.equal(store.auditFor(task.taskId).filter((a) => a.to_state === 'ACCEPTED').length, 1);
  store.close();
});

test('expiration deterministic, expired acceptance rejected, sweep', () => {
  const { store, agent, exec } = freshStore();
  const soon = payload({ deadline: new Date(Date.now() + 60_000).toISOString() });
  const { task } = store.createTask(agent, soon, 'idem-exp-000001');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  const after = Date.now() + 120_000;
  assert.throws(() => store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 2, now: after }),
    (e) => e.code === 'EXPIRED');
  assert.equal(store.getTaskRow(task.taskId).state, 'EXPIRED');
  assert.throws(() => store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 3, now: after }),
    (e) => e.code === 'INVALID_TRANSITION');
  const { task: t2 } = store.createTask(agent, soon, 'idem-exp-000002');
  assert.deepEqual(store.expireDue({ now: after }), [t2.taskId]);
  assert.equal(store.getTaskRow(t2.taskId).state, 'EXPIRED');
  store.close();
});

test('cancellation rules and dispute entry', () => {
  const { store, agent, exec, exec2 } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-cancel-001');
  assert.equal(store.transition(agent, task.taskId, 'CANCELLED', { expectedVersion: 1 }).state, 'CANCELLED');
  const { task: t2 } = store.createTask(agent, payload(), 'idem-cancel-002');
  store.transition(agent, t2.taskId, 'AVAILABLE', { expectedVersion: 1 });
  store.transition(exec, t2.taskId, 'ACCEPTED', { expectedVersion: 2 });
  assert.throws(() => store.transition(exec2, t2.taskId, 'DISPUTED', { expectedVersion: 3 }),
    (e) => e.code === 'FORBIDDEN');
  assert.equal(store.transition(agent, t2.taskId, 'DISPUTED', { expectedVersion: 3, reason: 'no-show' }).state, 'DISPUTED');
  store.close();
});

test('payment terms immutable after creation, modification attempts rejected', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-terms-0001');
  assert.throws(() => store.modifyPaymentTerms(agent, task.taskId, { baseUnits: '1' }),
    (e) => e.code === 'TERMS_IMMUTABLE');
  await withApi(store, async (call) => {
    const r = await call('PATCH', `/v1/tasks/${task.taskId}/payment-terms`,
      { ...A1, body: { baseUnits: '1', allowanceSubcapUnits: '0', capUnits: '10', currency: SAC, recipient: null } });
    assert.equal(r.status, 409); assert.equal(r.json.error.code, 'TERMS_IMMUTABLE');
  });
  assert.equal(store.getTaskRow(task.taskId).material.paymentTerms.baseUnits, '32000000');
  store.close();
});

test('restart persistence and database unavailable fail closed', () => {
  const { store, dbPath, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-restart-01');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  store.close();
  const reopened = new TaskStore(dbPath);
  const t = reopened.getTaskRow(task.taskId);
  assert.equal(t.state, 'AVAILABLE'); assert.equal(t.version, 2); assert.equal(t.taskHash, task.taskHash);
  assert.equal(reopened.verifyAuditChain().entries, 2);
  reopened.close();
  assert.throws(() => new TaskStore('/nonexistent-dir-xyz/tasks.db'), (e) => e.code === 'DB_UNAVAILABLE');
  const { store: s2, agent: a2 } = freshStore();
  s2.close();
  assert.throws(() => s2.createTask(a2, payload(), 'idem-closed-001'),
    (e) => e instanceof TaskError);
});

test('task hash canonical, consistent, changes with any material field', () => {
  const { store, agent } = freshStore();
  const p = payload();
  const { task } = store.createTask(agent, p, 'idem-hash-00001');
  assert.equal(computeTaskHash(task.material), task.taskHash);
  // Key order does not change the hash.
  const reordered = JSON.parse(canonicalize(task.material));
  assert.equal(computeTaskHash(reordered), task.taskHash);
  const mutations = [
    { ...task.material, agentId: 'agent-2' },
    { ...task.material, description: 'Changed description for hashing.' },
    { ...task.material, location: { ...task.material.location, latitude: 0 } },
    { ...task.material, checklist: [{ id: 'open', question: 'Different?', answerType: 'boolean' }] },
    { ...task.material, deadline: new Date(Date.now() + 7200_000).toISOString() },
    { ...task.material, paymentTerms: { ...task.material.paymentTerms, baseUnits: '1' } },
    { ...task.material, safetyRestrictions: { ...task.material.safetyRestrictions, notes: 'changed' } },
    { ...task.material, requiredPhotos: [{ id: 'back', instruction: 'Photograph the back' }] },
  ];
  for (const m of mutations) assert.notEqual(computeTaskHash(m), task.taskHash);
  store.close();
});

test('exact coordinates protected from unauthorized API responses', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-coords-001');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  await withApi(store, async (call) => {
    const owner = await call('GET', `/v1/tasks/${task.taskId}`, A1);
    assert.equal(owner.json.task.material.location.latitude, -3.287697);
    const browser = await call('GET', `/v1/tasks/${task.taskId}`, E1);
    assert.notEqual(browser.json.task.material.location.latitude, -3.287697);
    assert.equal(browser.json.task.material.location.exactCoordinatesWithheld, true);
    const list = await call('GET', '/v1/tasks?state=AVAILABLE', E1);
    assert.equal(list.json.tasks.length, 1);
    assert.notEqual(list.json.tasks[0].material.location.longitude, 114.61394);
    // After acceptance the assigned executor sees exact coordinates.
    await call('POST', `/v1/tasks/${task.taskId}/transitions`, { ...E1, body: { to: 'ACCEPTED', expectedVersion: 2 } });
    const assigned = await call('GET', `/v1/tasks/${task.taskId}`, E1);
    assert.equal(assigned.json.task.material.location.latitude, -3.287697);
    const other = await call('GET', `/v1/tasks/${task.taskId}`, E2);
    assert.equal(other.status, 404); // Gate 3 uniform 404: unassigned executor cannot read another executor's task
  });
  store.close();
});

test('audit hash-chain tampering detected and fails closed', () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-audit-0001');
  store.db.prepare("UPDATE audit_log SET reason='forged' WHERE seq=1").run();
  assert.throws(() => store.verifyAuditChain(), (e) => e.code === 'AUDIT_CHAIN_BROKEN');
  assert.throws(() => store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 }),
    (e) => e.code === 'AUDIT_CHAIN_BROKEN');
  assert.equal(store.getTaskRow(task.taskId).state, 'CREATED');
  store.close();
});

test('atomic rollback if audit-log insertion fails', () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-atomic-001');
  store.db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log
    WHEN NEW.to_state='AVAILABLE' BEGIN SELECT RAISE(ABORT,'injected audit failure'); END;`);
  assert.throws(() => store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 }),
    (e) => e.code === 'DB_UNAVAILABLE');
  const t = store.getTaskRow(task.taskId);
  assert.equal(t.state, 'CREATED'); assert.equal(t.version, 1);
  assert.equal(store.auditFor(task.taskId).length, 1);
  store.db.exec('DROP TRIGGER fail_audit');
  assert.equal(store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 }).state, 'AVAILABLE');
  store.close();
});

test('API end to end: create, list, audit party-only', async () => {
  const { store } = freshStore();
  await withApi(store, async (call) => {
    const p = payload();
    const created = await call('POST', '/v1/tasks', { ...A1, body: p, idem: 'idem-api-000001' });
    assert.equal(created.status, 201);
    const replay = await call('POST', '/v1/tasks', { ...A1, body: p, idem: 'idem-api-000001' });
    assert.equal(replay.status, 200); assert.equal(replay.json.idempotentReplay, true);
    assert.equal(replay.json.task.taskId, created.json.task.taskId);
    const id = created.json.task.taskId;
    const audit = await call('GET', `/v1/tasks/${id}/audit`, A1);
    assert.equal(audit.status, 200); assert.equal(audit.json.audit.length, 1);
    assert.equal((await call('GET', `/v1/tasks/${id}/audit`, E1)).status, 404); // Gate 3 uniform 404
    assert.equal((await call('GET', '/v1/nope', A1)).status, 404);
  });
  store.close();
});
