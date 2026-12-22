// Gate 4/4.1 independently verifiable, issuer-authenticated payment
// receipt. Contains hashes, terms, amounts, and transaction hashes
// only: no photographs, exact coordinates, checklist answers, or
// personal data.
//
// Authenticity (P1-B): the issuer signs the canonical receipt body with
// an Ed25519 key (Node crypto, no new dependency). The signature binds
// task hash, terms hash, evidence manifest hash, verification result,
// rule version, amounts, asset/issuer, channel and both transaction
// references. A self-computed hash alone is NOT authentication: a
// verifier must pin the issuer public key independently of the receipt
// (operator config, audit-chain record, or published key registry) and
// pass it as trustedIssuers. The public key embedded in a receipt is a
// convenience copy only and is never trusted by itself when a pinned
// key is supplied; verification without a pinned key reports
// trusted:false and is not issuer authentication.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync,
  sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { canonicalize } from './task.mjs';

export const EXPECTED_ASSET_CODE = 'USDC';
export const EXPECTED_ASSET_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const EXPECTED_CURRENCY_SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
const INT_RE = /^(0|[1-9][0-9]*)$/;

export function receiptHash(receipt) {
  const { receiptHash: _omit, ...body } = receipt;
  return createHash('sha256').update(canonicalize(body)).digest('hex');
}
function signedBody(receipt) {
  const { receiptHash: _h, signature: _s, ...body } = receipt;
  return canonicalize(body);
}
export function keyIdForPublicKey(publicKeyPemOrDerB64) {
  const key = typeof publicKeyPemOrDerB64 === 'string' && publicKeyPemOrDerB64.includes('BEGIN')
    ? createPublicKey(publicKeyPemOrDerB64)
    : createPublicKey({ key: Buffer.from(publicKeyPemOrDerB64, 'base64'), format: 'der', type: 'spki' });
  const der = key.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex').slice(0, 32);
}
// Issuer identity. privateKey may be a PEM string or KeyObject supplied
// by operator configuration; it is never serialized into a receipt.
// Without configuration an ephemeral demo issuer is generated and must
// be pinned by its exported public key before receipts are trusted.
export function createReceiptIssuer({ issuerId = 'settlement-issuer', keyId, privateKey } = {}) {
  let priv, pub;
  if (privateKey) {
    priv = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
    pub = createPublicKey(priv);
  } else {
    ({ privateKey: priv, publicKey: pub } = generateKeyPairSync('ed25519'));
  }
  const publicKeyDerB64 = pub.export({ format: 'der', type: 'spki' }).toString('base64');
  return {
    issuerId,
    keyId: keyId ?? keyIdForPublicKey(publicKeyDerB64),
    publicKey: publicKeyDerB64,
    ephemeral: !privateKey,
    sign(bodyCanonical) {
      return cryptoSign(null, Buffer.from(bodyCanonical), priv).toString('base64');
    },
    trustedEntry() {
      return { [this.keyId]: { issuerId: this.issuerId, publicKey: this.publicKey } };
    },
  };
}
export function buildReceipt(fields, issuer) {
  if (!issuer?.sign) throw new Error('receipt issuer required: unsigned receipts are not issued');
  const receipt = { version: 2, network: 'stellar:testnet',
    assetCode: EXPECTED_ASSET_CODE, assetIssuer: EXPECTED_ASSET_ISSUER, ...fields,
    issuerId: issuer.issuerId, keyId: issuer.keyId, issuerPublicKey: issuer.publicKey };
  receipt.signature = issuer.sign(signedBody(receipt));
  receipt.receiptHash = receiptHash(receipt);
  return receipt;
}
// Third-party verification. opts.trustedIssuers pins issuer keys
// independently of the receipt: { keyId: { issuerId, publicKey } }.
// opts.expected may pin { taskHash, termsHash, evidenceManifestHash,
// channelId, fundTxHash, closeTxHash, recipient, currency } references.
// Arithmetic (P1-C) is enforced in integer smallest units regardless
// of hash/signature validity.
export function verifyReceipt(receipt, opts = {}) {
  const errors = [];
  if (!receipt || typeof receipt !== 'object') return { valid: false, trusted: false, errors: ['not an object'] };
  for (const f of ['taskId','taskHash','termsHash','evidenceManifestHash','verificationResult',
    'ruleVersion','channelId','fundTxHash','closeTxHash','baseUnits','allowanceAuthorizedUnits',
    'allowanceSubcapUnits','settlementUnits','refundUnits','capUnits','recipient','currency',
    'assetCode','assetIssuer','issuerId','keyId','signature','receiptHash'])
    if (!(f in receipt) || receipt[f] === '' || receipt[f] == null) errors.push(`missing ${f}`);
  if (errors.length) return { valid: false, trusted: false, errors };
  if (receipt.verificationResult !== 'CONSISTENT') errors.push('verificationResult not CONSISTENT');
  if (receipt.network !== 'stellar:testnet') errors.push('network not stellar:testnet');
  // Asset and issuer binding.
  if (receipt.assetCode !== EXPECTED_ASSET_CODE) errors.push('asset code mismatch');
  if (receipt.assetIssuer !== EXPECTED_ASSET_ISSUER) errors.push('asset issuer mismatch');
  if (receipt.currency !== EXPECTED_CURRENCY_SAC) errors.push('currency SAC mismatch for asset/issuer');
  // Integer smallest-unit arithmetic. Numbers, floats, fractional or
  // signed strings are rejected: amounts must be canonical integers.
  const amounts = {};
  for (const f of ['baseUnits','allowanceAuthorizedUnits','allowanceSubcapUnits',
    'settlementUnits','refundUnits','capUnits']) {
    if (typeof receipt[f] !== 'string' || !INT_RE.test(receipt[f]))
      errors.push(`${f} not a non-negative integer smallest-unit string`);
    else amounts[f] = BigInt(receipt[f]);
  }
  if (Object.keys(amounts).length === 6) {
    if (amounts.allowanceAuthorizedUnits > amounts.allowanceSubcapUnits)
      errors.push('allowance exceeds authorized sub-cap');
    if (amounts.settlementUnits !== amounts.baseUnits + amounts.allowanceAuthorizedUnits)
      errors.push('settlement != base + allowance');
    if (amounts.settlementUnits > amounts.capUnits) errors.push('settlement exceeds cap');
    if (amounts.refundUnits !== amounts.capUnits - amounts.settlementUnits)
      errors.push('refund != cap - settlement');
  }
  // Transaction references must be present and match pinned expectations.
  for (const f of ['fundTxHash','closeTxHash'])
    if (typeof receipt[f] !== 'string' || receipt[f].length === 0) errors.push(`${f} malformed`);
  if (receipt.fundTxHash === receipt.closeTxHash) errors.push('fund and close tx references identical');
  for (const [f, v] of Object.entries(opts.expected ?? {}))
    if (v !== undefined && receipt[f] !== v) errors.push(`${f} does not match expected reference`);
  if (receiptHash(receipt) !== receipt.receiptHash) errors.push('receipt hash mismatch (tampered)');
  // Issuer signature. Trusted only against an independently pinned key.
  let trusted = false;
  const pinned = opts.trustedIssuers?.[receipt.keyId];
  if (opts.trustedIssuers) {
    if (!pinned) errors.push('untrusted issuer key');
    else if (pinned.issuerId !== receipt.issuerId) errors.push('issuer identity mismatch for pinned key');
    else trusted = true;
  }
  const keyB64 = pinned?.publicKey ?? receipt.issuerPublicKey;
  if (!keyB64) errors.push('no issuer public key available');
  else {
    try {
      const pub = createPublicKey({ key: Buffer.from(keyB64, 'base64'), format: 'der', type: 'spki' });
      if (keyIdForPublicKey(keyB64) !== receipt.keyId && !opts.trustedIssuers?.[receipt.keyId]?.keyIdOverride)
        errors.push('keyId does not match issuer public key');
      const ok = cryptoVerify(null, Buffer.from(signedBody(receipt)), pub,
        Buffer.from(receipt.signature, 'base64'));
      if (!ok) errors.push('invalid issuer signature');
    } catch { errors.push('issuer signature verification failed'); }
  }
  return { valid: errors.length === 0, trusted, errors };
}
