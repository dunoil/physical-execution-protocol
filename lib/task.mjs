// Gate 2 task authorization and lifecycle. Backend foundation only:
// no executor UI, no evidence pipeline, no Stellar transactions, and the
// Gate 1 payment module is neither imported nor invoked here. Payment
// terms are validated and bound into the task hash; funding, signing,
// settlement, and refunds remain outside this gate.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

export class TaskError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export const TASK_STATES = ['CREATED', 'AVAILABLE', 'ACCEPTED', 'IN_PROGRESS',
  'EVIDENCE_SUBMITTED', 'VERIFIED', 'SETTLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'DISPUTED'];
// States that may never be entered through the generic transition API.
// EVIDENCE_SUBMITTED and VERIFIED are entered only by the Gate 3 evidence
// system (lib/evidence.mjs) through internal transitions. SETTLED remains
// unreachable in Gate 3: no route, no transition row, no payment execution.
export const GATE3_STATES = ['EVIDENCE_SUBMITTED', 'VERIFIED', 'SETTLED'];
export const ACCEPTED_GRACE_MS = 15 * 60 * 1000; // accepted/in-progress timeout grace past deadline
export const CATEGORY = 'public-location-verification';
export const DEFAULT_CURRENCIES = ['CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA']; // testnet USDC SAC
export const DEFAULT_MAX_CAP_UNITS = 1000000000n; // 100 USDC at 7 decimals

// Allowed Gate 2 transitions and who may perform them.
// actor: 'owner' (creating agent), 'executor' (any authenticated executor,
// for accept), 'assigned' (the accepted executor), 'party' (owner or
// assigned executor), 'system' (internal expiry only, never via API).
const TRANSITIONS = {
  CREATED: { AVAILABLE: 'owner', CANCELLED: 'owner', EXPIRED: 'system' },
  AVAILABLE: { ACCEPTED: 'executor', CANCELLED: 'owner', EXPIRED: 'system' },
  ACCEPTED: { IN_PROGRESS: 'assigned', REJECTED: 'assigned', DISPUTED: 'party' },
  IN_PROGRESS: { DISPUTED: 'party' },
  EVIDENCE_SUBMITTED: { DISPUTED: 'party' }, VERIFIED: { DISPUTED: 'party' }, SETTLED: {},
  REJECTED: {}, CANCELLED: {}, EXPIRED: {}, DISPUTED: {},
};

// Deterministic canonical serialization: object keys sorted recursively,
// arrays keep order, -0 normalized, undefined rejected by validation.
export function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TaskError('VALIDATION', 'non-finite number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  throw new TaskError('VALIDATION', `unsupported type ${typeof value}`);
}

// Task hash covers every material field: agent identity, category,
// location, description, required photos, checklist, deadline, payment
// terms, and safety restrictions.
export function computeTaskHash(material) {
  return createHash('sha256').update(canonicalize(material)).digest('hex');
}

function fail(msg) { throw new TaskError('VALIDATION', msg, 422); }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function strictKeys(obj, allowed, where) {
  if (!isObj(obj)) fail(`${where} must be an object`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) fail(`unknown field ${where}.${k}`);
  for (const k of allowed) if (!(k in obj)) fail(`missing field ${where}.${k}`);
}
function str(v, where, min, max) {
  if (typeof v !== 'string' || v.length < min || v.length > max) fail(`${where} must be a string ${min}-${max} chars`);
  return v;
}
function units(v, where) {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]*)$/.test(v)) fail(`${where} must be a non-negative integer string`);
  return BigInt(v);
}

// Validate a task creation payload and return the material object that is
// hashed and stored. Throws TaskError VALIDATION on any problem.
export function validateTaskPayload(payload, { now = Date.now(), maxCapUnits = DEFAULT_MAX_CAP_UNITS,
  currencies = DEFAULT_CURRENCIES, allowPastDeadline = false } = {}) {
  strictKeys(payload, ['category', 'description', 'location', 'requiredPhotos', 'checklist',
    'deadline', 'paymentTerms', 'safetyRestrictions'], 'task');
  if (payload.category !== CATEGORY) fail(`category must be ${CATEGORY}`);
  str(payload.description, 'task.description', 10, 2000);

  strictKeys(payload.location, ['latitude', 'longitude', 'radiusMeters', 'label'], 'task.location');
  const { latitude, longitude, radiusMeters } = payload.location;
  if (typeof latitude !== 'number' || latitude < -90 || latitude > 90) fail('latitude out of range');
  if (typeof longitude !== 'number' || longitude < -180 || longitude > 180) fail('longitude out of range');
  if (!Number.isInteger(radiusMeters) || radiusMeters < 10 || radiusMeters > 5000) fail('radiusMeters 10-5000');
  str(payload.location.label, 'task.location.label', 1, 200);

  if (!Array.isArray(payload.requiredPhotos) || payload.requiredPhotos.length < 1 || payload.requiredPhotos.length > 10)
    fail('requiredPhotos must have 1-10 entries');
  const photoIds = new Set();
  for (const p of payload.requiredPhotos) {
    strictKeys(p, ['id', 'instruction'], 'requiredPhotos[]');
    str(p.id, 'photo.id', 1, 64); str(p.instruction, 'photo.instruction', 3, 500);
    if (photoIds.has(p.id)) fail('duplicate photo id'); photoIds.add(p.id);
  }
  if (!Array.isArray(payload.checklist) || payload.checklist.length < 1 || payload.checklist.length > 20)
    fail('checklist must have 1-20 entries');
  const checkIds = new Set();
  for (const c of payload.checklist) {
    strictKeys(c, ['id', 'question', 'answerType'], 'checklist[]');
    str(c.id, 'checklist.id', 1, 64); str(c.question, 'checklist.question', 3, 500);
    if (!['boolean', 'text', 'choice'].includes(c.answerType)) fail('checklist.answerType invalid');
    if (checkIds.has(c.id)) fail('duplicate checklist id'); checkIds.add(c.id);
  }

  if (typeof payload.deadline !== 'string') fail('deadline must be an ISO string');
  const deadlineMs = Date.parse(payload.deadline);
  if (!Number.isFinite(deadlineMs)) fail('deadline is not a valid date');
  if (!allowPastDeadline && deadlineMs <= now) fail('deadline must be in the future');
  if (deadlineMs > now + 30 * 24 * 3600 * 1000) fail('deadline at most 30 days out');

  strictKeys(payload.paymentTerms, ['baseUnits', 'allowanceSubcapUnits', 'capUnits', 'currency', 'recipient'],
    'task.paymentTerms');
  const base = units(payload.paymentTerms.baseUnits, 'baseUnits');
  const sub = units(payload.paymentTerms.allowanceSubcapUnits, 'allowanceSubcapUnits');
  const cap = units(payload.paymentTerms.capUnits, 'capUnits');
  if (base <= 0n) fail('baseUnits must be positive');
  if (cap <= 0n || cap > maxCapUnits) fail('capUnits exceeds maximum budget');
  if (base + sub > cap) fail('base plus allowance sub-cap exceeds cap');
  if (!currencies.includes(payload.paymentTerms.currency)) fail('currency not allowed');
  const recipient = payload.paymentTerms.recipient;
  if (recipient !== null && (typeof recipient !== 'string' || !/^G[A-Z2-7]{55}$/.test(recipient)))
    fail('recipient must be null or a Stellar account address');

  strictKeys(payload.safetyRestrictions, ['publicAccessOnly', 'exteriorOnly', 'notes'], 'task.safetyRestrictions');
  if (payload.safetyRestrictions.publicAccessOnly !== true) fail('publicAccessOnly must be true');
  if (payload.safetyRestrictions.exteriorOnly !== true) fail('exteriorOnly must be true');
  str(payload.safetyRestrictions.notes, 'safetyRestrictions.notes', 0, 1000);

  return { deadlineMs };
}

function hashApiKey(apiKey, salt) {
  return scryptSync(apiKey, salt, 32).toString('hex');
}

export class TaskStore {
  constructor(dbPath, { maxCapUnits = DEFAULT_MAX_CAP_UNITS, currencies = DEFAULT_CURRENCIES } = {}) {
    this.maxCapUnits = maxCapUnits; this.currencies = currencies;
    try {
      this.db = new DatabaseSync(dbPath);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS principals(
          principal_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('agent','executor')),
          key_salt TEXT NOT NULL, key_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks(
          task_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, executor_id TEXT,
          idempotency_key TEXT NOT NULL, task_hash TEXT NOT NULL,
          material_json TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
          deadline_ms INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE(agent_id, idempotency_key));
        CREATE TABLE IF NOT EXISTS audit_log(
          seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
          actor_type TEXT NOT NULL, actor_id TEXT NOT NULL,
          from_state TEXT, to_state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
          prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, created_at INTEGER NOT NULL);`);
    } catch (e) {
      throw new TaskError('DB_UNAVAILABLE', `task store unavailable, failing closed: ${e.message}`, 503);
    }
  }

  close() { try { this.db.close(); } catch {} }

  #tx(fn) {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      if (e instanceof TaskError) throw e;
      throw new TaskError('DB_UNAVAILABLE', `task state cannot be established, failing closed: ${e.message}`, 503);
    }
  }

  // Register a principal. The API key is stored only as a salted scrypt
  // hash; plaintext is returned once if generated, never persisted.
  registerPrincipal(principalId, role, apiKey) {
    if (!['agent', 'executor'].includes(role)) fail('role must be agent or executor');
    str(principalId, 'principalId', 1, 128);
    const key = apiKey ?? randomBytes(32).toString('base64url');
    if (typeof key !== 'string' || key.length < 16) fail('apiKey too short');
    const salt = randomBytes(16).toString('hex');
    this.#tx(() => {
      const row = this.db.prepare('SELECT principal_id FROM principals WHERE principal_id=?').get(principalId);
      if (row) throw new TaskError('CONFLICT', 'principal already registered', 409);
      this.db.prepare('INSERT INTO principals(principal_id,role,key_salt,key_hash,created_at) VALUES(?,?,?,?,?)')
        .run(principalId, role, salt, hashApiKey(key, salt), Date.now());
    });
    return { principalId, role, apiKey: apiKey ? undefined : key };
  }

  authenticate(principalId, apiKey) {
    if (typeof principalId !== 'string' || typeof apiKey !== 'string' || !principalId || !apiKey)
      throw new TaskError('UNAUTHORIZED', 'missing credentials', 401);
    let row;
    try { row = this.db.prepare('SELECT * FROM principals WHERE principal_id=?').get(principalId); }
    catch (e) { throw new TaskError('DB_UNAVAILABLE', 'authorization cannot be established, failing closed', 503); }
    // Timing equalization: unknown principals run the same scrypt and
    // constant-time compare against a dummy record, and every failure
    // returns the identical error, so neither timing nor message reveals
    // whether a principal ID exists.
    const salt = row ? row.key_salt : '00000000000000000000000000000000';
    const candidate = Buffer.from(hashApiKey(apiKey, salt), 'hex');
    const stored = Buffer.from(row ? row.key_hash : '00'.repeat(32), 'hex');
    const match = candidate.length === stored.length && timingSafeEqual(candidate, stored);
    if (!row || !match) throw new TaskError('UNAUTHORIZED', 'invalid credentials', 401);
    return { principalId: row.principal_id, role: row.role };
  }

  // Verify the global audit hash chain. Any uncertainty fails closed.
  verifyAuditChain() {
    let rows;
    try { rows = this.db.prepare('SELECT * FROM audit_log ORDER BY seq').all(); }
    catch (e) { throw new TaskError('DB_UNAVAILABLE', 'audit chain cannot be read, failing closed', 503); }
    let prev = 'GENESIS';
    for (const r of rows) {
      if (r.prev_hash !== prev)
        throw new TaskError('AUDIT_CHAIN_BROKEN', `audit chain broken at seq ${r.seq}`, 503);
      const expect = createHash('sha256').update(canonicalize({
        seq: r.seq, taskId: r.task_id, actorType: r.actor_type, actorId: r.actor_id,
        fromState: r.from_state, toState: r.to_state, reason: r.reason,
        prevHash: r.prev_hash, createdAt: r.created_at,
      })).digest('hex');
      if (expect !== r.entry_hash)
        throw new TaskError('AUDIT_CHAIN_BROKEN', `audit entry tampered at seq ${r.seq}`, 503);
      prev = r.entry_hash;
    }
    return { entries: rows.length, head: prev };
  }

  // Insert an audit entry. Must be called inside #tx so the hash-chain
  // update is atomic with the state transition it records.
  #audit(taskId, actor, fromState, toState, reason, now) {
    const last = this.db.prepare('SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1').get();
    const prevHash = last ? last.entry_hash : 'GENESIS';
    // seq is assigned by AUTOINCREMENT; predict it inside the transaction
    // (BEGIN IMMEDIATE excludes other writers) so it can be hashed.
    const next = this.db.prepare("SELECT COALESCE(MAX(seq),0)+1 AS n FROM audit_log").get().n;
    const entryHash = createHash('sha256').update(canonicalize({
      seq: next, taskId, actorType: actor.type, actorId: actor.id,
      fromState, toState, reason: reason ?? '', prevHash, createdAt: now,
    })).digest('hex');
    this.db.prepare(`INSERT INTO audit_log(seq,task_id,actor_type,actor_id,from_state,to_state,reason,prev_hash,entry_hash,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(next, taskId, actor.type, actor.id, fromState, toState, reason ?? '', prevHash, entryHash, now);
    return entryHash;
  }

  createTask(agent, payload, idempotencyKey, { now = Date.now() } = {}) {
    if (agent.role !== 'agent') throw new TaskError('FORBIDDEN', 'only agents create tasks', 403);
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200)
      fail('Idempotency-Key header required, 8-200 chars');
    // Structural validation first with past deadlines tolerated, so an
    // idempotent replay after the deadline can return the original task.
    // The future-deadline rule is enforced below only for new tasks.
    const { deadlineMs } = validateTaskPayload(payload,
      { now, maxCapUnits: this.maxCapUnits, currencies: this.currencies, allowPastDeadline: true });
    const material = { version: 1, agentId: agent.principalId, ...payload };
    const taskHash = computeTaskHash(material);
    const materialJson = canonicalize(material);
    return this.#tx(() => {
      this.verifyAuditChain();
      const prior = this.db.prepare('SELECT * FROM tasks WHERE agent_id=? AND idempotency_key=?')
        .get(agent.principalId, idempotencyKey);
      if (prior) {
        const verified = this.#verifiedRow(prior);
        if (prior.task_hash !== taskHash)
          throw new TaskError('CONFLICT', 'idempotency key reused with different task', 409);
        return { task: verified, idempotentReplay: true };
      }
      if (deadlineMs <= now) fail('deadline must be in the future');
      const taskId = randomUUID();
      this.db.prepare(`INSERT INTO tasks(task_id,agent_id,idempotency_key,task_hash,material_json,state,version,deadline_ms,created_at,updated_at)
        VALUES(?,?,?,?,?,'CREATED',1,?,?,?)`)
        .run(taskId, agent.principalId, idempotencyKey, taskHash, materialJson, deadlineMs, now, now);
      this.#audit(taskId, { type: 'agent', id: agent.principalId }, null, 'CREATED', 'task created', now);
      const row = this.db.prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId);
      return { task: this.#row(row), idempotentReplay: false };
    });
  }

  // Recompute canonical hash from stored material before any return path.
  // Tampered storage fails closed, never served.
  #verifiedRow(row) {
    let material;
    try { material = JSON.parse(row.material_json); }
    catch { throw new TaskError('TASK_HASH_MISMATCH', 'stored task material unreadable, failing closed', 503); }
    if (computeTaskHash(material) !== row.task_hash)
      throw new TaskError('TASK_HASH_MISMATCH', 'stored task does not match its hash, failing closed', 503);
    return this.#row(row);
  }

  #row(row) {
    return {
      taskId: row.task_id, agentId: row.agent_id, executorId: row.executor_id,
      taskHash: row.task_hash, state: row.state, version: row.version,
      deadlineMs: row.deadline_ms, createdAt: row.created_at, updatedAt: row.updated_at,
      material: JSON.parse(row.material_json),
    };
  }

  getTaskRow(taskId) {
    let row;
    try { row = this.db.prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId); }
    catch (e) { throw new TaskError('DB_UNAVAILABLE', 'task cannot be read, failing closed', 503); }
    if (!row) throw new TaskError('NOT_FOUND', 'task not found', 404);
    return this.#verifiedRow(row);
  }

  listTasks(principal, { state } = {}) {
    if (state !== undefined && !TASK_STATES.includes(state)) fail('unknown state filter');
    let rows;
    try {
      rows = principal.role === 'agent'
        ? this.db.prepare('SELECT * FROM tasks WHERE agent_id=?' + (state ? ' AND state=?' : '') + ' ORDER BY created_at')
            .all(...(state ? [principal.principalId, state] : [principal.principalId]))
        : this.db.prepare("SELECT * FROM tasks WHERE (state='AVAILABLE' OR executor_id=?)" + (state ? ' AND state=?' : '') + ' ORDER BY created_at')
            .all(...(state ? [principal.principalId, state] : [principal.principalId]));
    } catch (e) {
      if (e instanceof TaskError) throw e;
      throw new TaskError('DB_UNAVAILABLE', 'tasks cannot be read, failing closed', 503);
    }
    return rows.map((r) => this.#verifiedRow(r));
  }

  // Payment terms are immutable after creation. There is deliberately no
  // update path: a materially different task must be created instead.
  modifyPaymentTerms(agent, taskId, _terms) {
    const task = this.getTaskRow(taskId);
    if (task.agentId !== agent.principalId) throw new TaskError('FORBIDDEN', 'not the task owner', 403);
    throw new TaskError('TERMS_IMMUTABLE',
      'payment terms are immutable after task creation; create a new task instead', 409);
  }

  transition(principal, taskId, to, { expectedVersion, reason = '', now = Date.now() } = {}) {
    if (!TASK_STATES.includes(to)) fail('unknown target state');
    if (GATE3_STATES.includes(to))
      throw new TaskError('GATE3_UNAVAILABLE', `${to} requires Gate 3 and is unavailable`, 409);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) fail('expectedVersion required');
    if (typeof reason !== 'string' || reason.length > 500) fail('reason too long');
    const outcome = this.#tx(() => {
      this.verifyAuditChain();
      const row = this.db.prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId);
      if (!row) throw new TaskError('NOT_FOUND', 'task not found', 404);
      if (computeTaskHash(JSON.parse(row.material_json)) !== row.task_hash)
        throw new TaskError('TASK_HASH_MISMATCH', 'stored task does not match its hash, failing closed', 503);
      // Authorize BEFORE any lazy expiration mutation: an unauthorized or
      // invalid request must not expire the task or create audit entries.
      const rule = TRANSITIONS[row.state]?.[to];
      if (!rule) throw new TaskError('INVALID_TRANSITION', `${row.state} -> ${to} is not allowed`, 409);
      if (rule === 'system') throw new TaskError('FORBIDDEN', 'expiry is system-only', 403);
      const isOwner = principal.role === 'agent' && principal.principalId === row.agent_id;
      const isAssigned = principal.role === 'executor' && principal.principalId === row.executor_id;
      const allowed = rule === 'owner' ? isOwner
        : rule === 'executor' ? principal.role === 'executor'
        : rule === 'assigned' ? isAssigned
        : rule === 'party' ? (isOwner || isAssigned) : false;
      if (!allowed) throw new TaskError('FORBIDDEN', `actor may not perform ${row.state} -> ${to}`, 403);
      if (to === 'DISPUTED' && !reason.trim()) fail('DISPUTED requires a reason');
      if (row.version !== expectedVersion)
        throw new TaskError('VERSION_CONFLICT', 'task version changed, retry with fresh state', 409);
      // Deterministic expiration, only after authorization and version
      // checks pass: expired CREATED/AVAILABLE moves to EXPIRED and can
      // never be published or accepted afterwards.
      const expiryAt = (row.state === 'CREATED' || row.state === 'AVAILABLE') ? row.deadline_ms
        : (row.state === 'ACCEPTED' || row.state === 'IN_PROGRESS') ? row.deadline_ms + ACCEPTED_GRACE_MS
        : null;
      if (expiryAt !== null && now >= expiryAt) {
        const upd = this.db.prepare("UPDATE tasks SET state='EXPIRED', version=version+1, updated_at=? WHERE task_id=? AND version=?")
          .run(now, taskId, row.version);
        if (upd.changes !== 1) throw new TaskError('VERSION_CONFLICT', 'concurrent transition', 409);
        this.#audit(taskId, { type: 'system', id: 'expiry' }, row.state, 'EXPIRED', 'deadline reached', now);
        return { expired: true };
      }
      const executorId = to === 'ACCEPTED' ? principal.principalId : row.executor_id;
      const upd = this.db.prepare('UPDATE tasks SET state=?, executor_id=?, version=version+1, updated_at=? WHERE task_id=? AND version=?')
        .run(to, executorId, now, taskId, expectedVersion);
      if (upd.changes !== 1) throw new TaskError('VERSION_CONFLICT', 'concurrent transition', 409);
      this.#audit(taskId, { type: principal.role, id: principal.principalId }, row.state, to, reason, now);
      return { task: this.#row(this.db.prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId)) };
    });
    if (outcome.expired) throw new TaskError('EXPIRED', 'task deadline reached; task is EXPIRED', 409);
    return outcome.task;
  }

  // System expiry sweep. Deterministic: CREATED/AVAILABLE expire at the
  // deadline; ACCEPTED/IN_PROGRESS expire at deadline + ACCEPTED_GRACE_MS
  // (accepted-task timeout). PREREQUISITE (Gate 3): every candidate row's
  // canonical task hash is verified BEFORE any state mutation or audit
  // entry. A tampered row fails closed: it is skipped, not expired, no
  // audit entry is written for it, and the integrity error is surfaced on
  // this.lastExpiryIntegrityErrors. Clean due tasks in the same sweep
  // still expire deterministically.
  expireDue({ now = Date.now() } = {}) {
    const integrityErrors = [];
    const expired = this.#tx(() => {
      this.verifyAuditChain();
      const rows = this.db.prepare(
        `SELECT * FROM tasks WHERE
           (state IN ('CREATED','AVAILABLE') AND deadline_ms<=?)
           OR (state IN ('ACCEPTED','IN_PROGRESS') AND deadline_ms+?<=?)
         ORDER BY deadline_ms`).all(now, ACCEPTED_GRACE_MS, now);
      const done = [];
      for (const row of rows) {
        let material;
        try { material = JSON.parse(row.material_json); } catch { material = null; }
        if (!material || computeTaskHash(material) !== row.task_hash) {
          integrityErrors.push({ taskId: row.task_id, code: 'TASK_HASH_MISMATCH' });
          continue;
        }
        const upd = this.db.prepare("UPDATE tasks SET state='EXPIRED', version=version+1, updated_at=? WHERE task_id=? AND version=?")
          .run(now, row.task_id, row.version);
        if (upd.changes !== 1) continue;
        this.#audit(row.task_id, { type: 'system', id: 'expiry' }, row.state, 'EXPIRED', 'deadline reached', now);
        done.push(row.task_id);
      }
      return done;
    });
    this.lastExpiryIntegrityErrors = integrityErrors;
    return expired;
  }

  // Internal helpers for the Gate 3 evidence system. These are not API
  // routes: evidence code runs in-process as a trusted component, while
  // every external actor still goes through authorized transitions.
  transaction(fn) { return this.#tx(fn); }
  auditEntry(taskId, actor, fromState, toState, reason, now) {
    return this.#audit(taskId, actor, fromState, toState, reason, now);
  }
  rawTaskRow(taskId) {
    return this.db.prepare('SELECT * FROM tasks WHERE task_id=?').get(taskId) ?? null;
  }
  // State change driven by the evidence system inside an existing
  // transaction. Caller must have authorized the actor and verified the
  // task hash. SETTLED is refused unconditionally.
  internalTransition(taskId, to, actor, reason, now) {
    if (to === 'SETTLED') throw new TaskError('SETTLED_UNREACHABLE', 'SETTLED is unreachable in Gate 3', 409);
    const row = this.rawTaskRow(taskId);
    if (!row) throw new TaskError('NOT_FOUND', 'task not found', 404);
    const upd = this.db.prepare('UPDATE tasks SET state=?, version=version+1, updated_at=? WHERE task_id=? AND version=?')
      .run(to, now, taskId, row.version);
    if (upd.changes !== 1) throw new TaskError('VERSION_CONFLICT', 'concurrent transition', 409);
    this.#audit(taskId, actor, row.state, to, reason, now);
    return this.#row(this.rawTaskRow(taskId));
  }

  auditFor(taskId) {
    try { return this.db.prepare('SELECT seq,actor_type,actor_id,from_state,to_state,reason,entry_hash,created_at FROM audit_log WHERE task_id=? ORDER BY seq').all(taskId); }
    catch (e) { throw new TaskError('DB_UNAVAILABLE', 'audit log cannot be read, failing closed', 503); }
  }
}

// Read authorization (Gate 2.1 P1): full task only for owner agent or
// assigned executor. An unassigned executor may see a limited discovery
// view of an AVAILABLE task only: no description, label, checklist,
// required photos, safety notes, payment terms, or exact coordinates.
// Every other principal is forbidden.
export function isTaskParty(task, principal) {
  return (principal.role === 'agent' && principal.principalId === task.agentId)
    || (principal.role === 'executor' && principal.principalId === task.executorId);
}

export function taskView(task, principal) {
  if (isTaskParty(task, principal)) {
    return {
      taskId: task.taskId, agentId: task.agentId, executorId: task.executorId,
      taskHash: task.taskHash, state: task.state, version: task.version,
      createdAt: task.createdAt, updatedAt: task.updatedAt,
      material: JSON.parse(JSON.stringify(task.material)),
    };
  }
  if (principal.role === 'executor' && task.state === 'AVAILABLE' && !task.executorId) {
    const m = task.material;
    return {
      taskId: task.taskId, state: task.state, version: task.version,
      createdAt: task.createdAt, updatedAt: task.updatedAt, discovery: true,
      material: {
        category: m.category, deadline: m.deadline,
        location: {
          latitude: Math.round(m.location.latitude * 100) / 100,
          longitude: Math.round(m.location.longitude * 100) / 100,
          radiusMeters: m.location.radiusMeters,
          exactCoordinatesWithheld: true,
        },
        requiredPhotoCount: m.requiredPhotos.length,
        checklistCount: m.checklist.length,
      },
    };
  }
  // Uniform 404: forbidden and nonexistent tasks are indistinguishable.
  throw new TaskError('NOT_FOUND', 'task not found', 404);
}
