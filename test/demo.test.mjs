// Gate 5 demo surface tests: real backend APIs through the unified
// demo server, local adapter only, proof served read-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createDemoServer } from '../lib/demo-server.mjs';
const { PNG } = createRequire(import.meta.url)('pngjs');
const LAT = -3.287697, LON = 114.61394;
function png() {
  const p = new PNG({ width: 16, height: 16 });
  for (let i = 0; i < p.data.length; i += 4) { p.data[i]=90; p.data[i+1]=140; p.data[i+2]=200; p.data[i+3]=255; }
  return PNG.sync.write(p);
}
async function withServer(fn) {
  const server = createDemoServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); server.demoContext.store.close(); }
}
test('demo page labels seeded executor, synthetic evidence, local adapter', async () => {
  await withServer(async (base) => {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /seeded executor/i);
    assert.match(html, /synthetic evidence/i);
    assert.match(html, /No Stellar transaction is created here/);
    assert.match(html, /physical presence is never claimed/i);
  });
});
test('proof endpoint serves actual testnet proof with explorer links and verified receipt', async () => {
  await withServer(async (base) => {
    const p = await (await fetch(base + '/demo/proof')).json();
    assert.equal(p.kind, 'actual-stellar-testnet-proof');
    assert.equal(p.channelId, 'CCP6UTPJAEVBLGDEA7OVRW36PIINIKVKODO7JCLABSS5S4FVYKMEEOY3');
    assert.match(p.explorer.fundTx, /stellar\.expert\/explorer\/testnet\/tx\/e78713c4/);
    assert.equal(p.receiptVerification.valid, true);
    assert.equal(p.receiptVerification.trusted, true);
    assert.equal(p.tamperedReceiptVerification.valid, false);
  });
});
test('full local flow through existing APIs settles with signed receipt', async () => {
  await withServer(async (base) => {
    const boot = await (await fetch(base + '/demo/bootstrap')).json();
    assert.equal(boot.executor.seeded, true);
    const call = async (path, { method='GET', who='agent', body, form, idem } = {}) => {
      const p = boot[who];
      const headers = { 'x-principal-id': p.principalId, 'x-api-key': p.apiKey };
      if (idem) headers['idempotency-key'] = idem;
      let payload;
      if (form) payload = form;
      else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
      const r = await fetch(base + path, { method, headers, body: payload });
      const data = await r.json();
      assert.ok(r.ok, `${path} ${r.status} ${JSON.stringify(data)}`);
      return data;
    };
    let { task } = await call('/v1/tasks', { method: 'POST', idem: 'demo-test-task', body: {
      category: 'public-location-verification',
      description: 'Verify the storefront is open and photograph the exterior signage.',
      location: { latitude: LAT, longitude: LON, radiusMeters: 100, label: 'Demo storefront' },
      requiredPhotos: [{ id: 'front', instruction: 'Photograph the storefront front' }],
      checklist: [{ id: 'open', question: 'Is the storefront open?', answerType: 'boolean' }],
      deadline: new Date(Date.now() + 3600_000).toISOString(),
      paymentTerms: { baseUnits: '32000000', allowanceSubcapUnits: '8000000', capUnits: '50000000',
        currency: boot.currency, recipient: boot.recipient },
      safetyRestrictions: { publicAccessOnly: true, exteriorOnly: true, notes: 'Public sidewalk only.' } } });
    ({ task } = await call(`/v1/tasks/${task.taskId}/transitions`,
      { method: 'POST', body: { to: 'AVAILABLE', expectedVersion: task.version } }));
    ({ task } = await call(`/v1/tasks/${task.taskId}/transitions`,
      { method: 'POST', who: 'executor', body: { to: 'ACCEPTED', expectedVersion: task.version } }));
    const funded = await call(`/v1/tasks/${task.taskId}/fund`,
      { method: 'POST', body: {}, idem: 'demo-test-fund' });
    assert.match(funded.channelId, /^LOCAL-DEMO-CHANNEL-/);
    ({ task } = await call(`/v1/tasks/${task.taskId}`));
    await call(`/v1/tasks/${task.taskId}/start`,
      { method: 'POST', who: 'executor', body: { expectedVersion: task.version } });
    const form = new FormData();
    form.append('metadata', JSON.stringify({ checklistAnswers: [{ id: 'open', answer: true }],
      claimedLatitude: LAT, claimedLongitude: LON, attestation: true,
      captureTimes: { front: Date.now() } }));
    form.append('front', new Blob([png()], { type: 'image/png' }), 'synthetic.png');
    const { package: pkg } = await call(`/v1/tasks/${task.taskId}/evidence`,
      { method: 'POST', who: 'executor', form, idem: 'demo-test-evidence' });
    const verified = await call(`/v1/evidence/${pkg.packageId}/verify`, { method: 'POST', body: {} });
    assert.equal(verified.package.result, 'CONSISTENT');
    const settled = await call(`/v1/tasks/${task.taskId}/settle`, { method: 'POST',
      body: { packageId: pkg.packageId, allowanceAuthorizedUnits: '8000000' }, idem: 'demo-test-settle' });
    assert.equal(settled.amountUnits, '40000000');
    assert.equal(settled.refundUnits, '10000000');
    const check = await (await fetch(base + '/demo/verify-receipt', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ receipt: settled.receipt, source: 'local' }) })).json();
    assert.equal(check.valid, true); assert.equal(check.trusted, true);
  });
});
