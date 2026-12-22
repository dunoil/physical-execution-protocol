// Gate 4 payment integration. Stellar and SQLite are separate systems
// with NO cross-system atomicity: every external operation persists
// intent first (INTENDED), records the exact transaction hash when
// known (SUBMITTED), and reaches CONFIRMED only after independent
// reconciliation. Uncertain outcomes become UNKNOWN and are never
// blind-resubmitted. Payment requires VERIFIED + CONSISTENT metadata
// verification; physical-presence claims play no role in eligibility.
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { TaskError, canonicalize } from './task.mjs';
import { buildReceipt, verifyReceipt, createReceiptIssuer } from './receipt.mjs';

export const ACCEPTED_RULE_VERSIONS = ['gate3-rules-1'];
function fail(code, msg, status = 409) { throw new TaskError(code, msg, status); }
export function termsHash(terms) {
  return createHash('sha256').update(canonicalize(terms)).digest('hex');
}

export class SettlementStore {
  constructor(taskStore, evidenceStore, adapter, { hooks = {}, issuer } = {}) {
    // Receipt issuer (P1-B). Operator-configured key via opts.issuer
    // {issuerId,keyId,privateKey}; otherwise an ephemeral demo issuer
    // whose public key must be pinned via trustedIssuers() to trust.
    this.issuer = issuer?.sign ? issuer : createReceiptIssuer(issuer ?? {});
    this.store = taskStore; this.evidence = evidenceStore; this.db = taskStore.db;
    this.adapter = adapter; this.hooks = hooks;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS operators(
        operator_id TEXT PRIMARY KEY, key_salt TEXT NOT NULL, key_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS payment_ops(
        op_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
        channel_id TEXT, tx_hash TEXT, amount_units TEXT, refund_units TEXT,
        authorization_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(task_id, kind));
      CREATE TABLE IF NOT EXISTS receipts(
        task_id TEXT PRIMARY KEY, receipt_json TEXT NOT NULL, receipt_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL);`);
    // Gate 4.1 additive migration: deterministic deployment identity
    // persisted with the funding intent before external submission.
    const cols = this.db.prepare('PRAGMA table_info(payment_ops)').all().map((c) => c.name);
    if (!cols.includes('deployment_salt'))
      this.db.exec('ALTER TABLE payment_ops ADD COLUMN deployment_salt TEXT');
    if (!cols.includes('expected_channel_id'))
      this.db.exec('ALTER TABLE payment_ops ADD COLUMN expected_channel_id TEXT');
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS payment_ops_fund_channel
      ON payment_ops(expected_channel_id) WHERE kind='FUND' AND expected_channel_id IS NOT NULL`);
  }

  // --- Authenticated operator principal (never a bare ID string) ---
  registerOperator(operatorId, apiKey) {
    if (typeof operatorId !== 'string' || operatorId.length < 1 || operatorId.length > 128)
      fail('VALIDATION', 'operatorId invalid', 422);
    const key = apiKey ?? randomBytes(32).toString('base64url');
    if (typeof key !== 'string' || key.length < 16) fail('VALIDATION', 'apiKey too short', 422);
    const salt = randomBytes(16).toString('hex');
    this.store.transaction(() => {
      if (this.db.prepare('SELECT operator_id FROM operators WHERE operator_id=?').get(operatorId))
        fail('CONFLICT', 'operator already registered');
      this.db.prepare('INSERT INTO operators VALUES(?,?,?,?)')
        .run(operatorId, salt, scryptSync(key, salt, 32).toString('hex'), Date.now());
    });
    return { operatorId, role: 'operator', apiKey: apiKey ? undefined : key };
  }
  authenticateOperator(operatorId, apiKey) {
    if (typeof operatorId !== 'string' || typeof apiKey !== 'string' || !operatorId || !apiKey)
      fail('UNAUTHORIZED', 'missing operator credentials', 401);
    const row = this.db.prepare('SELECT * FROM operators WHERE operator_id=?').get(operatorId);
    const salt = row ? row.key_salt : '00000000000000000000000000000000';
    const cand = Buffer.from(scryptSync(apiKey, salt, 32).toString('hex'), 'hex');
    const stored = Buffer.from(row ? row.key_hash : '00'.repeat(32), 'hex');
    if (!row || cand.length !== stored.length || !timingSafeEqual(cand, stored))
      fail('UNAUTHORIZED', 'invalid operator credentials', 401);
    return { principalId: row.operator_id, role: 'operator' };
  }
  reviewNeedsReview(operatorCreds, packageId, decision, reason, opts = {}) {
    const operator = this.authenticateOperator(operatorCreds?.operatorId, operatorCreds?.apiKey);
    return this.evidence.reviewPackage(operator.principalId, packageId, decision, reason, opts);
  }

  #op(taskId, kind) {
    return this.db.prepare('SELECT * FROM payment_ops WHERE task_id=? AND kind=?').get(taskId, kind) ?? null;
  }
  #persistIntent(taskId, kind, idempotencyKey, amountUnits, authorization, now, identity = {}) {
    return this.store.transaction(() => {
      this.store.verifyAuditChain();
      const byKey = this.db.prepare('SELECT * FROM payment_ops WHERE idempotency_key=?').get(idempotencyKey);
      if (byKey) {
        if (byKey.task_id !== taskId || byKey.kind !== kind)
          fail('CONFLICT', 'idempotency key reused for different operation');
        return byKey;
      }
      const existing = this.#op(taskId, kind);
      if (existing) return existing; // duplicate request: original operation
      const opId = randomUUID();
      this.db.prepare(`INSERT INTO payment_ops(op_id,task_id,kind,idempotency_key,state,amount_units,
        authorization_json,deployment_salt,expected_channel_id,channel_id,created_at,updated_at)
        VALUES(?,?,?,?,'INTENDED',?,?,?,?,?,?,?)`)
        .run(opId, taskId, kind, idempotencyKey, amountUnits ?? null,
          authorization ? canonicalize(authorization) : null,
          identity.saltHex ?? null, identity.channelId ?? null, identity.channelId ?? null, now, now);
      const task = this.store.rawTaskRow(taskId);
      this.store.auditEntry(taskId, { type: 'system', id: 'settlement' }, task.state, task.state,
        `payment ${kind} INTENDED op ${opId}`, now);
      return this.#op(taskId, kind);
    });
  }
  #updateOp(opId, fields, now) {
    const sets = Object.keys(fields).map((k) => `${k}=?`).join(',');
    this.db.prepare(`UPDATE payment_ops SET ${sets}, updated_at=? WHERE op_id=?`)
      .run(...Object.values(fields), now, opId);
    return this.db.prepare('SELECT * FROM payment_ops WHERE op_id=?').get(opId);
  }
  async #reconcileOp(op, now) {
    if (!op.tx_hash) return op;
    let r;
    try { r = await this.adapter.reconcile(op.tx_hash, op.kind); }
    catch { r = { status: 'pending' }; }
    const state = r.status === 'confirmed' ? 'CONFIRMED'
      : r.status === 'failed' ? 'FAILED' : 'UNKNOWN';
    return this.#updateOp(op.op_id, { state }, now);
  }

  // Fund only after executor acceptance, before IN_PROGRESS.
  // Gate 4.1 P1-A: deterministic task-bound deployment identity is
  // planned and persisted with the intent BEFORE submission. Recovery
  // probes chain state for the expected channel and reconciles before
  // any retry; UNKNOWN fails closed and a second channel is never
  // blindly deployed. Same-salt redeploy after proven absence cannot
  // duplicate the channel (create collides on chain if the first
  // deploy landed in the meantime, transferring nothing).
  async fundTask(agent, taskId, { idempotencyKey, now = Date.now() } = {}) {
    const task = this.store.getTaskRow(taskId);
    if (agent.role !== 'agent' || agent.principalId !== task.agentId)
      fail('NOT_FOUND', 'task not found', 404);
    const existing = this.#op(taskId, 'FUND');
    if (existing && existing.state === 'CONFIRMED') return this.#opView(existing, true);
    if (task.state !== 'ACCEPTED')
      fail('INVALID_TRANSITION', `funding requires ACCEPTED, task is ${task.state}`);
    const terms = task.material.paymentTerms;
    if (!terms.recipient) fail('RECIPIENT_MISSING', 'immutable terms have no recipient', 422);
    const plan = this.adapter.planFunding?.({ taskId, taskHash: task.taskHash, terms }) ?? {};
    // Channel identity cannot be reused across tasks or altered terms:
    // identity is derived from task+terms, and the DB enforces uniqueness.
    if (plan.channelId) {
      const clash = this.db.prepare(
        "SELECT task_id FROM payment_ops WHERE kind='FUND' AND expected_channel_id=? AND task_id<>?")
        .get(plan.channelId, taskId);
      if (clash) fail('CHANNEL_REUSE', 'channel identity already bound to another task', 503);
    }
    let op = this.#persistIntent(taskId, 'FUND', idempotencyKey, terms.capUnits,
      { taskHash: task.taskHash, termsHash: termsHash(terms), recipient: terms.recipient,
        currency: terms.currency, capUnits: terms.capUnits,
        deploymentSalt: plan.saltHex ?? null, expectedChannelId: plan.channelId ?? null },
      now, plan);
    if (op.state === 'CONFIRMED') return this.#opView(op, true);
    // Terms/identity binding of a pre-existing intent must still match.
    const priorAuth = JSON.parse(op.authorization_json ?? '{}');
    if (priorAuth.termsHash && priorAuth.termsHash !== termsHash(terms))
      fail('TERMS_MISMATCH', 'funding intent terms differ from immutable task terms', 503);
    if (plan.channelId && op.expected_channel_id && op.expected_channel_id !== plan.channelId)
      fail('CHANNEL_IDENTITY_MISMATCH', 'persisted channel identity differs from task-bound identity', 503);
    const identity = { channelId: op.expected_channel_id ?? plan.channelId ?? null,
      saltHex: op.deployment_salt ?? plan.saltHex ?? null };
    if (op.state !== 'INTENDED' || op.tx_hash || existing) {
      // Restart/uncertain path: reconcile before any retry.
      const recovered = await this.#recoverFunding(op, task, terms, identity, now);
      if (recovered) return recovered;
      // Proven absent on chain (or legacy adapter without identity):
      // same-identity deploy below is safe against duplication.
    }
    await this.hooks.afterIntent?.('FUND', op);
    let res;
    try {
      res = await this.adapter.fund({ taskId, taskHash: task.taskHash, terms, idempotencyKey,
        saltHex: identity.saltHex, expectedChannelId: identity.channelId });
    } catch (e) {
      // Submission outcome uncertain: probe chain before declaring state.
      const recovered = await this.#recoverFunding(op, task, terms, identity, now).catch(() => null);
      if (recovered) return recovered;
      this.#updateOp(op.op_id, { state: 'UNKNOWN' }, now);
      throw e;
    }
    await this.hooks.afterExternal?.('FUND', op, res); // crash window: on-chain done, DB not yet
    if (identity.channelId && res.channelId !== identity.channelId)
      fail('CHANNEL_IDENTITY_MISMATCH', 'deployed channel differs from persisted identity', 503);
    op = this.#updateOp(op.op_id, { state: 'SUBMITTED', channel_id: res.channelId, tx_hash: res.txHash }, now);
    op = await this.#reconcileOp(op, now);
    if (op.state === 'CONFIRMED') this.#auditFundConfirmed(taskId, op, now);
    return this.#opView(op, false);
  }
  #auditFundConfirmed(taskId, op, now) {
    this.store.transaction(() => {
      const t = this.store.rawTaskRow(taskId);
      this.store.auditEntry(taskId, { type: 'system', id: 'settlement' }, t.state, t.state,
        `payment FUND CONFIRMED channel ${op.channel_id} tx ${op.tx_hash}`, now);
    });
  }
  // Returns op view if original deployment recovered/confirmed, null if
  // proven absent (safe same-identity deploy), throws fail-closed on
  // uncertainty or balance mismatch (UNKNOWN, never blind redeploy).
  async #recoverFunding(op, task, terms, identity, now) {
    if (op.tx_hash) {
      const reconciled = await this.#reconcileOp(op, now);
      if (reconciled.state === 'CONFIRMED') {
        this.#auditFundConfirmed(task.task_id, reconciled, now);
        return this.#opView(reconciled, true);
      }
      if (reconciled.state === 'FAILED')
        fail('FUND_FAILED', 'funding transaction failed on chain; operator review required');
      // UNKNOWN with hash: fall through to channel probe, never redeploy blind.
    }
    if (!identity.channelId || !this.adapter.recoverFunding) {
      if (op.state === 'UNKNOWN' || op.state === 'SUBMITTED')
        fail('FUND_UNKNOWN', 'funding outcome uncertain and no deterministic identity to probe; failing closed');
      return null;
    }
    let probe;
    try {
      probe = await this.adapter.recoverFunding(
        { channelId: identity.channelId, saltHex: identity.saltHex, terms });
    } catch {
      this.#updateOp(op.op_id, { state: 'UNKNOWN' }, now);
      fail('FUND_UNKNOWN', 'deployment outcome uncertain; reconciliation unavailable, failing closed');
    }
    if (!probe.exists) return null; // proven absent
    if (!probe.balanceMatchesCap) {
      this.#updateOp(op.op_id, { state: 'UNKNOWN' }, now);
      fail('FUND_UNKNOWN', 'existing channel balance does not match cap; failing closed');
    }
    if (!probe.txHash && !op.tx_hash) {
      this.#updateOp(op.op_id, { state: 'UNKNOWN', channel_id: identity.channelId }, now);
      fail('FUND_UNKNOWN', 'channel exists but deploy transaction not yet reconciled; failing closed');
    }
    let updated = this.#updateOp(op.op_id, { state: 'SUBMITTED',
      channel_id: identity.channelId, tx_hash: probe.txHash ?? op.tx_hash }, now);
    updated = await this.#reconcileOp(updated, now);
    if (updated.state !== 'CONFIRMED') {
      this.#updateOp(op.op_id, { state: 'UNKNOWN' }, now);
      fail('FUND_UNKNOWN', 'recovered deployment not confirmed; failing closed');
    }
    this.#auditFundConfirmed(task.taskId ?? op.task_id, updated, now);
    return { ...this.#opView(updated, true), recovered: true };
  }

  startTask(executor, taskId, expectedVersion, opts = {}) {
    const fund = this.#op(taskId, 'FUND');
    if (!fund || fund.state !== 'CONFIRMED')
      fail('NOT_FUNDED', 'channel funding must be CONFIRMED before IN_PROGRESS');
    return this.store.transition(executor, taskId, 'IN_PROGRESS', { expectedVersion, ...opts });
  }

  // Independent eligibility verification from stored records only.
  authorizePayment(agent, taskId, packageId, { allowanceAuthorizedUnits = '0' } = {}) {
    const task = this.store.getTaskRow(taskId);
    if (agent.role !== 'agent' || agent.principalId !== task.agentId)
      fail('NOT_FOUND', 'task not found', 404);
    if (task.state !== 'VERIFIED') fail('NOT_VERIFIED', `task state ${task.state} is not VERIFIED`);
    const pkgRow = this.db.prepare('SELECT * FROM evidence_packages WHERE package_id=?').get(packageId);
    if (!pkgRow || pkgRow.task_id !== taskId) fail('PACKAGE_MISMATCH', 'evidence package not for this task');
    if (pkgRow.result !== 'CONSISTENT')
      fail('NOT_CONSISTENT', `evidence outcome ${pkgRow.result} is not CONSISTENT`);
    if (!ACCEPTED_RULE_VERSIONS.includes(pkgRow.rule_version))
      fail('RULE_VERSION', `verification rule version ${pkgRow.rule_version} not accepted`);
    const manifest = JSON.parse(pkgRow.manifest_json);
    const manifestHash = createHash('sha256').update(canonicalize(manifest)).digest('hex');
    if (manifestHash !== pkgRow.manifest_hash) fail('MANIFEST_MISMATCH', 'evidence manifest hash mismatch', 503);
    if (pkgRow.task_hash !== task.taskHash || manifest.taskHash !== task.taskHash)
      fail('TASK_BINDING_MISMATCH', 'evidence not bound to task hash', 503);
    const terms = task.material.paymentTerms;
    const fund = this.#op(taskId, 'FUND');
    if (!fund || fund.state !== 'CONFIRMED') fail('NOT_FUNDED', 'funding not CONFIRMED');
    const fundAuth = JSON.parse(fund.authorization_json);
    if (fundAuth.termsHash !== termsHash(terms)) fail('TERMS_MISMATCH', 'funded terms differ from immutable task terms', 503);
    if (!terms.recipient || fundAuth.recipient !== terms.recipient)
      fail('RECIPIENT_MISMATCH', 'recipient mismatch');
    if (fundAuth.currency !== terms.currency) fail('CURRENCY_MISMATCH', 'currency mismatch');
    if (!/^(0|[1-9][0-9]*)$/.test(String(allowanceAuthorizedUnits)))
      fail('VALIDATION', 'allowanceAuthorizedUnits must be integer string', 422);
    const base = BigInt(terms.baseUnits), sub = BigInt(terms.allowanceSubcapUnits);
    const cap = BigInt(terms.capUnits), allowance = BigInt(allowanceAuthorizedUnits);
    if (allowance > sub) fail('OVER_SUBCAP', 'allowance exceeds sub-cap');
    const amount = base + allowance;
    if (amount > cap) fail('OVER_CAP', 'settlement exceeds funded cap');
    return {
      taskId, taskHash: task.taskHash, packageId, manifestHash,
      verificationResult: 'CONSISTENT', ruleVersion: pkgRow.rule_version,
      terms, termsHash: termsHash(terms), recipient: terms.recipient, currency: terms.currency,
      baseUnits: String(base), allowanceAuthorizedUnits: String(allowance),
      amountUnits: String(amount), capUnits: String(cap), channelId: fund.channel_id,
      fundTxHash: fund.tx_hash,
    };
  }

  async settle(agent, taskId, packageId, { allowanceAuthorizedUnits = '0', idempotencyKey, now = Date.now() } = {}) {
    const existing = this.#op(taskId, 'SETTLE');
    if (existing) {
      if (existing.state === 'CONFIRMED') return { ...this.#opView(existing, true), receipt: this.getReceipt(taskId) };
      const recovered = await this.recover(taskId, { now });
      const op = this.#op(taskId, 'SETTLE');
      if (op.state === 'CONFIRMED') return { ...this.#opView(op, true), receipt: this.getReceipt(taskId), recovered };
      if (op.state === 'UNKNOWN' || op.state === 'SUBMITTED')
        fail('SETTLEMENT_UNKNOWN', 'settlement outcome uncertain; reconciling, never blind-resubmit');
      if (op.state === 'INTENDED' && op.tx_hash) fail('SETTLEMENT_UNKNOWN', 'settlement submitted, outcome unknown');
      // INTENDED without tx: fall through only if adapter has no record
      const found = await this.adapter.findIntent?.(existing.idempotency_key, 'SETTLE');
      if (found) fail('SETTLEMENT_UNKNOWN', 'external settlement exists; recovery required');
    }
    const auth = this.authorizePayment(agent, taskId, packageId, { allowanceAuthorizedUnits });
    let op = this.#persistIntent(taskId, 'SETTLE', idempotencyKey, auth.amountUnits, auth, now);
    await this.hooks.afterIntent?.('SETTLE', op);
    const res = await this.adapter.close({ channelId: auth.channelId, taskId, taskHash: auth.taskHash,
      terms: { ...auth.terms, allowanceAuthorizedUnits: auth.allowanceAuthorizedUnits },
      amountUnits: auth.amountUnits, idempotencyKey });
    await this.hooks.afterExternal?.('SETTLE', op, res);
    op = this.#updateOp(op.op_id, { state: 'SUBMITTED', tx_hash: res.txHash,
      refund_units: res.refundUnits }, now);
    op = await this.#reconcileOp(op, now);
    if (op.state !== 'CONFIRMED')
      fail('SETTLEMENT_UNKNOWN', `settlement ${op.state}; reconcile by tx hash, never blind-resubmit`);
    await this.hooks.beforeFinalize?.('SETTLE', op); // on-chain success, DB failure window
    return this.#finalizeSettlement(op, auth, res, now);
  }

  async #finalizeSettlement(op, auth, res, now) {
    const channel = await this.adapter.channelState(auth.channelId);
    const refund = BigInt(auth.capUnits) - BigInt(auth.amountUnits);
    if (BigInt(res.refundUnits) !== refund) fail('REFUND_MISMATCH', 'refund arithmetic mismatch', 503);
    if (BigInt(channel.balanceUnits) !== 0n) fail('CHANNEL_NOT_CLOSED', 'channel balance not zero', 503);
    const receipt = buildReceipt({
      taskId: auth.taskId, taskHash: auth.taskHash, evidenceManifestHash: auth.manifestHash,
      verificationResult: 'CONSISTENT', ruleVersion: auth.ruleVersion, channelId: auth.channelId,
      fundTxHash: auth.fundTxHash, closeTxHash: op.tx_hash,
      settlementUnits: auth.amountUnits, refundUnits: String(refund), capUnits: auth.capUnits,
      baseUnits: auth.baseUnits, allowanceAuthorizedUnits: auth.allowanceAuthorizedUnits,
      allowanceSubcapUnits: auth.terms.allowanceSubcapUnits, termsHash: auth.termsHash,
      recipient: auth.recipient, currency: auth.currency,
      semantics: 'Settled on CONSISTENT metadata verification. Physical presence not proven.',
    }, this.issuer);
    const check = verifyReceipt(receipt, { trustedIssuers: this.issuer.trustedEntry(),
      expected: { taskHash: auth.taskHash, termsHash: auth.termsHash,
        evidenceManifestHash: auth.manifestHash, channelId: auth.channelId,
        fundTxHash: auth.fundTxHash, closeTxHash: op.tx_hash } });
    if (!check.valid) fail('RECEIPT_INVALID', check.errors.join(';'), 503);
    this.store.transaction(() => {
      this.store.verifyAuditChain();
      const t = this.store.rawTaskRow(auth.taskId);
      if (t.state === 'SETTLED') return; // idempotent finalize
      if (t.state !== 'VERIFIED') fail('INVALID_TRANSITION', `cannot settle from ${t.state}`);
      this.db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?,?,?)')
        .run(auth.taskId, canonicalize(receipt), receipt.receiptHash, now);
      const upd = this.db.prepare("UPDATE tasks SET state='SETTLED', version=version+1, updated_at=? WHERE task_id=? AND version=?")
        .run(now, auth.taskId, t.version);
      if (upd.changes !== 1) fail('VERSION_CONFLICT', 'concurrent transition');
      this.store.auditEntry(auth.taskId, { type: 'system', id: 'settlement' }, 'VERIFIED', 'SETTLED',
        `settled ${auth.amountUnits} refund ${refund} tx ${op.tx_hash} receipt ${receipt.receiptHash} issuer ${receipt.issuerId}/${receipt.keyId}`, now);
    });
    const done = this.#updateOp(op.op_id, { state: 'CONFIRMED', refund_units: String(refund) }, now);
    return { ...this.#opView(done, false), receipt };
  }

  // Funded exits: cancelled/expired/rejected tasks close with zero
  // settlement and full cap refund, independently reconciled.
  async closeWithRefund(principal, taskId, { idempotencyKey, now = Date.now() } = {}) {
    const task = this.store.getTaskRow(taskId);
    const isParty = (principal.role === 'agent' && principal.principalId === task.agentId)
      || (principal.role === 'executor' && principal.principalId === task.executorId);
    if (!isParty) fail('NOT_FOUND', 'task not found', 404);
    if (!['CANCELLED', 'EXPIRED', 'REJECTED'].includes(task.state))
      fail('INVALID_TRANSITION', `refund close requires terminal unfunded-work state, task is ${task.state}`);
    const fund = this.#op(taskId, 'FUND');
    if (!fund || fund.state !== 'CONFIRMED') fail('NOT_FUNDED', 'no confirmed funding to refund');
    const terms = task.material.paymentTerms;
    let op = this.#persistIntent(taskId, 'CLOSE_REFUND', idempotencyKey, '0',
      { taskHash: task.taskHash, termsHash: termsHash(terms), channelId: fund.channel_id }, now);
    if (op.state === 'CONFIRMED') return this.#opView(op, true);
    const res = await this.adapter.close({ channelId: fund.channel_id, taskId, taskHash: task.taskHash,
      terms: { ...terms, allowanceAuthorizedUnits: '0' }, amountUnits: '0', idempotencyKey });
    op = this.#updateOp(op.op_id, { state: 'SUBMITTED', tx_hash: res.txHash, refund_units: res.refundUnits }, now);
    op = await this.#reconcileOp(op, now);
    if (op.state === 'CONFIRMED') {
      if (BigInt(res.refundUnits) !== BigInt(terms.capUnits)) fail('REFUND_MISMATCH', 'full cap refund expected', 503);
      this.store.transaction(() => {
        const t = this.store.rawTaskRow(taskId);
        this.store.auditEntry(taskId, { type: 'system', id: 'settlement' }, t.state, t.state,
          `refund close CONFIRMED refund ${res.refundUnits} tx ${op.tx_hash}`, now);
      });
    }
    return this.#opView(op, false);
  }

  // Recovery for every crash window. Reconciles by exact hash and
  // on-chain channel state; reconstructs a settled record after
  // on-chain success + database failure without a second payment.
  async recover(taskId, { now = Date.now() } = {}) {
    const results = [];
    for (const kind of ['FUND', 'SETTLE', 'CLOSE_REFUND']) {
      let op = this.#op(taskId, kind);
      if (!op || op.state === 'FAILED') continue;
      // On-chain settlement confirmed but DB finalize failed: task still
      // VERIFIED, reconstruct settlement record without a second payment.
      if (op.state === 'CONFIRMED' && kind === 'SETTLE'
          && this.store.rawTaskRow(taskId)?.state !== 'SETTLED') {
        const auth = JSON.parse(op.authorization_json);
        const refund = BigInt(auth.capUnits) - BigInt(auth.amountUnits);
        await this.#finalizeSettlement(op, auth,
          { txHash: op.tx_hash, refundUnits: op.refund_units ?? String(refund) }, now);
        results.push({ kind, state: 'CONFIRMED', txHash: op.tx_hash, reconstructed: true });
        continue;
      }
      if (op.state === 'CONFIRMED') continue;
      if (kind === 'FUND' && op.state !== 'CONFIRMED') {
        const task = this.store.getTaskRow(taskId);
        const terms = task.material.paymentTerms;
        const identity = { channelId: op.expected_channel_id ?? op.channel_id,
          saltHex: op.deployment_salt };
        try {
          const recovered = await this.#recoverFunding(op, task, terms, identity, now);
          if (recovered) { results.push({ kind, state: 'CONFIRMED', txHash: recovered.txHash, recovered: true }); continue; }
          results.push({ kind, state: op.state, note: 'deployment proven absent; same-identity fund may proceed' });
          continue;
        } catch (e) {
          results.push({ kind, state: 'UNKNOWN', note: e.code ?? e.message });
          continue;
        }
      }
      if (!op.tx_hash) {
        const found = await this.adapter.findIntent?.(op.idempotency_key, kind);
        if (found?.txHash) op = this.#updateOp(op.op_id,
          { state: 'SUBMITTED', tx_hash: found.txHash, channel_id: found.channelId ?? op.channel_id,
            refund_units: found.refundUnits ?? op.refund_units }, now);
        else { results.push({ kind, state: op.state, note: 'no external record found' }); continue; }
      }
      op = await this.#reconcileOp(op, now);
      if (kind === 'SETTLE' && op.state === 'CONFIRMED') {
        const auth = JSON.parse(op.authorization_json);
        const refund = BigInt(auth.capUnits) - BigInt(auth.amountUnits);
        await this.#finalizeSettlement(op, auth,
          { txHash: op.tx_hash, refundUnits: op.refund_units ?? String(refund) }, now);
        op = this.#op(taskId, kind);
      }
      results.push({ kind, state: op.state, txHash: op.tx_hash });
    }
    return results;
  }

  trustedIssuers() { return this.issuer.trustedEntry(); }
  getReceipt(taskId) {
    const row = this.db.prepare('SELECT * FROM receipts WHERE task_id=?').get(taskId);
    if (!row) fail('NOT_FOUND', 'receipt not found', 404);
    const receipt = JSON.parse(row.receipt_json);
    const check = verifyReceipt(receipt, { trustedIssuers: this.issuer.trustedEntry() });
    if (!check.valid || receipt.receiptHash !== row.receipt_hash)
      fail('RECEIPT_INVALID', 'stored receipt failed verification, failing closed', 503);
    return receipt;
  }
  #opView(op, replay) {
    return { opId: op.op_id, taskId: op.task_id, kind: op.kind, state: op.state,
      channelId: op.channel_id, txHash: op.tx_hash, amountUnits: op.amount_units,
      refundUnits: op.refund_units, idempotentReplay: replay };
  }
}
