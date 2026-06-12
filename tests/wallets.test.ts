/**
 * Wallet bridge tests: a mock wallet-standard wallet and a mock legacy wallet-adapter, both
 * backed by REAL Ed25519 keypairs that actually sign the wire bytes, driven end-to-end through
 * `bastion.sendTransaction` against the mock cluster.
 */
import {
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  type KeyPairSigner,
  type Transaction,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBastion } from '../src/bastion';
import { BastionConfigError } from '../src/errors';
import { createMockCluster, type MockCluster } from '../src/testing';
import {
  signerFromWalletAdapter,
  signerFromWalletStandardAccount,
  type LegacyVersionedTransactionClass,
  type WalletStandardWalletLike,
} from '../src/wallets';

let cluster: MockCluster;
beforeEach(async () => {
  cluster = await createMockCluster({ endpointCount: 2, slotMs: 20 });
});
afterEach(async () => {
  await cluster.close();
});

function buildBastion() {
  return createBastion({
    endpoints: cluster.urls,
    strategy: 'primary-with-failover',
    hedging: { enabled: false },
    jito: false,
    subscriptions: false,
  });
}

/** A wallet-standard-shaped wallet that REALLY signs with a kit keypair. */
function mockWalletStandardWallet(keypair: KeyPairSigner): WalletStandardWalletLike & {
  signCalls: number;
} {
  const encoder = getTransactionEncoder();
  const decoder = getTransactionDecoder();
  const wallet = {
    signCalls: 0,
    features: {
      'solana:signTransaction': {
        version: '1.0.0',
        async signTransaction(
          ...inputs: readonly { transaction: Uint8Array }[]
        ): Promise<readonly { signedTransaction: Uint8Array }[]> {
          wallet.signCalls += 1;
          const outputs = [];
          for (const input of inputs) {
            const transaction = decoder.decode(
              input.transaction,
            ) as Parameters<KeyPairSigner['signTransactions']>[0][number];
            const [signatures] = await keypair.signTransactions([transaction]);
            const signed: Transaction = {
              ...transaction,
              signatures: { ...transaction.signatures, ...signatures },
            };
            outputs.push({ signedTransaction: new Uint8Array(encoder.encode(signed)) });
          }
          return outputs;
        },
      },
    },
  };
  return wallet;
}

describe('signerFromWalletStandardAccount', () => {
  it('sends a transaction end-to-end through Bastion with a wallet-standard wallet', async () => {
    const keypair = await generateKeyPairSigner();
    const wallet = mockWalletStandardWallet(keypair);
    const signer = signerFromWalletStandardAccount(
      wallet,
      { address: keypair.address },
      { chain: 'solana:devnet' },
    );
    expect(signer.address).toBe(keypair.address);

    const bastion = buildBastion();
    const result = await bastion.sendTransaction([getAddMemoInstruction({ memo: 'via wallet' })], {
      signer,
      pollIntervalMs: 25,
      rebroadcastIntervalMs: 60,
    });
    expect(result.slot).toBeGreaterThan(0n);
    expect(wallet.signCalls).toBe(1);
    expect(cluster.ledger.transaction(result.signature)?.landedAtSlot).toBeDefined();
  });

  it('rejects wallets without the signTransaction feature', async () => {
    const keypair = await generateKeyPairSigner();
    expect(() =>
      signerFromWalletStandardAccount({ features: {} }, { address: keypair.address }),
    ).toThrow(BastionConfigError);
  });

  it('honors an aborted signal before prompting the wallet', async () => {
    const keypair = await generateKeyPairSigner();
    const wallet = mockWalletStandardWallet(keypair);
    const signer = signerFromWalletStandardAccount(wallet, { address: keypair.address });
    const controller = new AbortController();
    controller.abort();
    await expect(
      signer.modifyAndSignTransactions([], { abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(wallet.signCalls).toBe(0);
  });
});

describe('signerFromWalletAdapter (legacy)', () => {
  /** Minimal stand-in for web3.js VersionedTransaction: carries bytes opaquely. */
  class FakeVersionedTransaction {
    constructor(public bytes: Uint8Array) {}
    static deserialize(bytes: Uint8Array): FakeVersionedTransaction {
      return new FakeVersionedTransaction(bytes);
    }
    serialize(): Uint8Array {
      return this.bytes;
    }
  }

  function mockLegacyAdapter(keypair: KeyPairSigner) {
    const encoder = getTransactionEncoder();
    const decoder = getTransactionDecoder();
    return {
      signCalls: 0,
      publicKey: { toBase58: () => keypair.address as string },
      async signTransaction<T>(transaction: T): Promise<T> {
        this.signCalls += 1;
        const fake = transaction as unknown as FakeVersionedTransaction;
        const decoded = decoder.decode(
          fake.bytes,
        ) as Parameters<KeyPairSigner['signTransactions']>[0][number];
        const [signatures] = await keypair.signTransactions([decoded]);
        const signed: Transaction = {
          ...decoded,
          signatures: { ...decoded.signatures, ...signatures },
        };
        return new FakeVersionedTransaction(
          new Uint8Array(encoder.encode(signed)),
        ) as unknown as T;
      },
    };
  }

  it('sends a transaction end-to-end through Bastion with a legacy adapter', async () => {
    const keypair = await generateKeyPairSigner();
    const adapter = mockLegacyAdapter(keypair);
    const signer = signerFromWalletAdapter(
      adapter,
      FakeVersionedTransaction as unknown as LegacyVersionedTransactionClass,
    );
    const bastion = buildBastion();
    const result = await bastion.sendTransaction(
      [getAddMemoInstruction({ memo: 'via legacy adapter' })],
      { signer, pollIntervalMs: 25, rebroadcastIntervalMs: 60 },
    );
    expect(result.slot).toBeGreaterThan(0n);
    expect(adapter.signCalls).toBe(1);
  });

  it('requires a connected wallet (publicKey present)', () => {
    expect(() =>
      signerFromWalletAdapter(
        { publicKey: null, signTransaction: async (t) => t },
        FakeVersionedTransaction as unknown as LegacyVersionedTransactionClass,
      ),
    ).toThrow(BastionConfigError);
  });
});
