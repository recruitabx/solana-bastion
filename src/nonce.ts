/**
 * Durable nonce support - the gold standard for transaction reliability on Solana.
 *
 * A blockhash-based transaction expires in ~60-90 seconds: once the network's block height
 * passes `lastValidBlockHeight`, it can never land, and your only recourse is to rebuild and
 * re-sign (a different transaction, with double-send risk). During congestion - exactly when
 * reliability matters most - that window routinely expires before the transaction lands.
 *
 * A durable nonce removes the clock entirely. The transaction stays valid until the on-chain
 * nonce value advances, which (for a nonce only your fee payer can authorize) happens precisely
 * when *your* transaction lands. So Bastion can rebroadcast the identical signed bytes for
 * minutes or hours, and exactly one copy ever lands - guaranteed by the protocol, not by timing
 * luck. This is the gap most resilience layers never close.
 *
 * This module provides the one piece the kit primitives don't: reading the current nonce value
 * out of a nonce account. The rest (`setTransactionMessageLifetimeUsingDurableNonce`) is
 * re-exported from kit. The conductor wires them together; see `src/conductor.ts`.
 */
import { getBase58Decoder, getBase64Encoder, type Address } from '@solana/kit';

import { BastionConfigError } from './errors';

export {
  assertIsTransactionMessageWithDurableNonceLifetime,
  isTransactionMessageWithDurableNonceLifetime,
  setTransactionMessageLifetimeUsingDurableNonce,
  type Nonce,
} from '@solana/kit';

/**
 * The System program nonce account layout (current version):
 * `version: u32 | state: u32 | authority: Pubkey(32) | durableNonce: Hash(32) | feeCalculator: u64`.
 * The durable nonce we need lives at byte offset 40, length 32.
 */
const NONCE_VALUE_OFFSET = 40;
const NONCE_VALUE_LENGTH = 32;
const NONCE_ACCOUNT_MIN_LENGTH = NONCE_VALUE_OFFSET + NONCE_VALUE_LENGTH;

/** The minimal RPC surface needed to read a nonce account. Bastion's kit RPC satisfies it. */
export type NonceAccountRpc = Readonly<{
  getAccountInfo(
    address: Address,
    config: Readonly<{ encoding: 'base64' }>,
  ): {
    send(options?: { abortSignal?: AbortSignal }): Promise<
      Readonly<{
        value: Readonly<{ data: readonly [string, 'base64'] }> | null;
      }>
    >;
  };
}>;

/**
 * Reads the current durable nonce value from a nonce account. Pass the result to
 * {@link setTransactionMessageLifetimeUsingDurableNonce} (or use the conductor's `durableNonce`
 * option, which does this for you).
 *
 * @example
 * ```ts
 * const nonce = await fetchDurableNonce(bastion.rpc, nonceAccountAddress);
 * const message = setTransactionMessageLifetimeUsingDurableNonce(
 *   { nonce, nonceAccountAddress, nonceAuthorityAddress: payer.address },
 *   baseMessage,
 * );
 * ```
 */
export async function fetchDurableNonce(
  rpc: NonceAccountRpc,
  nonceAccountAddress: Address,
  options: Readonly<{ abortSignal?: AbortSignal }> = {},
): Promise<string> {
  const { value } = await rpc
    .getAccountInfo(nonceAccountAddress, { encoding: 'base64' })
    .send(options.abortSignal ? { abortSignal: options.abortSignal } : undefined);
  if (!value) {
    throw new BastionConfigError(
      `Nonce account ${nonceAccountAddress} does not exist. Create it once with ` +
        `\`solana create-nonce-account\` (or the System program) before using durable nonces.`,
    );
  }
  const bytes = new Uint8Array(getBase64Encoder().encode(value.data[0]));
  if (bytes.length < NONCE_ACCOUNT_MIN_LENGTH) {
    throw new BastionConfigError(
      `Account ${nonceAccountAddress} is not a nonce account (got ${bytes.length} bytes, ` +
        `expected >= ${NONCE_ACCOUNT_MIN_LENGTH}).`,
    );
  }
  const nonceBytes = bytes.subarray(NONCE_VALUE_OFFSET, NONCE_VALUE_OFFSET + NONCE_VALUE_LENGTH);
  return getBase58Decoder().decode(nonceBytes);
}
