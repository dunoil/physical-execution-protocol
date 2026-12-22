// Real Stellar Testnet channel adapter for Gate 4. Uses the protected
// Gate 1 CommitmentStore (lib/payment.mjs, unmodified) for cumulative
// commitment authorization. Signer separation: funder deploys, the
// commitment key signs cumulative amounts, recipient is fee payer on
// close. Executor never holds the commitment key.
import './proxy.mjs';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Address, Asset, Contract, Keypair, Networks, Operation, StrKey,
  TransactionBuilder, hash, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { close, getChannelState } from '@stellar/mpp/channel/server';
import { CommitmentStore, horizonUsdcBalance } from './payment.mjs';

export const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const TOKEN_SAC = new Asset('USDC', ISSUER).contractId(Networks.TESTNET);
export const HORIZON = 'https://horizon-testnet.stellar.org';
const RPC_URL = 'https://soroban-testnet.stellar.org';
const WASM_PATH = new URL('../tools/one-way-channel/target/wasm32v1-none/release/channel.wasm', import.meta.url).pathname;


// Deterministic task-bound deployment identity (Gate 4.1 P1-A).
// Salt binds task id, task hash and every material payment term, so a
// different task or altered terms derive a different channel. The
// contract ID is derived before submission via the CAP-46 preimage
// (verified against RPC simulation 22 Dec 2026: derived ID matched the
// simulated createCustomContract return value exactly), persisted with
// the funding intent, and checked on chain during recovery. Salt alone
// is not the recovery mechanism: recovery queries ledger state for the
// expected contract ID and searches Horizon operations for the deploy
// transaction by salt/channel before any retry. A retry with the same
// salt can never create a second channel: if the first deploy landed,
// the second create fails on chain and transfers nothing.
export function deriveChannelSalt({ taskId, taskHash, terms }) {
  return createHash('sha256').update(['gate4.1-channel-v1', taskId, taskHash,
    terms.recipient, terms.currency, terms.baseUnits, terms.allowanceSubcapUnits,
    terms.capUnits].join('|')).digest();
}
export function deriveContractId(deployerPublicKey, salt) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(Networks.TESTNET)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployerPublicKey).toScAddress(), salt })),
    }));
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

export class StellarChannelAdapter {
  constructor({ keys, commitmentDbPath }) {
    this.funder = Keypair.fromSecret(keys.buyer);
    this.recipientKey = Keypair.fromSecret(keys.expert);
    this.commitmentKey = Keypair.fromSecret(keys.commitment);
    this.server = new rpc.Server(RPC_URL);
    this.commitments = new CommitmentStore(commitmentDbPath);
  }
  balances() {
    return Promise.all([
      horizonUsdcBalance({ horizonUrl: HORIZON, publicKey: this.funder.publicKey(), issuer: ISSUER }),
      horizonUsdcBalance({ horizonUrl: HORIZON, publicKey: this.recipientKey.publicKey(), issuer: ISSUER }),
    ]).then(([funderUsdc, recipientUsdc]) => ({ funderUsdc, recipientUsdc }));
  }
  async #submit(tx, signer) {
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error('send error');
    let result = await this.server.getTransaction(sent.hash);
    for (let i = 0; i < 30 && result.status === 'NOT_FOUND'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      result = await this.server.getTransaction(sent.hash);
    }
    if (result.status !== 'SUCCESS') throw new Error(`tx failed ${result.status}`);
    return { hash: sent.hash, returnValue: result.returnValue };
  }
  async #build(source, operation) {
    const account = await this.server.getAccount(source.publicKey());
    return new TransactionBuilder(account, { fee: '1000000', networkPassphrase: Networks.TESTNET })
      .addOperation(operation).setTimeout(120).build();
  }
  planFunding({ taskId, taskHash, terms }) {
    const salt = deriveChannelSalt({ taskId, taskHash, terms });
    return { saltHex: salt.toString('hex'),
      channelId: deriveContractId(this.funder.publicKey(), salt) };
  }
  async channelExists(channelId) {
    const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: new Address(channelId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }));
    const res = await this.server.getLedgerEntries(key); // throws on RPC failure: fail closed
    return (res.entries?.length ?? 0) > 0;
  }
  // Find the original deploy transaction on Horizon by salt and by the
  // asset transfer into the expected channel. Returns hash or null.
  async findDeployTx(channelId, saltHex) {
    const saltDecimal = BigInt('0x' + saltHex).toString();
    let url = `${HORIZON}/accounts/${this.funder.publicKey()}/operations?order=desc&limit=200`;
    for (let page = 0; page < 5 && url; page++) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Horizon HTTP ${r.status}`);
      const j = await r.json();
      for (const op of j._embedded.records) {
        const toChannel = (op.asset_balance_changes ?? []).some((c) => c.to === channelId);
        if (op.type === 'invoke_host_function' && toChannel
            && (op.salt === saltDecimal || op.salt === undefined))
          return op.transaction_hash;
      }
      url = j._links?.next?.href ?? null;
      if ((j._embedded.records?.length ?? 0) === 0) break;
    }
    return null;
  }
  // Recovery probe: never deploys. Throws on RPC/Horizon uncertainty so
  // callers fail closed as UNKNOWN instead of blind-redeploying.
  async recoverFunding({ channelId, saltHex, terms }) {
    if (!(await this.channelExists(channelId))) return { exists: false };
    const state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
    const txHash = await this.findDeployTx(channelId, saltHex);
    return { exists: true, channelId, txHash,
      balanceUnits: String(state.balance),
      balanceMatchesCap: state.balance === BigInt(terms.capUnits) };
  }
  async fund({ taskId, taskHash, terms, saltHex, expectedChannelId }) {
    const cap = BigInt(terms.capUnits);
    const salt = saltHex ? Buffer.from(saltHex, 'hex')
      : deriveChannelSalt({ taskId, taskHash, terms });
    const expected = expectedChannelId
      ?? deriveContractId(this.funder.publicKey(), salt);
    // Idempotent redeploy guard: original channel already on chain.
    const prior = await this.recoverFunding({ channelId: expected, saltHex: salt.toString('hex'), terms });
    if (prior.exists) {
      if (!prior.balanceMatchesCap)
        throw new Error('existing deterministic channel balance != cap; failing closed');
      return { channelId: expected, txHash: prior.txHash, recovered: true };
    }
    const upload = await this.#submit(await this.#build(this.funder,
      Operation.uploadContractWasm({ wasm: readFileSync(WASM_PATH) })), this.funder);
    const deploy = await this.#submit(await this.#build(this.funder, Operation.createCustomContract({
      address: new Address(this.funder.publicKey()), wasmHash: scValToNative(upload.returnValue),
      salt,
      constructorArgs: [new Address(TOKEN_SAC).toScVal(), new Address(this.funder.publicKey()).toScVal(),
        xdr.ScVal.scvBytes(this.commitmentKey.rawPublicKey()), new Address(terms.recipient).toScVal(),
        nativeToScVal(cap, { type: 'i128' }), nativeToScVal(100, { type: 'u32' })],
    })), this.funder);
    const channelId = scValToNative(deploy.returnValue).toString();
    if (channelId !== expected)
      throw new Error(`deployed channel ${channelId} != deterministic expected ${expected}`);
    const state = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
    if (state.balance !== cap) throw new Error('channel balance != cap after funding');
    return { channelId, txHash: deploy.hash, uploadTxHash: upload.hash };
  }
  async close({ channelId, taskHash, terms, amountUnits, idempotencyKey }) {
    const amount = BigInt(amountUnits);
    this.commitments.registerChannel({ channelId, taskHash, terms });
    if (amount > 0n) {
      const auth = this.commitments.authorize({ channelId, taskHash, terms, cumulativeUnits: amount,
        idempotencyKey: `gate4-${idempotencyKey}`, signerRole: 'commitment',
        signerPublicKey: this.commitmentKey.publicKey(),
        commitmentPublicKey: this.commitmentKey.publicKey(), allowlist: [channelId] });
      const sig = this.commitmentKey.sign(Buffer.from(auth.bindingHash, 'hex'));
      this.commitments.recordSignature(`gate4-${idempotencyKey}`, sig.toString('base64'));
    }
    const contract = new Contract(channelId);
    const simTx = new TransactionBuilder(await this.server.getAccount(this.recipientKey.publicKey()),
      { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(contract.call('prepare_commitment', nativeToScVal(amount, { type: 'i128' })))
      .setTimeout(30).build();
    const sim = await this.server.simulateTransaction(simTx);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('prepare_commitment simulation failed');
    const signature = this.commitmentKey.sign(Buffer.from(scValToNative(sim.result.retval)));
    const txHash = await close({ channel: channelId, amount, signature,
      feePayer: { envelopeSigner: this.recipientKey }, network: 'stellar:testnet' });
    this.commitments.recordSubmission(txHash, 'close', channelId);
    this.commitments.markSettled(channelId);
    return { txHash, settlementUnits: String(amount),
      refundUnits: String(BigInt(terms.capUnits) - amount) };
  }
  async reconcile(txHash) {
    const r = await fetch(`${HORIZON}/transactions/${txHash}`);
    if (r.status === 404) return { status: 'pending' };
    if (!r.ok) throw new Error(`Horizon HTTP ${r.status}`);
    const tx = await r.json();
    return { status: tx.successful ? 'confirmed' : 'failed' };
  }
  async channelState(channelId) {
    const s = await getChannelState({ channel: channelId, network: 'stellar:testnet' });
    return { balanceUnits: String(s.balance) };
  }
  async findIntent(key, kind, context) {
    if (kind !== 'FUND' || !context?.channelId) return null;
    const found = await this.recoverFunding(context);
    return found.exists && found.balanceMatchesCap
      ? { channelId: found.channelId, txHash: found.txHash } : null;
  }
}
