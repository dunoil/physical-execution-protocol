// Gate 2 agent/executor REST API over lib/task.mjs. No Gate 3 routes:
// evidence, verification, and settlement states are unreachable here.
import { createServer } from 'node:http';
import { TaskError, taskView } from './task.mjs';
import { handleEvidenceRoute } from './evidence-api.mjs';

const MAX_BODY = 64 * 1024;

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new TaskError('VALIDATION', 'body too large', 413); chunks.push(c); }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new TaskError('VALIDATION', 'body must be valid JSON', 422); }
}

function strictBody(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    throw new TaskError('VALIDATION', 'body must be an object', 422);
  for (const k of Object.keys(body)) if (!allowed.includes(k))
    throw new TaskError('VALIDATION', `unknown field ${k}`, 422);
}

export function createTaskApiServer(store, evidenceStore = null) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      // Every route requires authentication. Fail closed.
      const principal = store.authenticate(req.headers['x-principal-id'], req.headers['x-api-key']);
      if (evidenceStore && await handleEvidenceRoute(req, res, principal, url, evidenceStore)) return;

      if (req.method === 'POST' && path === '/v1/tasks') {
        const body = await readJson(req);
        const { task, idempotentReplay } = store.createTask(principal, body, req.headers['idempotency-key']);
        return send(res, idempotentReplay ? 200 : 201, { task: taskView(task, principal), idempotentReplay });
      }
      if (req.method === 'GET' && path === '/v1/tasks') {
        const state = url.searchParams.get('state') ?? undefined;
        const tasks = store.listTasks(principal, { state });
        return send(res, 200, { tasks: tasks.map((t) => taskView(t, principal)) });
      }
      const m = path.match(/^\/v1\/tasks\/([0-9a-f-]{36})(\/transitions|\/payment-terms|\/audit)?$/);
      if (m) {
        const [, taskId, sub] = m;
        if (req.method === 'GET' && !sub) {
          return send(res, 200, { task: taskView(store.getTaskRow(taskId), principal) });
        }
        if (req.method === 'GET' && sub === '/audit') {
          const task = store.getTaskRow(taskId);
          const party = (principal.role === 'agent' && principal.principalId === task.agentId)
            || (principal.role === 'executor' && principal.principalId === task.executorId);
          if (!party) throw new TaskError('NOT_FOUND', 'task not found', 404); // uniform 404
          return send(res, 200, { audit: store.auditFor(taskId), chain: store.verifyAuditChain() });
        }
        if (req.method === 'POST' && sub === '/transitions') {
          const body = await readJson(req);
          strictBody(body, ['to', 'expectedVersion', 'reason']);
          const task = store.transition(principal, taskId, body.to,
            { expectedVersion: body.expectedVersion, reason: body.reason ?? '' });
          return send(res, 200, { task: taskView(task, principal) });
        }
        if (req.method === 'PATCH' && sub === '/payment-terms') {
          await readJson(req);
          store.modifyPaymentTerms(principal, taskId, null); // always throws
        }
      }
      throw new TaskError('NOT_FOUND', 'route not found', 404);
    } catch (e) {
      if (e instanceof TaskError) return send(res, e.status, { error: { code: e.code, message: e.message } });
      return send(res, 503, { error: { code: 'FAIL_CLOSED', message: 'request cannot be processed safely' } });
    }
  });
}
