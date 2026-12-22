// Gate 5 local demo surface. Unified entrypoint reusing the existing
// task, evidence, and settlement APIs unchanged. Local flow uses a
// clearly labelled local channel adapter: no Stellar transaction is
// created here. Actual Testnet proof is served read-only from the
// committed Gate 4.1 proof file, kept visually and semantically
// separate from local demo activity.
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { TaskStore } from './task.mjs';
import { EvidenceStore } from './evidence.mjs';
import { SettlementStore } from './settlement.mjs';
import { createTaskApiServer } from './task-api.mjs';
import { createSettlementApiServer } from './settlement-api.mjs';
import { verifyReceipt } from './receipt.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SAC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const DEMO_RECIPIENT = 'GDXH2TDPHTPJVN576K4NGSQVM7JLZM2R7CNAKLNL55KTFQJMLSRLPCGO';

// Local-only adapter. Identifiers are prefixed LOCAL so they can never
// be mistaken for Stellar channel IDs or transaction hashes, and no
// explorer link is ever generated for them.
export class LocalDemoAdapter {
  constructor() { this.channels = new Map(); this.byKey = new Map(); this.n = 0; }
  async fund({ terms, idempotencyKey }) {
    if (this.byKey.has(idempotencyKey)) return this.byKey.get(idempotencyKey);
    const channelId = `LOCAL-DEMO-CHANNEL-${++this.n}`;
    const txHash = `local-demo-fund-${this.n}`;
    this.channels.set(channelId, { balance: BigInt(terms.capUnits) });
    const out = { channelId, txHash };
    this.byKey.set(idempotencyKey, out);
    return out;
  }
  async close({ channelId, terms, amountUnits, idempotencyKey }) {
    if (this.byKey.has(idempotencyKey)) return this.byKey.get(idempotencyKey);
    const ch = this.channels.get(channelId);
    if (!ch || ch.balance === 0n) throw new Error('local demo channel already closed');
    ch.balance = 0n;
    const amount = BigInt(amountUnits);
    const out = { txHash: `local-demo-close-${++this.n}`,
      settlementUnits: String(amount),
      refundUnits: String(BigInt(terms.capUnits) - amount) };
    this.byKey.set(idempotencyKey, out);
    return out;
  }
  async reconcile() { return { status: 'confirmed' }; }
  async channelState(channelId) {
    return { balanceUnits: String(this.channels.get(channelId)?.balance ?? 0n) };
  }
  async findIntent(key) { const v = this.byKey.get(key); return v ? { ...v } : null; }
}

export function loadProof() {
  return JSON.parse(readFileSync(join(ROOT, 'gate4', 'proof-gate4.1-usdc.json'), 'utf8'));
}

export function proofView() {
  const proof = loadProof();
  const receipt = proof.settlement.receipt;
  const trustedIssuers = { [proof.issuer.keyId]:
    { issuerId: proof.issuer.issuerId, publicKey: proof.issuer.publicKey } };
  const verification = verifyReceipt(receipt, { trustedIssuers });
  const tampered = verifyReceipt({ ...receipt, settlementUnits: '50000000' }, { trustedIssuers });
  return {
    kind: 'actual-stellar-testnet-proof',
    network: proof.network,
    seededExecutor: proof.seededExecutor,
    syntheticDemoPhoto: proof.syntheticDemoPhoto,
    semantics: proof.semantics,
    channelId: proof.funding.channelId,
    fundTxHash: proof.funding.txHash,
    closeTxHash: proof.settlement.txHash,
    settlementUnits: proof.settlement.amountUnits,
    refundUnits: proof.settlement.refundUnits,
    verification: proof.verification,
    receipt,
    receiptVerification: verification,
    tamperedReceiptVerification: tampered,
    explorer: {
      channel: `https://stellar.expert/explorer/testnet/contract/${proof.funding.channelId}`,
      fundTx: `https://stellar.expert/explorer/testnet/tx/${proof.funding.txHash}`,
      closeTx: `https://stellar.expert/explorer/testnet/tx/${proof.settlement.txHash}`,
    },
  };
}

export function createDemoServer({ dir } = {}) {
  const workDir = dir ?? mkdtempSync(join(tmpdir(), 'pep-demo-'));
  const store = new TaskStore(join(workDir, 'tasks.db'));
  const agentKey = randomBytes(24).toString('base64url');
  const execKey = randomBytes(24).toString('base64url');
  store.registerPrincipal('agent-demo', 'agent', agentKey);
  store.registerPrincipal('executor-seeded-demo', 'executor', execKey);
  const evidence = new EvidenceStore(store, { dir: join(workDir, 'evidence-files') });
  const settlement = new SettlementStore(store, evidence, new LocalDemoAdapter());
  const taskApi = createTaskApiServer(store, evidence);
  const settlementApi = createSettlementApiServer(store, settlement);
  const html = readFileSync(join(ROOT, 'public', 'demo.html'), 'utf8');
  const logo = readFileSync(join(ROOT, 'public', 'logo.png'));

  const sendJson = (res, status, obj) => {
    const data = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
    res.end(data);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/demo.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/logo-v2.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': logo.length });
        return res.end(logo);
      }
      if (req.method === 'GET' && url.pathname === '/demo/bootstrap') {
        // Local demo credentials only, generated per run, never persisted
        // or usable anywhere else. Seeded executor is labelled as such.
        return sendJson(res, 200, {
          mode: 'local-demo',
          warning: 'Local demo only. Seeded executor, synthetic evidence, local channel adapter. No Stellar transaction is created and physical presence is never claimed.',
          agent: { principalId: 'agent-demo', apiKey: agentKey },
          executor: { principalId: 'executor-seeded-demo', apiKey: execKey, seeded: true },
          recipient: DEMO_RECIPIENT,
          currency: SAC,
          issuerTrusted: settlement.trustedIssuers(),
        });
      }
      if (req.method === 'GET' && url.pathname === '/demo/proof') {
        return sendJson(res, 200, proofView());
      }
      if (req.method === 'POST' && url.pathname === '/demo/verify-receipt') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const trustedIssuers = body.source === 'proof'
          ? { [loadProof().issuer.keyId]: { issuerId: loadProof().issuer.issuerId, publicKey: loadProof().issuer.publicKey } }
          : settlement.trustedIssuers();
        return sendJson(res, 200, verifyReceipt(body.receipt, { trustedIssuers }));
      }
      if (url.pathname.startsWith('/v1/')) {
        const isSettlement = /^\/(v1\/tasks\/[^/]+\/(fund|start|settle|close-refund|receipt)|v1\/evidence\/[^/]+\/operator-review)$/
          .test(url.pathname);
        const target = isSettlement ? settlementApi : taskApi;
        return target.emit('request', req, res);
      }
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'route not found' } });
    } catch (e) {
      return sendJson(res, 503, { error: { code: 'UNAVAILABLE', message: e.message } });
    }
  });
  server.demoContext = { store, evidence, settlement, workDir };
  return server;
}
