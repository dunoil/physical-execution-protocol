// Gate 2.1 P1 regression tests. Local fixtures only, no Stellar transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore, CATEGORY } from '../lib/task.mjs';
import { createTaskApiServer } from '../lib/task-api.mjs';

const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
function payload(over = {}) {
  return {
    category: CATEGORY,
    description: 'Verify the storefront is open and photograph the exterior signage.',
    location: { latitude: -3.287697, longitude: 114.61394, radiusMeters: 100, label: 'Secret Demo Storefront' },
    requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
    checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
    deadline: new Date(Date.now() + 3600_000).toISOString(),
    paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000', currency: SAC, recipient: null },
    safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' },
    ...over,
  };
}
function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'gate21-'));
  const store = new TaskStore(join(dir, 'tasks.db'));
  store.registerPrincipal('agent-1', 'agent', 'agent-secret-key-0001');
  store.registerPrincipal('agent-2', 'agent', 'agent-secret-key-0002');
  store.registerPrincipal('exec-1', 'executor', 'exec-secret-key-00001');
  store.registerPrincipal('exec-2', 'executor', 'exec-secret-key-00002');
  return { store,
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
const A2 = { id: 'agent-2', key: 'agent-secret-key-0002' };
const E1 = { id: 'exec-1', key: 'exec-secret-key-00001' };
const E2 = { id: 'exec-2', key: 'exec-secret-key-00002' };

test('P1-1 agent A cannot read agent B task; owner read still works', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-g21-read-01');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  await withApi(store, async (call) => {
    assert.equal((await call('GET', `/v1/tasks/${task.taskId}`, A2)).status, 404); // Gate 3 uniform 404
    const owner = await call('GET', `/v1/tasks/${task.taskId}`, A1);
    assert.equal(owner.status, 200);
    assert.equal(owner.json.task.material.location.label, 'Secret Demo Storefront');
    // Agent B list does not contain it either.
    const listB = await call('GET', '/v1/tasks', A2);
    assert.equal(listB.json.tasks.length, 0);
  });
  store.close();
});

test('P1-1 unassigned executor discovery limited; cannot read another executor task', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-g21-read-02');
  // CREATED (not available): executor cannot read at all.
  await withApi(store, async (call) => {
    assert.equal((await call('GET', `/v1/tasks/${task.taskId}`, E1)).status, 404); // Gate 3 uniform 404
  });
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  await withApi(store, async (call) => {
    const disc = await call('GET', `/v1/tasks/${task.taskId}`, E1);
    assert.equal(disc.status, 200); assert.equal(disc.json.task.discovery, true);
    const raw = JSON.stringify(disc.json);
    for (const secret of ['Secret Demo Storefront', 'Verify the storefront', 'Is the storefront open',
      '32000000', 'Public sidewalk', '-3.287697', '114.61394'])
      assert.ok(!raw.includes(secret), `discovery view leaks ${secret}`);
    assert.equal(disc.json.task.material.location.exactCoordinatesWithheld, true);
    const list = await call('GET', '/v1/tasks?state=AVAILABLE', E1);
    assert.equal(list.json.tasks.length, 1);
    assert.ok(!JSON.stringify(list.json).includes('Secret Demo Storefront'));
    // Accept by exec-1, then exec-2 cannot read it; assigned can, full.
    await call('POST', `/v1/tasks/${task.taskId}/transitions`, { ...E1, body: { to: 'ACCEPTED', expectedVersion: 2 } });
    assert.equal((await call('GET', `/v1/tasks/${task.taskId}`, E2)).status, 404); // Gate 3 uniform 404
    const assigned = await call('GET', `/v1/tasks/${task.taskId}`, E1);
    assert.equal(assigned.status, 200);
    assert.equal(assigned.json.task.material.location.latitude, -3.287697);
  });
  store.close();
});

function tamper(store, taskId) {
  const row = store.db.prepare('SELECT material_json FROM tasks WHERE task_id=?').get(taskId);
  const m = JSON.parse(row.material_json); m.description = 'Tampered description injected in storage.';
  store.db.prepare('UPDATE tasks SET material_json=? WHERE task_id=?').run(JSON.stringify(m), taskId);
}

test('P1-2 tampered material rejected by list endpoint, no mutation', async () => {
  const { store, agent } = freshStore();
  const { task } = store.createTask(agent, payload(), 'idem-g21-tamper1');
  const auditBefore = store.auditFor(task.taskId).length;
  tamper(store, task.taskId);
  assert.throws(() => store.listTasks(agent), (e) => e.code === 'TASK_HASH_MISMATCH');
  await withApi(store, async (call) => {
    const res = await call('GET', '/v1/tasks', A1);
    assert.equal(res.status, 503); assert.equal(res.json.error.code, 'TASK_HASH_MISMATCH');
  });
  assert.equal(store.auditFor(task.taskId).length, auditBefore);
  store.close();
});

test('P1-2 tampered material rejected during idempotent replay; clean replay works', () => {
  const { store, agent } = freshStore();
  const p = payload();
  const a = store.createTask(agent, p, 'idem-g21-tamper2');
  const replay = store.createTask(agent, p, 'idem-g21-tamper2');
  assert.equal(replay.idempotentReplay, true); assert.equal(replay.task.taskId, a.task.taskId);
  tamper(store, a.task.taskId);
  assert.throws(() => store.createTask(agent, p, 'idem-g21-tamper2'),
    (e) => e.code === 'TASK_HASH_MISMATCH');
  store.close();
});

test('P1-3 unauthorized cannot trigger lazy expiration; authorized can', () => {
  const { store, agent, agent2, exec } = freshStore();
  const soon = payload({ deadline: new Date(Date.now() + 60_000).toISOString() });
  const { task } = store.createTask(agent, soon, 'idem-g21-exp-001');
  store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1 });
  const after = Date.now() + 120_000;
  const auditBefore = store.auditFor(task.taskId).length;
  // Unrelated agent tries owner-only cancel on due task: forbidden, no expiry, no audit.
  assert.throws(() => store.transition(agent2, task.taskId, 'CANCELLED', { expectedVersion: 2, now: after }),
    (e) => e.code === 'FORBIDDEN');
  // Executor tries owner-only cancel: forbidden, no expiry.
  assert.throws(() => store.transition(exec, task.taskId, 'CANCELLED', { expectedVersion: 2, now: after }),
    (e) => e.code === 'FORBIDDEN');
  // Authorized executor but wrong version: conflict, no expiry.
  assert.throws(() => store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 99, now: after }),
    (e) => e.code === 'VERSION_CONFLICT');
  let t = store.getTaskRow(task.taskId);
  assert.equal(t.state, 'AVAILABLE'); assert.equal(t.version, 2);
  assert.equal(store.auditFor(task.taskId).length, auditBefore);
  // Authorized executor accept on due task triggers deterministic expiration.
  assert.throws(() => store.transition(exec, task.taskId, 'ACCEPTED', { expectedVersion: 2, now: after }),
    (e) => e.code === 'EXPIRED');
  t = store.getTaskRow(task.taskId);
  assert.equal(t.state, 'EXPIRED'); assert.equal(t.version, 3);
  const audit = store.auditFor(task.taskId);
  assert.equal(audit.length, auditBefore + 1);
  assert.equal(audit.at(-1).to_state, 'EXPIRED');
  assert.equal(store.verifyAuditChain().entries, audit.length);
  store.close();
});

test('P1-3 authorized owner publish on due CREATED task expires deterministically', () => {
  const { store, agent, agent2 } = freshStore();
  const soon = payload({ deadline: new Date(Date.now() + 60_000).toISOString() });
  const { task } = store.createTask(agent, soon, 'idem-g21-exp-002');
  const after = Date.now() + 120_000;
  assert.throws(() => store.transition(agent2, task.taskId, 'AVAILABLE', { expectedVersion: 1, now: after }),
    (e) => e.code === 'FORBIDDEN');
  assert.equal(store.getTaskRow(task.taskId).state, 'CREATED');
  assert.throws(() => store.transition(agent, task.taskId, 'AVAILABLE', { expectedVersion: 1, now: after }),
    (e) => e.code === 'EXPIRED');
  assert.equal(store.getTaskRow(task.taskId).state, 'EXPIRED');
  store.close();
});
