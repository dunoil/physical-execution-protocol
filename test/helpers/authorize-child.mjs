import { CommitmentStore } from '../../lib/payment.mjs';
const [dbPath, amount, key] = process.argv.slice(2);
const store = new CommitmentStore(dbPath);
const terms = { baseUnits: '32000000', allowanceSubcapUnits: '8000000', allowanceAuthorizedUnits: '8000000', capUnits: '50000000', recipient: 'GRECIPIENT', currency: 'USDC' };
try {
  const r = store.authorize({ channelId: 'CCHAN', taskHash: 'taskhash1', terms, cumulativeUnits: amount, idempotencyKey: key, signerRole: 'commitment', signerPublicKey: 'GCOMMIT', commitmentPublicKey: 'GCOMMIT', allowlist: ['CCHAN'] });
  console.log(JSON.stringify({ ok: true, ...r }));
} catch (e) { console.log(JSON.stringify({ ok: false, code: e.code })); }
store.close();
