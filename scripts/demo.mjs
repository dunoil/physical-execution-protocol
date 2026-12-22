// Gate 5 demo entrypoint: npm run demo
// Local only. No Stellar transaction is created.
import { createDemoServer } from '../lib/demo-server.mjs';
const port = Number(process.env.PORT ?? 4173);
const server = createDemoServer();
server.listen(port, '127.0.0.1', () => {
  console.log(`Physical Execution Protocol local demo: http://127.0.0.1:${port}/`);
  console.log('Seeded executor, synthetic evidence, local channel adapter.');
  console.log('Actual Stellar Testnet proof is shown read-only in the page.');
});
