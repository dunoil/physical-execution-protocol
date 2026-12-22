// Cross-process Gate 3 test child: separate Node process, same SQLite DB.
// Usage: node gate3-child.mjs <mode> <dbPath> <evidenceDir> <taskId> <principalId> <apiKey> [idemKey]
import { readFileSync } from 'node:fs';
import { TaskStore } from '../../lib/task.mjs';
import { EvidenceStore } from '../../lib/evidence.mjs';

const [mode, dbPath, evidenceDir, taskId, principalId, apiKey, idemKey, fixturePath] = process.argv.slice(2);
const store = new TaskStore(dbPath);
try {
  const principal = store.authenticate(principalId, apiKey);
  if (mode === 'accept') {
    const task = store.getTaskRow(taskId);
    const t = store.transition(principal, taskId, 'ACCEPTED', { expectedVersion: task.version });
    console.log(JSON.stringify({ ok: true, state: t.state }));
  } else if (mode === 'submit') {
    const evidence = new EvidenceStore(store, { dir: evidenceDir });
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    const out = await evidence.submitEvidence(principal, taskId, {
      idempotencyKey: idemKey,
      checklistAnswers: fixture.checklistAnswers,
      claimedLatitude: fixture.claimedLatitude, claimedLongitude: fixture.claimedLongitude,
      attestation: true,
      photos: fixture.photos.map((p) => ({ slotId: p.slotId,
        buffer: Buffer.from(p.base64, 'base64'), claimedCaptureAt: p.claimedCaptureAt })),
    });
    console.log(JSON.stringify({ ok: true, packageId: out.package.packageId }));
  } else {
    console.log(JSON.stringify({ ok: false, code: 'BAD_MODE' }));
  }
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code ?? 'ERROR', message: e.message }));
} finally { store.close(); }
