import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { CommitmentStore } from '../lib/payment.mjs';

const run = promisify(execFile);
const terms = { baseUnits: '32000000', allowanceSubcapUnits: '8000000', allowanceAuthorizedUnits: '0', capUnits: '50000000', recipient: 'GRECIPIENT', currency: 'USDC' };
const code = (fn) => { try { fn(); return 'NO_THROW'; } catch (e) { return e.code; } };

test('signed-but-unreturned: crash after signing, recovery yields identical commitment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate11-'));
  const path = join(dir, 'gate1.db');
  const sigHashFile = join(dir, 'sig.sha256');
  const commitmentKey = Keypair.random(); // local fixture only
  const setup = new CommitmentStore(path);
  setup.registerChannel({ channelId: 'CCHAN', taskHash: 'taskhash1', terms });
  setup.close();

  // Child authorizes (commits), signs, crashes before record/return.
  await run(process.execPath,
    [new URL('./helpers/sign-crash-child.mjs', import.meta.url).pathname, path, sigHashFile],
    { env: { ...process.env, FIXTURE_COMMITMENT_SECRET: commitmentKey.secret() } }).catch(() => {});
  const preCrashSigHash = readFileSync(sigHashFile, 'utf8');

  // Restart: system identifies the authorized but incomplete operation.
  const store = new CommitmentStore(path);
  const pending = store.pendingCommitments('CCHAN');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].idempotency_key, 'crash-k1');
  assert.equal(pending[0].cumulative_units, '8000000');
  assert.equal(pending[0].signature_b64, null);
  assert.equal(store.highest('CCHAN').highest_units, '8000000');

  // Recovery: re-sign the identical stored binding hash. Ed25519 is
  // deterministic, so this is byte-identical to the pre-crash signature.
  const recoveredSig = commitmentKey.sign(Buffer.from(pending[0].binding_hash, 'hex'));
  assert.equal(createHash('sha256').update(recoveredSig).digest('hex'), preCrashSigHash);
  assert.equal(store.recordSignature('crash-k1', recoveredSig.toString('base64')).state, 'signed');
  assert.equal(store.pendingCommitments('CCHAN').length, 0);

  // No different authorization: same key different amount conflicts,
  // idempotent retry returns the identical recorded commitment.
  const retry = store.authorize({ channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: '8000000',
    idempotencyKey: 'crash-k1', signerRole: 'commitment',
    signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: ['CCHAN'] });
  assert.equal(retry.idempotentReplay, true);
  assert.equal(retry.signatureB64, recoveredSig.toString('base64'));
  assert.equal(code(() => store.authorize({ channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: '16000000',
    idempotencyKey: 'crash-k1', signerRole: 'commitment',
    signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: ['CCHAN'] })), 'CONFLICT');

  // Different signature for same commitment rejected; same signature idempotent.
  const otherSig = Keypair.random().sign(Buffer.from(pending[0].binding_hash, 'hex')).toString('base64');
  assert.equal(code(() => store.recordSignature('crash-k1', otherSig)), 'CONFLICT');
  assert.equal(store.recordSignature('crash-k1', recoveredSig.toString('base64')).idempotentReplay, true);
  assert.equal(code(() => store.recordSignature('nope', recoveredSig.toString('base64'))), 'UNKNOWN_COMMITMENT');

  // No duplicate settlement path: after settled, further authorization closed.
  store.markSettled('CCHAN');
  assert.equal(code(() => store.authorize({ channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: '16000000',
    idempotencyKey: 'k-after-settle', signerRole: 'commitment',
    signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: ['CCHAN'] })), 'CHANNEL_CLOSED');
  assert.equal(store.highest('CCHAN').highest_units, '8000000');
  store.close();
});
