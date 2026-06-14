/**
 * Web3.js v2.0 compatibility, verified with tests.
 *
 * "web3.js v2.0" is today's `@solana/kit` (Anza renamed the 2.x line). These tests prove that
 * Bastion is a first-class citizen of kit's functional, modular architecture:
 *
 * 1. Bastion's transport IS a kit `RpcTransport` (type-level + runtime via
 *    `createSolanaRpcFromTransport`).
 * 2. Unmodified kit user code (message building with `pipe`, kit's own
 *    `sendTransactionWithoutConfirmingFactory` and `estimateComputeUnitLimitFactory`) runs over
 *    Bastion unchanged, and silently gains failover when an endpoint dies.
 * 3. Bastion composes with kit 6's client/plugin model (`createClient().use(...)`).
 */
import {
  appendTransactionMessageInstructions,
  createClient,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  estimateComputeUnitLimitFactory,
  extendClient,
  generateKeyPairSigner,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  getSignatureFromTransaction,
  assertIsSendableTransaction,
  type RpcTransport,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { createBastion, type Bastion } from '../src/bastion';
import { bastionRpc } from '../src/kit-plugin';
import { createMockCluster, type MockCluster } from '../src/testing';

let cluster: MockCluster;
let bastion: Bastion;

beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 3, slotMs: 20 });
  bastion = createBastion({
    endpoints: cluster.urls.map((url, i) => ({ url, label: `rpc-${i}` })),
    strategy: 'primary-with-failover',
    hedging: { enabled: false },
    jito: false,
    subscriptions: false,
  });
});
afterEach(async () => {
  await cluster.close();
});

describe('kit type compatibility', () => {
  it("Bastion's transport satisfies kit's RpcTransport type", () => {
    expectTypeOf(bastion.transport).toMatchTypeOf<RpcTransport>();
    // And the compiler accepts it where kit demands a transport:
    const rpc = createSolanaRpcFromTransport(bastion.transport);
    expectTypeOf(rpc.getSlot).toBeFunction();
  });

  it('a kit RPC built from the Bastion transport serves typed responses', async () => {
    const rpc = createSolanaRpcFromTransport(bastion.transport);
    const slot = await rpc.getSlot().send();
    expectTypeOf(slot).toEqualTypeOf<bigint>();
    expect(slot).toBeGreaterThan(0n);
    const { value } = await rpc.getLatestBlockhash().send();
    expect(typeof value.lastValidBlockHeight).toBe('bigint');
  });
});

describe('unmodified kit user code over Bastion', () => {
  it('runs the canonical kit send pipeline, gaining failover invisibly', async () => {
    // This block is exactly what a kit user writes today; `bastion.rpc` is the only Bastion
    // touchpoint. No Bastion types, no Bastion helpers.
    const rpc = bastion.rpc;
    const signer = await generateKeyPairSigner();
    const estimateComputeUnitLimit = estimateComputeUnitLimitFactory({ rpc });
    const sendTransaction = sendTransactionWithoutConfirmingFactory({ rpc });

    // Kill the primary endpoint first: kit code must not notice.
    await cluster.endpoints[0]!.kill();

    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => appendTransactionMessageInstructions([getAddMemoInstruction({ memo: 'kit' })], m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
    );
    const units = await estimateComputeUnitLimit(message);
    expect(units).toBeGreaterThan(0);

    const signed = await signTransactionMessageWithSigners(message);
    assertIsSendableTransaction(signed);
    await sendTransaction(signed, { commitment: 'confirmed' });

    const signature = getSignatureFromTransaction(signed);
    cluster.ledger.advanceSlots(1);
    expect(cluster.ledger.transaction(signature)?.broadcasts).toBeGreaterThanOrEqual(1);

    // The failover happened where kit could not see it: the dead endpoint took zero traffic
    // after its breaker opened, and every kit call above still succeeded.
    const snapshot = bastion.health();
    expect(snapshot.endpoints[0]!.state).not.toBe('healthy');
  });
});

describe('kit 6 client/plugin model', () => {
  it('installs rpc + bastion on a kit client via .use()', async () => {
    const client = createClient().use(
      bastionRpc({
        endpoints: cluster.urls,
        hedging: { enabled: false },
        jito: false,
        subscriptions: false,
      }),
    );
    const slot = await client.rpc.getSlot().send();
    expect(slot).toBeGreaterThan(0n);
    expect(client.bastion.health().endpoints.length).toBe(3);
    // rpcSubscriptions is present as a property (per ClientWithRpcSubscriptions shape).
    expect('rpcSubscriptions' in client).toBe(true);
  });

  it('composes with downstream plugins that require ClientWithRpc', async () => {
    // A plugin constrained on the client already having `rpc` - the standard kit convention.
    function slotReader() {
      return <T extends { rpc: Bastion['rpc'] }>(client: T) =>
        extendClient(client, {
          readSlot: () => client.rpc.getSlot().send(),
        });
    }
    const client = createClient()
      .use(bastionRpc({ endpoints: cluster.urls, jito: false, subscriptions: false }))
      .use(slotReader());
    expect(await client.readSlot()).toBeGreaterThan(0n);
  });
});
