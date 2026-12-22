// Gate 1 payment core: persistent, fail-closed commitment authorization
// beside the original MinuteMint spikes. Testnet MPP channel semantics are
// preserved: the commitment key signs cumulative amounts for the one-way
// channel contract; this module adds durable authorization state around it.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export class PaymentError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function canonicalTerms(terms) {
  const t = {
    baseUnits: String(terms.baseUnits),
    allowanceSubcapUnits: String(terms.allowanceSubcapUnits ?? '0'),
    allowanceAuthorizedUnits: String(terms.allowanceAuthorizedUnits ?? '0'),
    capUnits: String(terms.capUnits),
    recipient: terms.recipient,
    currency: terms.currency,
  };
  return JSON.stringify(t);
}

export function bindingHash({ channelId, taskHash, terms, cumulativeUnits }) {
  return createHash('sha256')
    .update([channelId, taskHash, canonicalTerms(terms), String(cumulativeUnits)].join('|'))
    .digest('hex');
}

export class CommitmentStore {
  constructor(dbPath) {
    try {
      this.db = new DatabaseSync(dbPath);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS channels(
          channel_id TEXT PRIMARY KEY, task_hash TEXT NOT NULL, terms_json TEXT NOT NULL,
          cap_units TEXT NOT NULL, highest_units TEXT NOT NULL DEFAULT '0',
          status TEXT NOT NULL DEFAULT 'open');
        CREATE TABLE IF NOT EXISTS commitments(
          idempotency_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL,
          cumulative_units TEXT NOT NULL, binding_hash TEXT NOT NULL,
          signature_b64 TEXT, state TEXT NOT NULL DEFAULT 'authorized');
        CREATE TABLE IF NOT EXISTS submissions(
          tx_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, channel_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending');
        CREATE TABLE IF NOT EXISTS mpp_kv(key TEXT PRIMARY KEY, value_json TEXT NOT NULL);`);
    } catch (e) {
      throw new PaymentError('DB_UNAVAILABLE', `commitment store unavailable, failing closed: ${e.message}`);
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
      if (e instanceof PaymentError) throw e;
      throw new PaymentError('DB_UNAVAILABLE', `commitment state cannot be established, failing closed: ${e.message}`);
    }
  }

  registerChannel({ channelId, taskHash, terms }) {
    const cap = BigInt(terms.capUnits), base = BigInt(terms.baseUnits);
    const sub = BigInt(terms.allowanceSubcapUnits ?? '0');
    const auth = BigInt(terms.allowanceAuthorizedUnits ?? '0');
    if (base < 0n || sub < 0n || auth < 0n || auth > sub) throw new PaymentError('BAD_TERMS', 'allowance authorized exceeds sub-cap');
    if (base + sub > cap) throw new PaymentError('BAD_TERMS', 'base plus allowance sub-cap exceeds funded cap');
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM channels WHERE channel_id=?').get(channelId);
      if (row) {
        if (row.task_hash !== taskHash || row.terms_json !== canonicalTerms(terms))
          throw new PaymentError('CONFLICT', 'channel already registered with different task or terms');
        return { channelId, existing: true, highestUnits: row.highest_units };
      }
      this.db.prepare('INSERT INTO channels(channel_id,task_hash,terms_json,cap_units) VALUES(?,?,?,?)')
        .run(channelId, taskHash, canonicalTerms(terms), String(cap));
      return { channelId, existing: false, highestUnits: '0' };
    });
  }

  // Authorize a cumulative commitment. Signing happens only after this
  // returns, so a database failure can never produce a signature.
  authorize({ channelId, taskHash, terms, cumulativeUnits, idempotencyKey,
              signerRole, signerPublicKey, commitmentPublicKey, allowlist }) {
    if (signerRole !== 'commitment') throw new PaymentError('UNAUTHORIZED_SIGNER', `role ${signerRole} cannot sign commitments`);
    if (signerPublicKey !== commitmentPublicKey) throw new PaymentError('UNAUTHORIZED_SIGNER', 'signer is not the channel commitment key');
    if (!allowlist?.includes(channelId)) throw new PaymentError('NOT_ALLOWLISTED', 'channel not in allowlist');
    const amount = BigInt(cumulativeUnits);
    const hash = bindingHash({ channelId, taskHash, terms, cumulativeUnits: amount });
    return this.#tx(() => {
      const prior = this.db.prepare('SELECT * FROM commitments WHERE idempotency_key=?').get(idempotencyKey);
      if (prior) {
        if (prior.binding_hash !== hash) throw new PaymentError('CONFLICT', 'idempotency key reused with different commitment');
        return { idempotentReplay: true, cumulativeUnits: prior.cumulative_units, bindingHash: hash,
                 state: prior.state, signatureB64: prior.signature_b64 };
      }
      const ch = this.db.prepare('SELECT * FROM channels WHERE channel_id=?').get(channelId);
      if (!ch) throw new PaymentError('UNKNOWN_CHANNEL', 'channel not registered, failing closed');
      if (ch.task_hash !== taskHash || ch.terms_json !== canonicalTerms(terms))
        throw new PaymentError('CONFLICT', 'task hash or terms do not match registered channel');
      if (ch.status !== 'open') throw new PaymentError('CHANNEL_CLOSED', 'channel not open');
      const cap = BigInt(ch.cap_units);
      const base = BigInt(terms.baseUnits);
      const authAllowance = BigInt(terms.allowanceAuthorizedUnits ?? '0');
      if (amount > cap) throw new PaymentError('OVER_CAP', 'cumulative amount exceeds funded cap');
      if (amount > base + authAllowance) throw new PaymentError('OVER_AUTHORIZED', 'amount exceeds base plus authorized allowance');
      const highest = BigInt(ch.highest_units);
      if (amount <= highest) throw new PaymentError('REPLAY', 'cumulative amount is not greater than highest authorized');
      this.db.prepare('INSERT INTO commitments(idempotency_key,channel_id,cumulative_units,binding_hash) VALUES(?,?,?,?)')
        .run(idempotencyKey, channelId, String(amount), hash);
      this.db.prepare('UPDATE channels SET highest_units=? WHERE channel_id=?').run(String(amount), channelId);
      return { idempotentReplay: false, cumulativeUnits: String(amount), bindingHash: hash };
    });
  }

  recordSignature(idempotencyKey, signatureB64) {
    return this.#tx(() => {
      const row = this.db.prepare('SELECT * FROM commitments WHERE idempotency_key=?').get(idempotencyKey);
      if (!row) throw new PaymentError('UNKNOWN_COMMITMENT', 'no authorized commitment for key, failing closed');
      if (row.signature_b64) {
        if (row.signature_b64 !== signatureB64)
          throw new PaymentError('CONFLICT', 'different signature already recorded for commitment');
        return { idempotentReplay: true, state: row.state };
      }
      this.db.prepare("UPDATE commitments SET signature_b64=?, state='signed' WHERE idempotency_key=?")
        .run(signatureB64, idempotencyKey);
      return { idempotentReplay: false, state: 'signed' };
    });
  }

  getCommitment(idempotencyKey) {
    const row = this.db.prepare('SELECT * FROM commitments WHERE idempotency_key=?').get(idempotencyKey);
    if (!row) throw new PaymentError('UNKNOWN_COMMITMENT', 'no authorized commitment for key, failing closed');
    return row;
  }

  // Authorized but not yet signature-recorded commitments. These are the
  // signed-but-unreturned crash window: authorization committed, signature
  // may or may not have been produced, nothing was returned to the caller.
  // Recovery re-signs the identical stored binding hash with the commitment
  // key. Ed25519 is deterministic, so the recovered signature is identical
  // to any signature produced before the crash, and recordSignature rejects
  // a different signature. No new authorization is created by recovery.
  pendingCommitments(channelId) {
    const sql = "SELECT * FROM commitments WHERE state='authorized' AND signature_b64 IS NULL"
      + (channelId ? ' AND channel_id=?' : '') + ' ORDER BY cumulative_units';
    return channelId ? this.db.prepare(sql).all(channelId) : this.db.prepare(sql).all();
  }

  highest(channelId) {
    const row = this.db.prepare('SELECT highest_units,status FROM channels WHERE channel_id=?').get(channelId);
    if (!row) throw new PaymentError('UNKNOWN_CHANNEL', 'channel not registered, failing closed');
    return row;
  }

  recordSubmission(txHash, kind, channelId) {
    return this.#tx(() => {
      this.db.prepare('INSERT OR IGNORE INTO submissions(tx_hash,kind,channel_id) VALUES(?,?,?)').run(txHash, kind, channelId);
    });
  }

  // Reconcile a submission whose response timed out. Never resubmits:
  // unknown status stays pending for later reconciliation.
  async reconcileSubmission(txHash, fetchTx) {
    let result;
    try { result = await fetchTx(txHash); }
    catch (e) { return { txHash, status: 'pending', reason: `lookup unavailable: ${e.message}` }; }
    const status = result?.successful === true ? 'confirmed'
      : result?.successful === false ? 'failed' : 'pending';
    this.#tx(() => { this.db.prepare('UPDATE submissions SET status=? WHERE tx_hash=?').run(status, txHash); });
    return { txHash, status };
  }

  markSettled(channelId) {
    return this.#tx(() => { this.db.prepare("UPDATE channels SET status='settled' WHERE channel_id=?").run(channelId); });
  }

  // SQLite-backed MPP Store adapter (get/put/delete/update), atomic update.
  mppStore() {
    const db = this.db;
    const tx = (fn) => this.#tx(fn);
    return {
      async get(key) {
        const row = db.prepare('SELECT value_json FROM mpp_kv WHERE key=?').get(key);
        return row ? JSON.parse(row.value_json) : null;
      },
      async put(key, value) {
        tx(() => db.prepare('INSERT INTO mpp_kv(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json')
          .run(key, JSON.stringify(value)));
      },
      async delete(key) { tx(() => db.prepare('DELETE FROM mpp_kv WHERE key=?').run(key)); },
      async update(key, fn) {
        return tx(() => {
          const row = db.prepare('SELECT value_json FROM mpp_kv WHERE key=?').get(key);
          const change = fn(row ? JSON.parse(row.value_json) : null);
          if (change.op === 'set')
            db.prepare('INSERT INTO mpp_kv(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json')
              .run(key, JSON.stringify(change.value));
          else if (change.op === 'delete')
            db.prepare('DELETE FROM mpp_kv WHERE key=?').run(key);
          return change.result;
        });
      },
    };
  }
}

// Fail-closed Horizon balance check.
export async function horizonUsdcBalance({ horizonUrl, publicKey, issuer, fetchImpl = fetch }) {
  let res;
  try { res = await fetchImpl(`${horizonUrl}/accounts/${publicKey}`); }
  catch (e) { throw new PaymentError('HORIZON_UNAVAILABLE', `Horizon unavailable, failing closed: ${e.message}`); }
  if (!res.ok) throw new PaymentError('HORIZON_UNAVAILABLE', `Horizon HTTP ${res.status}, failing closed`);
  const account = await res.json();
  const bal = account.balances?.find((b) => b.asset_code === 'USDC' && b.asset_issuer === issuer);
  if (!bal) throw new PaymentError('NO_TRUSTLINE', 'no USDC trustline');
  return bal.balance;
}
