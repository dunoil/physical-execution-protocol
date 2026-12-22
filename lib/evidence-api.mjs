// Gate 3 evidence HTTP routes. Party-only access, uniform 404 for
// forbidden and nonexistent evidence/tasks. Uploads are multipart with
// streaming limits enforced while receiving: the request is aborted as
// soon as total size exceeds the cap, before any decoding or storage.
// Files are never served through static paths.
import { TaskError } from './task.mjs';
import { EVIDENCE_LIMITS } from './evidence.mjs';

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

// Minimal streaming multipart parser with hard limits. Parts are held in
// memory only within the enforced total cap.
async function readMultipart(req, limits) {
  const ct = req.headers['content-type'] ?? '';
  const m = ct.match(/multipart\/form-data;\s*boundary=(.+)$/);
  if (!m) throw new TaskError('VALIDATION', 'content-type must be multipart/form-data', 422);
  const boundary = Buffer.from('--' + m[1].trim());
  const maxTotal = limits.maxTotalBytes + 256 * 1024; // metadata headroom
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxTotal) {
      req.destroy();
      throw new TaskError('IMAGE_TOO_LARGE', 'upload exceeds total size limit', 413);
    }
    chunks.push(c);
  }
  const body = Buffer.concat(chunks);
  const parts = [];
  let pos = body.indexOf(boundary);
  if (pos < 0) throw new TaskError('VALIDATION', 'malformed multipart body', 422);
  while (true) {
    pos += boundary.length;
    if (body.subarray(pos, pos + 2).toString() === '--') break;
    if (body.subarray(pos, pos + 2).toString() === '\r\n') pos += 2;
    const headerEnd = body.indexOf('\r\n\r\n', pos);
    if (headerEnd < 0) throw new TaskError('VALIDATION', 'malformed multipart part', 422);
    const headers = body.subarray(pos, headerEnd).toString('utf8');
    const nameM = headers.match(/name="([^"]+)"/);
    if (!nameM) throw new TaskError('VALIDATION', 'multipart part missing name', 422);
    const dataStart = headerEnd + 4;
    const next = body.indexOf(boundary, dataStart);
    if (next < 0) throw new TaskError('VALIDATION', 'malformed multipart body', 422);
    let dataEnd = next;
    if (body.subarray(dataEnd - 2, dataEnd).toString() === '\r\n') dataEnd -= 2;
    const data = body.subarray(dataStart, dataEnd);
    if (data.length > limits.maxFileBytes && nameM[1] !== 'metadata')
      throw new TaskError('IMAGE_TOO_LARGE', 'file exceeds size limit', 413);
    parts.push({ name: nameM[1], data: Buffer.from(data) });
    if (parts.length > 16) throw new TaskError('VALIDATION', 'too many parts', 422);
    pos = next;
  }
  return parts;
}

export async function handleEvidenceRoute(req, res, principal, url, evidence) {
  const path = url.pathname;
  const submitM = path.match(/^\/v1\/tasks\/([0-9a-f-]{36})\/evidence$/);
  const listM = submitM;
  const pkgM = path.match(/^\/v1\/evidence\/([0-9a-f-]{36})(\/verify|\/photos\/([A-Za-z0-9_-]{1,64}))?$/);
  if (!submitM && !pkgM) return false;
  try {
    if (submitM && req.method === 'POST') {
      const parts = await readMultipart(req, evidence.limits ?? EVIDENCE_LIMITS);
      const metaPart = parts.find((p) => p.name === 'metadata');
      if (!metaPart) throw new TaskError('VALIDATION', 'metadata part required', 422);
      let meta;
      try { meta = JSON.parse(metaPart.data.toString('utf8')); }
      catch { throw new TaskError('VALIDATION', 'metadata must be JSON', 422); }
      const allowed = ['checklistAnswers', 'claimedLatitude', 'claimedLongitude', 'attestation', 'captureTimes'];
      for (const k of Object.keys(meta))
        if (!allowed.includes(k)) throw new TaskError('VALIDATION', `unknown metadata field ${k}`, 422);
      const photos = parts.filter((p) => p.name !== 'metadata').map((p) => ({
        slotId: p.name, buffer: p.data,
        claimedCaptureAt: meta.captureTimes?.[p.name],
      }));
      const { package: pkg, idempotentReplay } = await evidence.submitEvidence(principal, submitM[1], {
        idempotencyKey: req.headers['idempotency-key'],
        checklistAnswers: meta.checklistAnswers,
        claimedLatitude: meta.claimedLatitude, claimedLongitude: meta.claimedLongitude,
        attestation: meta.attestation, photos,
      });
      return send(res, idempotentReplay ? 200 : 201, { package: pkg, idempotentReplay }), true;
    }
    if (listM && req.method === 'GET') {
      return send(res, 200, { packages: evidence.listPackages(principal, listM[1]) }), true;
    }
    if (pkgM && req.method === 'GET' && !pkgM[2]) {
      return send(res, 200, { package: evidence.getPackage(principal, pkgM[1]) }), true;
    }
    if (pkgM && req.method === 'GET' && pkgM[3]) {
      const { buffer, format } = evidence.downloadPhoto(principal, pkgM[1], pkgM[3]);
      res.writeHead(200, { 'content-type': format === 'jpeg' ? 'image/jpeg' : 'image/png',
        'content-length': buffer.length, 'cache-control': 'private, no-store' });
      res.end(buffer);
      return true;
    }
    if (pkgM && req.method === 'POST' && pkgM[2] === '/verify') {
      // Verification authority is server-side. Executor cannot verify own
      // evidence; agent may trigger but cannot alter the result. Only a
      // task party may trigger, others get uniform 404.
      const pkg = evidence.getPackage(principal, pkgM[1]); // party check, 404
      if (principal.role === 'executor' && principal.principalId === pkg.executorId)
        throw new TaskError('FORBIDDEN', 'executor cannot verify their own evidence', 403);
      const result = evidence.verifyPackage(pkgM[1]);
      return send(res, 200, { package: result }), true;
    }
    throw new TaskError('NOT_FOUND', 'route not found', 404);
  } catch (e) {
    if (e instanceof TaskError) return send(res, e.status, { error: { code: e.code, message: e.message } }), true;
    return send(res, 503, { error: { code: 'FAIL_CLOSED', message: 'request cannot be processed safely' } }), true;
  }
}
