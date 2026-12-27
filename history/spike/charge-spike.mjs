// MinuteMint fallback spike, A-lite: per-minute session paid with MPP charge
// per tick instead of a payment channel. Stellar testnet only, XLM SAC for
// the same Friendbot reason as the channel spike.
import '../lib/proxy.mjs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { Mppx as ServerMppx, Store, stellar as serverStellar } from '@stellar/mpp/charge/server';
import { Mppx as ClientMppx, stellar as clientStellar } from '@stellar/mpp/charge/client';
import { XLM_SAC_TESTNET } from '@stellar/mpp';

const buyer = Keypair.random();
const expert = Keypair.random();
for (const kp of [buyer, expert]) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`Friendbot failed: ${res.status}`);
}
console.log('Buyer:', buyer.publicKey());
console.log('Expert:', expert.publicKey());

const mppx = ServerMppx.create({
  secretKey: randomBytes(32).toString('hex'),
  methods: [serverStellar.charge({
    recipient: expert.publicKey(),
    currency: XLM_SAC_TESTNET,
    network: 'stellar:testnet',
    store: Store.memory(),
  })],
});
const httpServer = createServer(async (req, res) => {
  const webReq = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: new Headers(req.headers) });
  const result = await mppx.charge({ amount: '0.8', description: 'One minute of expert time' })(webReq);
  if (result.status === 402) {
    res.writeHead(result.challenge.status, Object.fromEntries(result.challenge.headers));
    res.end(await result.challenge.text());
    return;
  }
  const receipt = result.withReceipt(Response.json({ minute: 'paid', at: new Date().toISOString() }));
  res.writeHead(receipt.status, Object.fromEntries(receipt.headers));
  res.end(await receipt.text());
});
await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
const port = httpServer.address().port;

const proof = { network: 'testnet', mode: 'charge per tick', buyer: buyer.publicKey(), expert: expert.publicKey(), ticks: [] };
ClientMppx.create({
  methods: [clientStellar.charge({
    keypair: buyer,
    onProgress(event) {
      if (event.type === 'paid') console.log('  tick paid on chain:', event.hash);
    },
  })],
});
for (let i = 1; i <= 2; i++) {
  const res = await fetch(`http://127.0.0.1:${port}/minute`);
  const body = await res.json();
  console.log(`Minute ${i}: HTTP ${res.status}`, body);
  console.log('  receipt header:', res.headers.get('payment-receipt'));
  if (res.status !== 200) throw new Error(`Charge tick ${i} failed`);
  proof.ticks.push({ minute: i, receipt: res.headers.get('payment-receipt') });
}
httpServer.close();
writeFileSync(new URL('./proof-charge.json', import.meta.url), JSON.stringify(proof, null, 2));
console.log('CHARGE SPIKE OK');
