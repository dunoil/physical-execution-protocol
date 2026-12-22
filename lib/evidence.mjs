// Gate 3 evidence submission and verification for public-location
// verification only. No Stellar transactions, no payment module import,
// no funding/signing/settlement/refunds, no AI image verification.
//
// Semantics, kept distinct everywhere:
// - File integrity: SHA-256 hashes prove bytes unchanged since submission.
// - Metadata consistency: GPS, timestamps, radius, checklist agree with
//   each other and the task, assessed probabilistically.
// - Physical presence: NOT proven by any automated check here. The label
//   "physically verified" is never used. VERIFIED means evidence passed
//   consistency verification, nothing more.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { TaskError, canonicalize, computeTaskHash, isTaskParty, ACCEPTED_GRACE_MS } from './task.mjs';

export const EVIDENCE_LIMITS = {
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  maxWidth: 8000, maxHeight: 8000, maxPixels: 25_000_000,
  decodeTimeoutMs: 5000, decodeConcurrency: 2, decodeQueueMax: 8,
};
export const RETENTION_TERMINAL_MS = 90 * 24 * 3600 * 1000;
export const RETENTION_VERIFIED_MS = 30 * 24 * 3600 * 1000;
const TERMINAL = ['REJECTED', 'CANCELLED', 'EXPIRED', 'VERIFIED'];

function fail(msg, code = 'VALIDATION', status = 422) { throw new TaskError(code, msg, status); }
export function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }

// --- Image header dimension parsing (BEFORE full decode) ---
// Header/magic checks are a first filter only, never full validation.
export function sniffFormat(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return null;
}
export function headerDimensions(buf, format) {
  if (format === 'png') {
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') fail('malformed PNG: missing IHDR', 'IMAGE_INVALID');
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (format === 'jpeg') {
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) fail('malformed JPEG: bad marker', 'IMAGE_INVALID');
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (len < 2 || off + 2 + len > buf.length + 2) fail('malformed JPEG: truncated segment', 'IMAGE_INVALID');
      // SOF0, SOF1, SOF2 carry dimensions
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (off + 9 > buf.length) fail('malformed JPEG: truncated SOF', 'IMAGE_INVALID');
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      if (marker === 0xda) break; // SOS before SOF: malformed for our purposes
      off += 2 + len;
    }
    fail('malformed JPEG: no SOF segment', 'IMAGE_INVALID');
  }
  fail('unsupported image format; JPEG and PNG only', 'IMAGE_INVALID');
}
function enforceDimensionLimits({ width, height }, limits) {
  if (!width || !height) fail('image has zero dimension', 'IMAGE_INVALID');
  if (width > limits.maxWidth || height > limits.maxHeight)
    fail(`image dimensions ${width}x${height} exceed limit ${limits.maxWidth}x${limits.maxHeight}`, 'IMAGE_TOO_LARGE', 413);
  if (width * height > limits.maxPixels)
    fail(`image pixel count ${width * height} exceeds limit ${limits.maxPixels}`, 'IMAGE_TOO_LARGE', 413);
}

// --- Bounded worker decode pool ---
let activeDecodes = 0;
const decodeQueue = [];
function acquireSlot(limits) {
  if (activeDecodes < limits.decodeConcurrency) { activeDecodes++; return Promise.resolve(); }
  if (decodeQueue.length >= limits.decodeQueueMax)
    return Promise.reject(new TaskError('DECODE_BUSY', 'decoder capacity exhausted, retry later', 503));
  return new Promise((res) => decodeQueue.push(res));
}
function releaseSlot() {
  const next = decodeQueue.shift();
  if (next) next(); else activeDecodes--;
}
export async function decodeImage(buf, limits = EVIDENCE_LIMITS) {
  const format = sniffFormat(buf);
  if (!format) fail('unsupported image format; JPEG and PNG only', 'IMAGE_INVALID');
  if (buf.length > limits.maxFileBytes) fail('image file too large', 'IMAGE_TOO_LARGE', 413);
  const dims = headerDimensions(buf, format);
  enforceDimensionLimits(dims, limits); // before any full decode
  await acquireSlot(limits);
  try {
    return await new Promise((resolveP, rejectP) => {
      const worker = new Worker(new URL('./decode-worker.mjs', import.meta.url));
      const timer = setTimeout(() => {
        worker.terminate();
        rejectP(new TaskError('IMAGE_INVALID', 'image decode timed out, failing closed', 422));
      }, limits.decodeTimeoutMs);
      worker.once('message', (m) => {
        clearTimeout(timer); worker.terminate();
        if (!m.ok) return rejectP(new TaskError('IMAGE_INVALID', `image decode failed: ${m.error}`, 422));
        if (m.width !== dims.width || m.height !== dims.height)
          return rejectP(new TaskError('IMAGE_INVALID', 'decoded dimensions differ from header', 422));
        resolveP({ format, width: m.width, height: m.height });
      });
      worker.once('error', (e) => {
        clearTimeout(timer);
        rejectP(new TaskError('IMAGE_INVALID', `decoder failure: ${e.message}`, 422));
      });
      const copy = Buffer.from(buf);
      worker.postMessage({ format, buffer: copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) });
    });
  } finally { releaseSlot(); }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = (d) => d * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export class EvidenceStore {
  constructor(taskStore, { dir, limits = EVIDENCE_LIMITS } = {}) {
    if (!dir) fail('evidence dir required');
    this.store = taskStore; this.db = taskStore.db; this.limits = limits;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory())
      throw new TaskError('EVIDENCE_DIR_UNSAFE', 'evidence dir must be a real directory, not a symlink', 503);
    this.dir = realpathSync(dir);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS evidence_packages(
        package_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_hash TEXT NOT NULL,
        executor_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        version INTEGER NOT NULL, manifest_hash TEXT NOT NULL,
        manifest_json TEXT NOT NULL, result TEXT, reason_codes_json TEXT NOT NULL DEFAULT '[]',
        rule_version TEXT, submitted_at INTEGER NOT NULL, verified_at INTEGER,
        files_deleted_at INTEGER, UNIQUE(task_id, idempotency_key));
      CREATE TABLE IF NOT EXISTS evidence_photos(
        photo_id TEXT PRIMARY KEY, package_id TEXT NOT NULL, slot_id TEXT NOT NULL,
        sha256 TEXT NOT NULL, format TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL, storage_name TEXT NOT NULL,
        claimed_capture_at INTEGER NOT NULL, UNIQUE(package_id, slot_id));
      CREATE INDEX IF NOT EXISTS idx_evidence_photo_hash ON evidence_photos(sha256);
      CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence_packages(task_id);`);
  }

  #safePath(name) {
    if (basename(name) !== name || name.includes('..') || name.includes(sep))
      fail('unsafe storage name', 'EVIDENCE_PATH', 400);
    const p = resolve(this.dir, name);
    if (!p.startsWith(this.dir + sep)) fail('path escapes evidence dir', 'EVIDENCE_PATH', 400);
    return p;
  }
  // Temp file + fsync + atomic rename. Server-generated names only.
  #storeFile(buf, format, hash) {
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const name = `${hash}-${randomBytes(6).toString('hex')}.${ext}`;
    const tmp = this.#safePath(`.tmp-${randomBytes(8).toString('hex')}`);
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, buf); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.#safePath(name));
    return name;
  }
  #readFile(name) {
    const p = this.#safePath(name);
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) fail('evidence file unsafe', 'EVIDENCE_PATH', 503);
    if (realpathSync(p) !== p) fail('evidence file escapes dir', 'EVIDENCE_PATH', 503);
    return readFileSync(p);
  }

  async submitEvidence(principal, taskId, input, { now = Date.now() } = {}) {
    const { idempotencyKey, checklistAnswers, claimedLatitude, claimedLongitude,
      attestation, photos } = input ?? {};
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200)
      fail('idempotencyKey required, 8-200 chars');
    // Idempotent replay first: crash after commit before response returns
    // the original package, never a duplicate.
    const prior = this.db.prepare('SELECT * FROM evidence_packages WHERE task_id=? AND idempotency_key=?')
      .get(taskId, idempotencyKey);
    if (prior) {
      if (principal.role !== 'executor' || principal.principalId !== prior.executor_id)
        throw new TaskError('NOT_FOUND', 'task not found', 404);
      return { package: this.#packageView(prior), idempotentReplay: true };
    }
    const task = this.store.getTaskRow(taskId); // hash-verified, 404 if absent
    if (principal.role !== 'executor' || principal.principalId !== task.executorId)
      throw new TaskError('NOT_FOUND', 'task not found', 404); // uniform 404
    if (task.state !== 'IN_PROGRESS')
      throw new TaskError('INVALID_TRANSITION', `evidence requires IN_PROGRESS, task is ${task.state}`, 409);
    if (now > task.deadlineMs + ACCEPTED_GRACE_MS)
      throw new TaskError('EXPIRED', 'evidence submission window closed', 409);
    if (attestation !== true)
      fail('attestation required: public access only, exterior only, no people as subject, no trespassing');
    const m = task.material;
    if (typeof claimedLatitude !== 'number' || claimedLatitude < -90 || claimedLatitude > 90) fail('claimedLatitude out of range');
    if (typeof claimedLongitude !== 'number' || claimedLongitude < -180 || claimedLongitude > 180) fail('claimedLongitude out of range');
    // Checklist: exactly the required ids, typed answers.
    if (!Array.isArray(checklistAnswers)) fail('checklistAnswers must be an array');
    const answers = new Map();
    for (const a of checklistAnswers) {
      if (!a || typeof a.id !== 'string' || !('answer' in a)) fail('checklist answer malformed');
      if (answers.has(a.id)) fail('duplicate checklist answer');
      answers.set(a.id, a.answer);
    }
    for (const q of m.checklist) {
      if (!answers.has(q.id)) fail(`missing checklist answer ${q.id}`);
      const v = answers.get(q.id);
      if (q.answerType === 'boolean' && typeof v !== 'boolean') fail(`checklist ${q.id} must be boolean`);
      if (q.answerType !== 'boolean' && (typeof v !== 'string' || v.length > 2000)) fail(`checklist ${q.id} must be text`);
    }
    if (answers.size !== m.checklist.length) fail('unknown checklist answers present');
    // Photos: exactly the required slots, count and total limits.
    if (!Array.isArray(photos)) fail('photos must be an array');
    if (photos.length !== m.requiredPhotos.length)
      fail(`exactly ${m.requiredPhotos.length} photos required, got ${photos.length}`);
    const slots = new Set(m.requiredPhotos.map((p) => p.id));
    const seen = new Set(); let total = 0;
    for (const ph of photos) {
      if (!ph || !slots.has(ph.slotId) || seen.has(ph.slotId)) fail('photo slots must match required photos exactly');
      seen.add(ph.slotId);
      if (!Buffer.isBuffer(ph.buffer) || ph.buffer.length === 0) fail(`photo ${ph.slotId} empty`);
      if (ph.buffer.length > this.limits.maxFileBytes) fail(`photo ${ph.slotId} too large`, 'IMAGE_TOO_LARGE', 413);
      total += ph.buffer.length;
      if (total > this.limits.maxTotalBytes) fail('evidence package too large', 'IMAGE_TOO_LARGE', 413);
      if (!Number.isFinite(ph.claimedCaptureAt)) fail(`photo ${ph.slotId} claimedCaptureAt required`);
    }
    // Full decode validation in bounded workers, before storing anything.
    const decoded = [];
    for (const ph of photos) {
      const d = await decodeImage(ph.buffer, this.limits);
      decoded.push({ ...ph, ...d, hash: sha256(ph.buffer) });
    }
    const manifest = {
      version: 1, taskId, taskHash: task.taskHash, executorId: principal.principalId,
      claimedLatitude, claimedLongitude, attestation: true,
      checklistAnswers: m.checklist.map((q) => ({ id: q.id, answer: answers.get(q.id) })),
      photos: decoded.map((d) => ({ slotId: d.slotId, sha256: d.hash, format: d.format,
        width: d.width, height: d.height, sizeBytes: d.buffer.length, claimedCaptureAt: d.claimedCaptureAt }))
        .sort((a, b) => a.slotId.localeCompare(b.slotId)),
      submittedAt: now,
    };
    const manifestHash = createHash('sha256').update(canonicalize(manifest)).digest('hex');
    // Files first (durable), then one DB transaction: package + photos +
    // task transition + audit. Crash before commit leaves orphans only.
    const stored = decoded.map((d) => ({ ...d, storageName: this.#storeFile(d.buffer, d.format, d.hash) }));
    try {
      return this.store.transaction(() => {
        this.store.verifyAuditChain();
        const row = this.store.rawTaskRow(taskId);
        if (!row || row.state !== 'IN_PROGRESS' || row.executor_id !== principal.principalId)
          throw new TaskError('INVALID_TRANSITION', 'task state changed during submission', 409);
        if (computeTaskHash(JSON.parse(row.material_json)) !== row.task_hash)
          throw new TaskError('TASK_HASH_MISMATCH', 'stored task does not match its hash, failing closed', 503);
        const again = this.db.prepare('SELECT * FROM evidence_packages WHERE task_id=? AND idempotency_key=?')
          .get(taskId, idempotencyKey);
        if (again) return { package: this.#packageView(again), idempotentReplay: true };
        const version = (this.db.prepare('SELECT COALESCE(MAX(version),0)+1 AS v FROM evidence_packages WHERE task_id=?')
          .get(taskId).v);
        const packageId = randomUUID();
        this.db.prepare(`INSERT INTO evidence_packages(package_id,task_id,task_hash,executor_id,idempotency_key,
          version,manifest_hash,manifest_json,submitted_at) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(packageId, taskId, task.taskHash, principal.principalId, idempotencyKey,
            version, manifestHash, canonicalize(manifest), now);
        for (const d of stored)
          this.db.prepare(`INSERT INTO evidence_photos(photo_id,package_id,slot_id,sha256,format,width,height,
            size_bytes,storage_name,claimed_capture_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
            .run(randomUUID(), packageId, d.slotId, d.hash, d.format, d.width, d.height,
              d.buffer.length, d.storageName, d.claimedCaptureAt);
        this.store.internalTransition(taskId, 'EVIDENCE_SUBMITTED',
          { type: 'executor', id: principal.principalId },
          `evidence package v${version} submitted manifest ${manifestHash}`, now);
        const pkg = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
        return { package: this.#packageView(pkg), idempotentReplay: false };
      });
    } catch (e) {
      // Transaction failed: stored files are orphans, cleanup is
      // conservative and reference-aware, so leave them for cleanup.
      throw e;
    }
  }

  #packageView(row) {
    const photos = this.db.prepare('SELECT slot_id,sha256,format,width,height,size_bytes,claimed_capture_at FROM evidence_photos WHERE package_id=? ORDER BY slot_id')
      .all(row.package_id);
    return {
      packageId: row.package_id, taskId: row.task_id, taskHash: row.task_hash,
      executorId: row.executor_id, version: row.version, manifestHash: row.manifest_hash,
      manifest: JSON.parse(row.manifest_json), result: row.result,
      reasonCodes: JSON.parse(row.reason_codes_json), ruleVersion: row.rule_version,
      submittedAt: row.submitted_at, verifiedAt: row.verified_at,
      filesDeletedAt: row.files_deleted_at,
      photos: photos.map((p) => ({ slotId: p.slot_id, sha256: p.sha256, format: p.format,
        width: p.width, height: p.height, sizeBytes: p.size_bytes, claimedCaptureAt: p.claimed_capture_at })),
      semantics: 'Hashes prove file integrity. GPS/timestamps/checklist are metadata consistency signals only. Physical presence is not proven.',
    };
  }

  getPackage(principal, packageId) {
    const row = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
    if (!row) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    const task = this.store.getTaskRow(row.task_id);
    if (!isTaskParty(task, principal)) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    return this.#packageView(row);
  }
  listPackages(principal, taskId) {
    const task = this.store.getTaskRow(taskId);
    if (!isTaskParty(task, principal)) throw new TaskError('NOT_FOUND', 'task not found', 404);
    return this.db.prepare('SELECT * FROM evidence_packages WHERE task_id=? ORDER BY version').all(taskId)
      .map((r) => this.#packageView(r));
  }
  downloadPhoto(principal, packageId, slotId) {
    const row = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
    if (!row) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    const task = this.store.getTaskRow(row.task_id);
    if (!isTaskParty(task, principal)) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    if (row.files_deleted_at) throw new TaskError('NOT_FOUND', 'evidence files deleted under retention policy', 404);
    const photo = this.db.prepare('SELECT * FROM evidence_photos WHERE package_id=? AND slot_id=?').get(packageId, slotId);
    if (!photo) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    const buf = this.#readFile(photo.storage_name);
    if (sha256(buf) !== photo.sha256)
      throw new TaskError('EVIDENCE_HASH_MISMATCH', 'stored evidence file altered, failing closed', 503);
    return { buffer: buf, format: photo.format, sha256: photo.sha256 };
  }

  // Server-side verification authority. Executor cannot verify own
  // evidence; agent cannot alter results; no API route writes results.
  // Outcomes: CONSISTENT -> VERIFIED, INCONSISTENT -> back to
  // IN_PROGRESS with reason codes, NEEDS_REVIEW stays EVIDENCE_SUBMITTED
  // and can never silently become VERIFIED.
  verifyPackage(packageId, { now = Date.now(), actor = { type: 'system', id: 'verification' } } = {}) {
    const row = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
    if (!row) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
    if (row.result) return this.#packageView(row); // results written once
    const task = this.store.getTaskRow(row.task_id);
    if (task.state !== 'EVIDENCE_SUBMITTED')
      throw new TaskError('INVALID_TRANSITION', `verification requires EVIDENCE_SUBMITTED, task is ${task.state}`, 409);
    const manifest = JSON.parse(row.manifest_json);
    const reasons = []; let needsReview = false;
    if (createHash('sha256').update(canonicalize(manifest)).digest('hex') !== row.manifest_hash)
      reasons.push('MANIFEST_HASH_MISMATCH');
    if (manifest.taskHash !== task.taskHash || row.task_hash !== task.taskHash) reasons.push('TASK_BINDING_MISMATCH');
    const photos = this.db.prepare('SELECT * FROM evidence_photos WHERE package_id=?').all(packageId);
    for (const p of photos) {
      if (row.files_deleted_at) { reasons.push('FILES_DELETED'); continue; }
      let buf;
      try { buf = this.#readFile(p.storage_name); } catch { reasons.push('FILE_MISSING'); continue; }
      if (sha256(buf) !== p.sha256) reasons.push('HASH_MISMATCH');
      const dup = this.db.prepare('SELECT package_id FROM evidence_photos WHERE sha256=? AND package_id<>? LIMIT 1')
        .get(p.sha256, packageId);
      if (dup) reasons.push('DUPLICATE_PHOTO');
      if (p.claimed_capture_at > row.submitted_at + 5 * 60 * 1000) reasons.push('CAPTURE_AFTER_SUBMISSION');
      if (p.claimed_capture_at < task.createdAt) reasons.push('CAPTURE_BEFORE_TASK');
      if (p.claimed_capture_at > task.deadlineMs + ACCEPTED_GRACE_MS) reasons.push('CAPTURE_AFTER_DEADLINE');
    }
    const loc = task.material.location;
    const dist = haversineMeters(manifest.claimedLatitude, manifest.claimedLongitude, loc.latitude, loc.longitude);
    if (dist > loc.radiusMeters * 1.5) reasons.push('OUTSIDE_RADIUS');
    else if (dist > loc.radiusMeters) { needsReview = true; reasons.push('OUTSIDE_RADIUS_BORDERLINE'); }
    const unique = [...new Set(reasons)];
    const hard = unique.filter((r) => r !== 'OUTSIDE_RADIUS_BORDERLINE');
    const result = hard.length ? 'INCONSISTENT' : needsReview ? 'NEEDS_REVIEW' : 'CONSISTENT';
    return this.store.transaction(() => {
      this.store.verifyAuditChain();
      const cur = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
      if (cur.result) return this.#packageView(cur);
      this.db.prepare('UPDATE evidence_packages SET result=?, reason_codes_json=?, rule_version=?, verified_at=? WHERE package_id=?')
        .run(result, JSON.stringify(unique), 'gate3-rules-1', now, packageId);
      if (result === 'CONSISTENT')
        this.store.internalTransition(row.task_id, 'VERIFIED', actor,
          `evidence CONSISTENT (metadata consistency only, presence not proven) package ${packageId}`, now);
      else if (result === 'INCONSISTENT')
        this.store.internalTransition(row.task_id, 'IN_PROGRESS', actor,
          `evidence INCONSISTENT ${unique.join(',')} package ${packageId}`, now);
      else
        this.store.auditEntry(row.task_id, actor, 'EVIDENCE_SUBMITTED', 'EVIDENCE_SUBMITTED',
          `evidence NEEDS_REVIEW ${unique.join(',')} package ${packageId}`, now);
      return this.#packageView(this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId));
    });
  }

  // Operator-only review of NEEDS_REVIEW. Explicit, reasoned, audited.
  // Never exposed as an agent/executor API route in Gate 3.
  reviewPackage(operatorId, packageId, decision, reason, { now = Date.now() } = {}) {
    if (!['CONSISTENT', 'INCONSISTENT'].includes(decision)) fail('decision must be CONSISTENT or INCONSISTENT');
    if (typeof reason !== 'string' || !reason.trim()) fail('review reason required');
    return this.store.transaction(() => {
      this.store.verifyAuditChain();
      const row = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
      if (!row) throw new TaskError('NOT_FOUND', 'evidence not found', 404);
      if (row.result !== 'NEEDS_REVIEW')
        throw new TaskError('INVALID_TRANSITION', 'only NEEDS_REVIEW packages can be reviewed', 409);
      this.db.prepare('UPDATE evidence_packages SET result=?, verified_at=? WHERE package_id=?')
        .run(decision, now, packageId);
      const to = decision === 'CONSISTENT' ? 'VERIFIED' : 'IN_PROGRESS';
      this.store.internalTransition(row.task_id, to, { type: 'operator', id: String(operatorId) },
        `NEEDS_REVIEW resolved ${decision}: ${reason}`, now);
      return this.#packageView(this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId));
    });
  }

  // Conservative, reference-aware orphan cleanup: delete only files no
  // database row references and older than the safety window.
  cleanupOrphans({ now = Date.now(), minAgeMs = 3600_000 } = {}) {
    const referenced = new Set(this.db.prepare('SELECT storage_name FROM evidence_photos').all()
      .map((r) => r.storage_name));
    const deleted = [];
    for (const name of readdirSync(this.dir)) {
      if (referenced.has(name)) continue;
      const p = join(this.dir, name);
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs < minAgeMs) continue;
      rmSync(p); deleted.push(name);
    }
    return deleted;
  }

  // Retention: files deleted 90 days after terminal state or 30 days
  // after verification, whichever later; never while DISPUTED. Hashes,
  // manifest, checklist, audit metadata preserved. Deletion audited.
  runRetention({ now = Date.now(), authorizedBy = 'system-retention' } = {}) {
    const rows = this.db.prepare(
      'SELECT * FROM evidence_packages WHERE files_deleted_at IS NULL').all();
    const deleted = [];
    for (const row of rows) {
      const taskRow = this.store.rawTaskRow(row.task_id);
      if (!taskRow || taskRow.state === 'DISPUTED') continue;
      const clocks = [];
      if (TERMINAL.includes(taskRow.state)) clocks.push(taskRow.updated_at + RETENTION_TERMINAL_MS);
      if (row.result === 'CONSISTENT' && row.verified_at) clocks.push(row.verified_at + RETENTION_VERIFIED_MS);
      if (!clocks.length) continue;
      const due = now >= Math.max(...clocks); // whichever later
      if (!due) continue;
      const photos = this.db.prepare('SELECT * FROM evidence_photos WHERE package_id=?').all(row.package_id);
      this.store.transaction(() => {
        this.store.verifyAuditChain();
        this.db.prepare('UPDATE evidence_packages SET files_deleted_at=? WHERE package_id=?').run(now, row.package_id);
        this.store.auditEntry(row.task_id, { type: 'system', id: authorizedBy },
          taskRow.state, taskRow.state,
          `retention deletion package ${row.package_id} hashes retained ${photos.map((p) => p.sha256).join(',')}`, now);
      });
      for (const p of photos) {
        try { const fp = this.#safePath(p.storage_name); if (existsSync(fp)) rmSync(fp); } catch {}
      }
      deleted.push(row.package_id);
    }
    return deleted;
  }
}
