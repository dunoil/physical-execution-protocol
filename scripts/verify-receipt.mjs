// Offline third-party receipt verification for judges.
// Reads the committed Gate 4.1 proof, pins the issuer public key from
// the proof file (independently of the receipt itself), verifies the
// signed receipt, and confirms a tampered copy is rejected.
// No network, no secrets, no Stellar transaction.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { verifyReceipt } from '../lib/receipt.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const proofPath = process.argv[2] ?? join(root, 'gate4', 'proof-gate4.1-usdc.json');
const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
const receipt = proof.settlement.receipt;
const trustedIssuers = {
  [proof.issuer.keyId]: { issuerId: proof.issuer.issuerId, publicKey: proof.issuer.publicKey },
};

const result = verifyReceipt(receipt, { trustedIssuers });
console.log('receipt valid:', result.valid);
console.log('receipt trusted (pinned issuer key):', result.trusted);
console.log('errors:', result.errors);
console.log('channel:', receipt.channelId);
console.log('fund tx:', receipt.fundTxHash);
console.log('close tx:', receipt.closeTxHash);
console.log('settlement units:', receipt.settlementUnits, 'refund units:', receipt.refundUnits,
  'cap units:', receipt.capUnits);

const tampered = { ...receipt, settlementUnits: '50000000' };
const tamperedResult = verifyReceipt(tampered, { trustedIssuers });
console.log('tampered receipt valid (must be false):', tamperedResult.valid);
console.log('tampered errors:', tamperedResult.errors);

if (!result.valid || !result.trusted || tamperedResult.valid) {
  console.error('FAIL: receipt verification did not meet expectations');
  process.exit(1);
}
console.log('PASS: signed receipt verifies offline and tampering is rejected');
