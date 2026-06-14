/**
 * `solana-bastion/wallets`: plug-and-play wallet integration.
 *
 * Every Bastion send API takes a kit `TransactionSigner`, so wallet support means one thing:
 * turning a wallet into a kit signer. Three paths are covered:
 *
 * 1. **Wallet-standard, UI registry flow** (React apps): the official kit bridges from
 *    `@solana/wallet-account-signer` are re-exported as-is. If you already hold a
 *    `UiWalletAccount`, use {@link createSignerFromWalletAccount}.
 * 2. **Wallet-standard, raw wallet flow** (no UI registry): {@link signerFromWalletStandardAccount}
 *    bridges a raw wallet-standard `Wallet` + `WalletAccount` pair (e.g. straight from
 *    `getWallets()` of `@wallet-standard/app`, or any wallet object exposing the
 *    `solana:signTransaction` feature) into a kit `TransactionModifyingSigner`.
 * 3. **Legacy `@solana/wallet-adapter` adapters**: {@link signerFromWalletAdapter} wraps a
 *    legacy adapter. You inject your app's `VersionedTransaction` class so Bastion itself
 *    stays free of legacy `@solana/web3.js`.
 */
import {
  address,
  assertIsTransactionWithinSizeLimit,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type Transaction,
  type TransactionModifyingSigner,
  type TransactionWithinSizeLimit,
  type TransactionWithLifetime,
} from '@solana/kit';

export {
  createMessageSignerFromWalletAccount,
  createSignerFromWalletAccount,
  createTransactionSendingSignerFromWalletAccount,
  createTransactionSignerFromWalletAccount,
} from '@solana/wallet-account-signer';

import { BastionConfigError } from './errors';

const SIGN_TRANSACTION_FEATURE = 'solana:signTransaction';

/** Structural subset of a wallet-standard WalletAccount. */
export type WalletStandardAccountLike = Readonly<{
  address: string;
  features?: readonly string[];
}>;

/** Structural subset of a wallet-standard Wallet exposing `solana:signTransaction`. */
export type WalletStandardWalletLike = Readonly<{
  features: Readonly<
    Record<
      string,
      | unknown
      | Readonly<{
          signTransaction?: (
            ...inputs: readonly SignTransactionInput[]
          ) => Promise<readonly Readonly<{ signedTransaction: Uint8Array }>[]>;
        }>
    >
  >;
}>;

type SignTransactionInput = Readonly<{
  account: WalletStandardAccountLike;
  chain?: string;
  transaction: Uint8Array;
}>;

export type WalletStandardSignerOptions = Readonly<{
  /** Wallet-standard chain identifier passed to the wallet. Default 'solana:mainnet'. */
  chain?: 'solana:mainnet' | 'solana:devnet' | 'solana:testnet' | 'solana:localnet' | (string & {});
}>;

/**
 * Bridges a raw wallet-standard wallet + account into a kit `TransactionModifyingSigner`.
 *
 * The wallet signs the fully-compiled wire transaction; the bridge re-decodes the wallet's
 * bytes and preserves the original lifetime constraint, so the result plugs straight into
 * `bastion.sendTransaction(...)` and kit's own signing pipeline.
 *
 * @example
 * ```ts
 * import { getWallets } from '@wallet-standard/app';
 * const wallet = getWallets().get().find((w) => w.name === 'Phantom')!;
 * const account = wallet.accounts[0]!;
 * const signer = signerFromWalletStandardAccount(wallet, account, { chain: 'solana:devnet' });
 * await bastion.sendTransaction(instructions, { signer });
 * ```
 */
export function signerFromWalletStandardAccount(
  wallet: WalletStandardWalletLike,
  account: WalletStandardAccountLike,
  options: WalletStandardSignerOptions = {},
): TransactionModifyingSigner {
  const feature = wallet.features[SIGN_TRANSACTION_FEATURE] as
    | {
        signTransaction?: (
          ...inputs: readonly SignTransactionInput[]
        ) => Promise<readonly { signedTransaction: Uint8Array }[]>;
      }
    | undefined;
  const signTransaction = feature?.signTransaction;
  if (typeof signTransaction !== 'function') {
    throw new BastionConfigError(
      `This wallet does not expose the '${SIGN_TRANSACTION_FEATURE}' feature. ` +
        `Connect a wallet-standard wallet that supports transaction signing (Phantom, Solflare, Backpack...).`,
    );
  }
  const chain = options.chain ?? 'solana:mainnet';
  const signerAddress = address(account.address);
  const transactionEncoder = getTransactionEncoder();
  const transactionDecoder = getTransactionDecoder();

  return {
    address: signerAddress,
    async modifyAndSignTransactions(transactions, config) {
      config?.abortSignal?.throwIfAborted();
      const inputs: SignTransactionInput[] = transactions.map((transaction) => ({
        account,
        chain,
        transaction: new Uint8Array(transactionEncoder.encode(transaction)),
      }));
      const outputs = await signTransaction(...inputs);
      config?.abortSignal?.throwIfAborted();
      return outputs.map((output, index) => {
        const decoded = transactionDecoder.decode(output.signedTransaction);
        assertIsTransactionWithinSizeLimit(decoded);
        const original = transactions[index]!;
        // The wallet returns raw bytes; the lifetime constraint travels alongside, not inside.
        return {
          ...decoded,
          ...('lifetimeConstraint' in original
            ? { lifetimeConstraint: original.lifetimeConstraint }
            : {}),
        } as Transaction & TransactionWithinSizeLimit & TransactionWithLifetime;
      });
    },
  };
}

/** Structural subset of a legacy `@solana/wallet-adapter` signing adapter. */
export type LegacyWalletAdapterLike = Readonly<{
  publicKey: Readonly<{ toBase58(): string }> | null;
  signTransaction<T>(transaction: T): Promise<T>;
}>;

/** The legacy `VersionedTransaction` class, injected by the caller from their own web3.js. */
export type LegacyVersionedTransactionClass = Readonly<{
  deserialize(bytes: Uint8Array): { serialize(): Uint8Array };
}>;

/**
 * Bridges a legacy `@solana/wallet-adapter` adapter (Phantom, Solflare, etc. via
 * `@solana/wallet-adapter-react`'s `useWallet()`) into a kit `TransactionModifyingSigner`.
 *
 * Pass your app's `VersionedTransaction` class from `@solana/web3.js` (which you already have
 * if you use wallet-adapter); Bastion does not depend on legacy web3.js itself.
 *
 * @example
 * ```ts
 * import { VersionedTransaction } from '@solana/web3.js';
 * const { wallet } = useWallet();
 * const signer = signerFromWalletAdapter(wallet.adapter, VersionedTransaction);
 * ```
 */
export function signerFromWalletAdapter(
  adapter: LegacyWalletAdapterLike,
  VersionedTransaction: LegacyVersionedTransactionClass,
): TransactionModifyingSigner {
  if (!adapter.publicKey) {
    throw new BastionConfigError(
      'Wallet adapter has no publicKey. Connect the wallet before creating a signer.',
    );
  }
  const signerAddress: Address = address(adapter.publicKey.toBase58());
  const transactionEncoder = getTransactionEncoder();
  const transactionDecoder = getTransactionDecoder();

  return {
    address: signerAddress,
    async modifyAndSignTransactions(transactions, config) {
      const signed: (Transaction & TransactionWithinSizeLimit & TransactionWithLifetime)[] = [];
      // Legacy adapters sign sequentially; many wallets reject parallel prompts.
      for (const transaction of transactions) {
        config?.abortSignal?.throwIfAborted();
        const legacy = VersionedTransaction.deserialize(
          new Uint8Array(transactionEncoder.encode(transaction)),
        );
        const legacySigned = await adapter.signTransaction(legacy);
        const decoded = transactionDecoder.decode(legacySigned.serialize());
        assertIsTransactionWithinSizeLimit(decoded);
        signed.push({
          ...decoded,
          ...('lifetimeConstraint' in transaction
            ? { lifetimeConstraint: transaction.lifetimeConstraint }
            : {}),
        } as Transaction & TransactionWithinSizeLimit & TransactionWithLifetime);
      }
      config?.abortSignal?.throwIfAborted();
      return signed;
    },
  };
}
