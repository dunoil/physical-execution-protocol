import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CommitmentStore, PaymentError, horizonUsdcBalance } from '../lib/payment.mjs';

const run = promisify(execFile);
const terms = { baseUnits: '32000000', allowanceSubcapUnits: '8000000', allowanceAuthorizedUnits: '0', capUnits: '50000000', recipient: 'GRECIPIENT', currency: 'USDC' };
function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'gate1-'));
  const path = join(dir, 'gate1.db');
  const store = new CommitmentStore(path);
  store.registerChannel({ channelId: 'CCHAN', taskHash: 'taskhash1', terms });
  return { store, path };
}
const auth = (store, over = {}) => store.authorize({
  channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: '8000000',
  idempotencyKey: 'k1', signerRole: 'commitment', signerPublicKey: 'GCOMMIT',
  commitmentPublicKey: 'GCOMMIT', allowlist: ['CCHAN'], ...over });
const code = (fn) => { try { fn(); return 'NO_THROW'; } catch (e) { return e.code; } };

test('authorize monotonic cumulative and idempotent retry', () => {
  const { store } = fresh();
  assert.equal(auth(store).cumulativeUnits, '8000000');
  const retry = auth(store); // same key, same commitment
  assert.equal(retry.idempotentReplay, true);
  assert.equal(store.highest('CCHAN').highest_units, '8000000');
  store.close();
});

test('replay and conflict rejected', () => {
  const { store } = fresh();
  auth(store);
  assert.equal(code(() => auth(store, { idempotencyKey: 'k2' })), 'REPLAY'); // equal amount, new key
  assert.equal(code(() => auth(store, { idempotencyKey: 'k3', cumulativeUnits: '100' })), 'REPLAY');
  assert.equal(code(() => auth(store, { cumulativeUnits: '16000000' })), 'CONFLICT'); // same key diff amount
  assert.equal(code(() => auth(store, { idempotencyKey: 'k4', cumulativeUnits: '16000000', taskHash: 'other' })), 'CONFLICT');
  store.close();
});

test('over-cap, over-authorized allowance, non-allowlisted, unauthorized signer rejected', () => {
  const { store } = fresh();
  assert.equal(code(() => auth(store, { cumulativeUnits: '50000001' })), 'OVER_CAP');
  assert.equal(code(() => auth(store, { cumulativeUnits: '40000000' })), 'OVER_AUTHORIZED'); // base 32M, allowance authorized 0
  assert.equal(code(() => auth(store, { allowlist: ['COTHER'] })), 'NOT_ALLOWLISTED');
  assert.equal(code(() => auth(store, { signerRole: 'executor' })), 'UNAUTHORIZED_SIGNER');
  assert.equal(code(() => auth(store, { signerPublicKey: 'GEXECUTOR' })), 'UNAUTHORIZED_SIGNER');
  assert.equal(store.highest('CCHAN').highest_units, '0');
  store.close();
});

test('hybrid terms validation: base plus sub-cap cannot exceed cap', () => {
  const { store } = fresh();
  assert.equal(code(() => store.registerChannel({ channelId: 'C2', taskHash: 't', terms: { ...terms, baseUnits: '45000000' } })), 'BAD_TERMS');
  store.close();
});

test('restart mid-session: highest survives, replay rejected after reopen', () => {
  const { store, path } = fresh();
  auth(store);
  auth(store, { idempotencyKey: 'k2', cumulativeUnits: '16000000' });
  store.close();
  const reopened = new CommitmentStore(path);
  assert.equal(reopened.highest('CCHAN').highest_units, '16000000');
  assert.equal(code(() => auth(reopened, { idempotencyKey: 'k3', cumulativeUnits: '8000000' })), 'REPLAY');
  assert.equal(auth(reopened, { idempotencyKey: 'k4', cumulativeUnits: '24000000' }).cumulativeUnits, '24000000');
  reopened.close();
});

test('database unavailable fails closed, no signing path reached', () => {
  assert.throws(() => new CommitmentStore('/nonexistent-dir-xyz/gate1.db'),
    (e) => e instanceof PaymentError && e.code === 'DB_UNAVAILABLE');
  const { store } = fresh();
  store.close(); // subsequent use must fail closed, not silently authorize
  assert.equal(code(() => auth(store)), 'DB_UNAVAILABLE');
});

test('concurrent multi-process requests: integrity holds, highest is max accepted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate1-conc-'));
  const path = join(dir, 'gate1.db');
  const store = new CommitmentStore(path);
  store.registerChannel({ channelId: 'CCHAN', taskHash: 'taskhash1',
    terms: { ...terms, allowanceAuthorizedUnits: '8000000' } });
  store.close();
  const amounts = ['8000000', '16000000', '24000000', '32000000', '40000000'];
  const results = await Promise.all(amounts.map((a, i) =>
    run(process.execPath, [new URL('./helpers/authorize-child.mjs', import.meta.url).pathname, path, a, `conc-${i}`])
      .then(({ stdout }) => JSON.parse(stdout.trim()))));
  const accepted = results.filter((r) => r.ok).map((r) => BigInt(r.cumulativeUnits));
  assert.ok(accepted.length >= 1);
  const check = new CommitmentStore(path);
  assert.equal(BigInt(check.highest('CCHAN').highest_units), accepted.reduce((m, x) => x > m ? x : m, 0n));
  check.close();
});

test('crash during persistence: uncommitted write rolled back', async () => {
  const { store, path } = fresh();
  auth(store);
  store.close();
  await run(process.execPath, [new URL('./helpers/crash-child.mjs', import.meta.url).pathname, path]).catch(() => {});
  const check = new CommitmentStore(path);
  assert.equal(check.highest('CCHAN').highest_units, '8000000'); // not 999
  check.close();
});

test('Horizon unavailable fails closed', async () => {
  await assert.rejects(
    horizonUsdcBalance({ horizonUrl: 'http://127.0.0.1:1', publicKey: 'G X'.replace(' ', ''), issuer: 'GISSUER' }),
    (e) => e.code === 'HORIZON_UNAVAILABLE');
});

test('timeout-after-submission reconciliation: pending, confirmed, failed, never resubmit', async () => {
  const { store } = fresh();
  store.recordSubmission('hash1', 'close', 'CCHAN');
  assert.equal((await store.reconcileSubmission('hash1', async () => { throw new Error('timeout'); })).status, 'pending');
  assert.equal((await store.reconcileSubmission('hash1', async () => ({}) )).status, 'pending'); // not found yet
  assert.equal((await store.reconcileSubmission('hash1', async () => ({ successful: true }))).status, 'confirmed');
  store.recordSubmission('hash2', 'close', 'CCHAN');
  assert.equal((await store.reconcileSubmission('hash2', async () => ({ successful: false }))).status, 'failed');
  store.close();
});

test('SQLite MPP store adapter atomic update persists across reopen', async () => {
  const { store, path } = fresh();
  const kv = store.mppStore();
  await kv.put('k', { cumulative: '8000000' });
  const out = await kv.update('k', (cur) => ({ op: 'set', value: { cumulative: '16000000' }, result: cur.cumulative }));
  assert.equal(out, '8000000');
  store.close();
  const reopened = new CommitmentStore(path);
  assert.deepEqual(await reopened.mppStore().get('k'), { cumulative: '16000000' });
  reopened.close();
});
