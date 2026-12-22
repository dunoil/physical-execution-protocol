// Gate 4 settlement REST API. Operator review requires authenticated
// operator credentials; agent/executor routes use Gate 2 principals.
import { createServer } from 'node:http';
import { TaskError } from './task.mjs';

async function body(req) {
  const chunks = []; let total = 0;
  for await (const c of req) { total += c.length; if (total > 65536) throw new TaskError('VALIDATION', 'body too large', 413); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new TaskError('VALIDATION', 'invalid JSON', 422); }
}
export function createSettlementApiServer(taskStore, settlement) {
  return createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const m = url.pathname.match(/^\/v1\/tasks\/([^/]+)\/(fund|start|settle|close-refund|receipt)$/);
      const review = url.pathname.match(/^\/v1\/evidence\/([^/]+)\/operator-review$/);
      if (review && req.method === 'POST') {
        const b = await body(req);
        const out = settlement.reviewNeedsReview(
          { operatorId: req.headers['x-operator-id'], apiKey: req.headers['x-operator-key'] },
          review[1], b.decision, b.reason);
        return send(200, out);
      }
      if (!m) return send(404, { error: 'NOT_FOUND' });
      const principal = taskStore.authenticate(req.headers['x-principal-id'], req.headers['x-api-key']);
      const [, taskId, action] = m;
      if (action === 'receipt' && req.method === 'GET') {
        const task = taskStore.getTaskRow(taskId);
        const party = (principal.role === 'agent' && principal.principalId === task.agentId)
          || (principal.role === 'executor' && principal.principalId === task.executorId);
        if (!party) return send(404, { error: 'NOT_FOUND' });
        return send(200, settlement.getReceipt(taskId));
      }
      if (req.method !== 'POST') return send(404, { error: 'NOT_FOUND' });
      const b = await body(req);
      const idempotencyKey = req.headers['idempotency-key'];
      if (action === 'fund') return send(200, await settlement.fundTask(principal, taskId, { idempotencyKey }));
      if (action === 'start') return send(200, settlement.startTask(principal, taskId, b.expectedVersion));
      if (action === 'settle') return send(200, await settlement.settle(principal, taskId, b.packageId,
        { allowanceAuthorizedUnits: b.allowanceAuthorizedUnits ?? '0', idempotencyKey }));
      if (action === 'close-refund') return send(200, await settlement.closeWithRefund(principal, taskId, { idempotencyKey }));
      return send(404, { error: 'NOT_FOUND' });
    } catch (e) {
      send(e.status ?? 500, { error: e.code ?? 'INTERNAL', message: e.message });
    }
  });
}
