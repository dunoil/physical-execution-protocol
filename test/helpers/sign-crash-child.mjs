// Gate 1.1 fixture: authorize, sign, then crash before recording or
// returning the signature. Writes only the SHA-256 of the signature to a
// file so the parent can prove the recovered signature is identical.
// Fixture key comes from env, generated fresh by the test, never a real key.
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { CommitmentStore } from '../../lib/payment.mjs';

const [dbPath, sigHashFile] = process.argv.slice(2);
const terms = { baseUnits: '32000000', allowanceSubcapUnits: '8000000', allowanceAuthorizedUnits: '0', capUnits: '50000000', recipient: 'GRECIPIENT', currency: 'USDC' };
const commitmentKey = Keypair.fromSecret(process.env.FIXTURE_COMMITMENT_SECRET);
const store = new CommitmentStore(dbPath);
const auth = store.authorize({ channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: '8000000',
  idempotencyKey: 'crash-k1', signerRole: 'commitment',
  signerPublicKey: commitmentKey.publicKey(), commitmentPublicKey: commitmentKey.publicKey(), allowlist: ['CCHAN'] });
const sig = commitmentKey.sign(Buffer.from(auth.bindingHash, 'hex'));
writeFileSync(sigHashFile, createHash('sha256').update(sig).digest('hex'));
// Crash: signature produced but never recorded and never returned.
process.kill(process.pid, 'SIGKILL');
