/**
 * The transaction conductor: Bastion's managed send pipeline.
 *
 * build -> estimate compute units (simulation) -> price (fee oracle, clamped and budgeted) ->
 * blockhash lifetime -> sign -> route (RPC pool or Jito block engine, with policy-driven
 * fallback) -> confirm (polling + optional WS acceleration, with same-signature rebroadcast)
 * -> typed result or typed failure. Every stage emits events for observability.
 */
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  estimateComputeUnitLimitFactory,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isWritableRole,
  pipe,
  prependTransactionMessageInstructions,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  address,
  assertIsSendableTransaction,
  type Address,
  type Commitment,
  type Instruction,
  type Signature,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type TransactionSigner,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { getTransferSolInstruction } from '@solana-program/system';

import type { EventBus } from './events';
import {
  BastionConfigError,
  MevProtectionUnavailableError,
  TransactionExpiredError,
} from './errors';
import {
  capPriceToLamportBudget,
  clampMicroLamports,
  type FeeOracle,
  type PriorityLevel,
} from './fees';
import { JITO_MIN_TIP_LAMPORTS, type JitoSender } from './jito';
import { watchConfirmation, type ConfirmationRpc } from './confirm';
import {
  fetchDurableNonce,
  setTransactionMessageLifetimeUsingDurableNonce,
  type NonceAccountRpc,
} from './nonce';

export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;

/**
 * Adding a read-only account whose address starts with `jitodontfront` forces the transaction
 * to index 0 of any Jito bundle, preventing sandwich attacks (see the Solana cookbook, "How to
 * Protect Transactions from MEV with Jito"). This is the canonical such address.
 */
export const JITO_DONT_FRONT_ADDRESS: Address = address(
  'jitodontfront111111111111111111111111111111',
);

export type TransactionRoute = 'rpc' | 'jito' | 'jito-with-rpc-fallback';

export type SendOptions = Readonly<{
  /** Signs the transaction. Any kit TransactionSigner: keypair, wallet bridge, multisig... */
  signer: TransactionSigner;
  /**
   * - 'rpc' (default): broadcast through the resilient RPC pool.
   * - 'jito': MEV-protected via the Jito block engine; fails closed if Jito is down.
   * - 'jito-with-rpc-fallback': MEV-protected when possible, falls back to RPC delivery when
   *   the block engine is unavailable (forfeiting MEV protection; the tip still pays).
   */
  route?: TransactionRoute;
  commitment?: Commitment;
  /** Priority fee level passed to the fee oracle. Default: the oracle's recommendation. */
  priorityLevel?: PriorityLevel;
  /** Explicit price override in microlamports per CU; skips the fee oracle entirely. */
  computeUnitPriceMicroLamports?: bigint;
  /** Explicit CU limit override; skips simulation-based estimation. */
  computeUnitLimit?: number;
  /** Safety margin multiplied onto the simulated CU consumption. Default 1.15. */
  computeUnitMargin?: number;
  /** Absolute cap for the total priority fee of this transaction, in lamports. */
  maxPriorityFeeLamports?: bigint;
  /** Jito tip: explicit lamports, or 'auto' (tip-floor p50), or omitted (Jito minimum, 1000). */
  tipLamports?: bigint | 'auto';
  /** Anti-sandwich: pin the transaction to bundle index 0 (Jito routes only). */
  dontFront?: boolean;
  /** Revert protection: deliver as a single-tx bundle that only lands if it succeeds. */
  revertProtection?: boolean;
  /**
   * When the blockhash expires before landing, automatically rebuild with a fresh blockhash,
   * re-sign, and resend (up to 2 more lifetimes). Safe: a new transaction is only created after
   * the previous one is provably un-landable. Default false. Ignored for durable-nonce sends
   * (which never expire). Default false.
   */
  resignOnExpiry?: boolean;
  /**
   * Use a durable nonce instead of a recent blockhash for this transaction's lifetime. The
   * transaction never expires on block height: Bastion rebroadcasts the identical signed bytes
   * until it lands, for as long as the nonce stays valid, and exactly one copy can ever land.
   * The nonce authority must be the fee payer (`signer`). The nonce account must already exist
   * (create it once with `solana create-nonce-account`).
   */
  durableNonce?: Readonly<{ nonceAccountAddress: Address }>;
  skipPreflight?: boolean;
  abortSignal?: AbortSignal;
  pollIntervalMs?: number;
  rebroadcastIntervalMs?: number;
}>;

export type SendResult = Readonly<{
  signature: Signature;
  slot: bigint;
  commitment: Commitment;
  /** How the transaction was actually delivered. */
  deliveredVia: 'rpc' | 'jito' | 'jito-fallback-rpc';
  /** Which lifetime model carried the transaction. */
  lifetime: 'blockhash' | 'durable-nonce';
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  tipLamports: bigint | undefined;
  rebroadcasts: number;
  /** Number of full sign-and-send lifetimes (1 unless resignOnExpiry kicked in). */
  signings: number;
  durationMs: number;
}>;

/** The RPC surface the conductor needs; Bastion's kit RPC satisfies it structurally. */
export type ConductorRpc = ConfirmationRpc &
  Readonly<{
    getLatestBlockhash(config?: Readonly<{ commitment?: Commitment }>): {
      send(options?: { abortSignal?: AbortSignal }): Promise<
        Readonly<{
          value: Readonly<{ blockhash: string; lastValidBlockHeight: bigint }>;
        }>
      >;
    };
    sendTransaction(
      transaction: string,
      config?: Readonly<{
        encoding?: 'base64';
        maxRetries?: bigint;
        preflightCommitment?: Commitment;
        skipPreflight?: boolean;
      }>,
    ): { send(options?: { abortSignal?: AbortSignal }): Promise<string> };
  }>;

export type ConductorConfig = Readonly<{
  rpc: ConductorRpc;
  /** The same RPC, typed for reading nonce accounts (durable-nonce sends only). */
  nonceRpc?: NonceAccountRpc;
  /** The same RPC, typed for kit's CU estimator. (Both are Bastion's resilient RPC object.) */
  estimationRpc: Parameters<typeof estimateComputeUnitLimitFactory>[0]['rpc'];
  feeOracle: FeeOracle;
  jito?: JitoSender | undefined;
  bus: EventBus;
  defaultCommitment?: Commitment;
  feeClamps?: Readonly<{ min?: bigint; max?: bigint }>;
  dontFrontAccount?: Address;
  /** Safety cap for durable-nonce confirmation when the caller passes no abortSignal. Default 120s. */
  durableNonceConfirmationTimeoutMs?: number;
  /** Optional WS acceleration hook; never load-bearing. */
  wsConfirmationFactory?:
    | ((
        signature: Signature,
        commitment: Commitment,
        abortSignal: AbortSignal,
      ) => Promise<{ err: unknown } | undefined>)
    | undefined;
  now?: () => number;
  random?: () => number;
}>;

function randomTxId(random: () => number): string {
  return Math.floor(random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
}

/**
 * A resolved lifetime: a function that stamps it onto a fee-payer-bearing message, plus the
 * block height at which the transaction expires (undefined for durable nonce, which never does).
 * Both lifetime helpers return this exact shape so the caller's `pipe` keeps clean inference.
 */
type LifetimeApplication = Readonly<{
  apply: <TMessage extends TransactionMessage & TransactionMessageWithFeePayer>(
    message: TMessage,
  ) => TMessage;
  lastValidBlockHeight: bigint | undefined;
}>;

export class TransactionConductor {
  readonly #config: ConductorConfig;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #estimateComputeUnits: ReturnType<typeof estimateComputeUnitLimitFactory>;

  constructor(config: ConductorConfig) {
    this.#config = config;
    this.#now = config.now ?? Date.now;
    this.#random = config.random ?? Math.random;
    this.#estimateComputeUnits = estimateComputeUnitLimitFactory({ rpc: config.estimationRpc });
  }

  /**
   * Builds, prices, signs, sends, and confirms a transaction made of `instructions`.
   * This is the high-level "just land it" API.
   */
  async sendInstructions(
    instructions: readonly Instruction[],
    options: SendOptions,
  ): Promise<SendResult> {
    const startedAt = this.#now();
    const bus = this.#config.bus;
    const txId = randomTxId(this.#random);
    const commitment = options.commitment ?? this.#config.defaultCommitment ?? 'confirmed';
    const route = options.route ?? 'rpc';
    const useJito = route !== 'rpc';
    const useDurableNonce = options.durableNonce !== undefined;
    const abortSignal = options.abortSignal;
    // Durable-nonce transactions never expire, so re-signing is both unnecessary and unsafe.
    const maxSignings = options.resignOnExpiry && !useDurableNonce ? 3 : 1;

    if (useJito && !this.#config.jito) {
      throw new MevProtectionUnavailableError(
        'no Jito sender configured (set jito: {} in createBastion config)',
      );
    }
    if (useDurableNonce && !this.#config.nonceRpc) {
      throw new BastionConfigError('durable-nonce sends require an RPC that can read accounts');
    }

    let lastExpiry: TransactionExpiredError | undefined;
    for (let signing = 1; signing <= maxSignings; signing++) {
      // ---- Tip (Jito routes only) -------------------------------------------------------
      let tipLamports: bigint | undefined;
      let allInstructions: readonly Instruction[] = instructions;
      if (useJito) {
        const jito = this.#config.jito!;
        tipLamports =
          options.tipLamports === 'auto'
            ? await jito.tipFloorLamports(abortSignal)
            : (options.tipLamports ?? JITO_MIN_TIP_LAMPORTS);
        if (tipLamports < JITO_MIN_TIP_LAMPORTS) tipLamports = JITO_MIN_TIP_LAMPORTS;
        const tipInstruction = getTransferSolInstruction({
          amount: tipLamports,
          destination: await jito.pickTipAccount(abortSignal),
          source: options.signer,
        });
        const guarded = options.dontFront
          ? {
              ...tipInstruction,
              accounts: [
                ...tipInstruction.accounts,
                {
                  address: this.#config.dontFrontAccount ?? JITO_DONT_FRONT_ADDRESS,
                  role: 0, // AccountRole.READONLY
                },
              ],
            }
          : tipInstruction;
        allInstructions = [...instructions, guarded];
      }

      // ---- Lifetime: durable nonce (no expiry) or recent blockhash ----------------------
      const applyLifetime = useDurableNonce
        ? await this.#durableNonceLifetime(options, abortSignal)
        : await this.#blockhashLifetime(commitment, abortSignal);
      const lastValidBlockHeight = applyLifetime.lastValidBlockHeight;

      // For CU estimation we need a fully-lifetimed message (durable nonce adds the advance-nonce
      // instruction, which the simulation must account for).
      const estimateMessage = pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayerSigner(options.signer, message),
        (message) => appendTransactionMessageInstructions(allInstructions, message),
        applyLifetime.apply,
      );
      bus.emit({ type: 'tx:stage', stage: 'built', txId, at: this.#now() });

      // ---- Compute unit limit (simulation) ------------------------------------------------
      let computeUnitLimit: number;
      if (options.computeUnitLimit !== undefined) {
        computeUnitLimit = options.computeUnitLimit;
      } else {
        const margin = options.computeUnitMargin ?? 1.15;
        const estimated = await this.#estimateComputeUnits(estimateMessage, {
          ...(abortSignal ? { abortSignal } : {}),
        });
        computeUnitLimit = Math.min(MAX_COMPUTE_UNIT_LIMIT, Math.ceil(estimated * margin));
        bus.emit({
          type: 'tx:stage',
          stage: 'simulated',
          txId,
          detail: `units=${estimated} limit=${computeUnitLimit}`,
          at: this.#now(),
        });
      }

      // ---- Priority fee --------------------------------------------------------------------
      let priceMicroLamports: bigint;
      if (options.computeUnitPriceMicroLamports !== undefined) {
        priceMicroLamports = options.computeUnitPriceMicroLamports;
      } else {
        const writableAccounts = collectWritableAccounts(allInstructions, options.signer.address);
        priceMicroLamports = await this.#config.feeOracle.estimateMicroLamportsPerCu({
          ...(options.priorityLevel ? { priorityLevel: options.priorityLevel } : {}),
          writableAccounts,
          ...(abortSignal ? { abortSignal } : {}),
        });
      }
      priceMicroLamports = clampMicroLamports(priceMicroLamports, this.#config.feeClamps ?? {});
      if (options.maxPriorityFeeLamports !== undefined) {
        priceMicroLamports = capPriceToLamportBudget(
          priceMicroLamports,
          computeUnitLimit,
          options.maxPriorityFeeLamports,
        );
      }

      // ---- Sign ---------------------------------------------------------------------------
      // Compute-budget instructions go into the user-instruction list, BEFORE the lifetime is
      // applied. For durable nonce this matters: applyLifetime prepends the advance-nonce
      // instruction, which the runtime requires to be at index 0 - so it must wrap a message
      // that already contains the compute-budget instructions, not the other way around.
      const finalMessage = pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayerSigner(options.signer, message),
        (message) =>
          appendTransactionMessageInstructions(
            [
              getSetComputeUnitLimitInstruction({ units: computeUnitLimit }),
              getSetComputeUnitPriceInstruction({ microLamports: priceMicroLamports }),
              ...allInstructions,
            ],
            message,
          ),
        applyLifetime.apply,
      );
      const signed = await signTransactionMessageWithSigners(finalMessage);
      assertIsSendableTransaction(signed);
      const wire = getBase64EncodedWireTransaction(signed);
      const signature = getSignatureFromTransaction(signed);
      bus.emit({ type: 'tx:stage', stage: 'signed', txId, signature, at: this.#now() });

      // ---- Send + confirm -------------------------------------------------------------------
      try {
        const outcome = await this.#sendAndConfirm({
          abortSignal,
          commitment,
          lastValidBlockHeight,
          options,
          route,
          signature,
          txId,
          wire,
        });
        const result: SendResult = {
          commitment,
          computeUnitLimit,
          computeUnitPriceMicroLamports: priceMicroLamports,
          deliveredVia: outcome.deliveredVia,
          durationMs: this.#now() - startedAt,
          lifetime: useDurableNonce ? 'durable-nonce' : 'blockhash',
          rebroadcasts: outcome.rebroadcasts,
          signature,
          signings: signing,
          slot: outcome.slot,
          tipLamports,
        };
        bus.emit({
          type: 'tx:stage',
          stage: 'confirmed',
          txId,
          signature,
          slot: outcome.slot,
          at: this.#now(),
        });
        return result;
      } catch (error) {
        if (error instanceof TransactionExpiredError && signing < maxSignings) {
          lastExpiry = error;
          bus.emit({
            type: 'tx:stage',
            stage: 'expired',
            txId,
            signature,
            detail: `resigning (${signing}/${maxSignings})`,
            at: this.#now(),
          });
          continue; // Fresh blockhash, fresh signature; the old one is provably dead.
        }
        bus.emit({
          type: 'tx:stage',
          stage: error instanceof TransactionExpiredError ? 'expired' : 'failed',
          txId,
          signature,
          detail: error instanceof Error ? error.message : String(error),
          at: this.#now(),
        });
        throw error;
      }
    }
    /* c8 ignore next 2 -- unreachable: the loop either returns or throws. */
    throw lastExpiry ?? new Error('unreachable');
  }

  /** Recent-blockhash lifetime: fetches a blockhash and returns its expiry block height. */
  async #blockhashLifetime(
    commitment: Commitment,
    abortSignal: AbortSignal | undefined,
  ): Promise<LifetimeApplication> {
    const latest = await this.#config.rpc
      .getLatestBlockhash({ commitment })
      .send(abortSignal ? { abortSignal } : undefined);
    const lifetime = latest.value as Parameters<
      typeof setTransactionMessageLifetimeUsingBlockhash
    >[0];
    return {
      apply: <TMessage extends TransactionMessage & TransactionMessageWithFeePayer>(
        message: TMessage,
      ): TMessage =>
        setTransactionMessageLifetimeUsingBlockhash(lifetime, message) as unknown as TMessage,
      lastValidBlockHeight: latest.value.lastValidBlockHeight,
    };
  }

  /** Durable-nonce lifetime: reads the current nonce and prepends the advance-nonce instruction. */
  async #durableNonceLifetime(
    options: SendOptions,
    abortSignal: AbortSignal | undefined,
  ): Promise<LifetimeApplication> {
    const nonceAccountAddress = options.durableNonce!.nonceAccountAddress;
    const nonceValue = await fetchDurableNonce(
      this.#config.nonceRpc!,
      nonceAccountAddress,
      abortSignal ? { abortSignal } : {},
    );
    const nonce = nonceValue as Parameters<
      typeof setTransactionMessageLifetimeUsingDurableNonce
    >[0]['nonce'];
    const nonceAuthorityAddress = options.signer.address;
    return {
      apply: <TMessage extends TransactionMessage & TransactionMessageWithFeePayer>(
        message: TMessage,
      ): TMessage =>
        setTransactionMessageLifetimeUsingDurableNonce(
          { nonce, nonceAccountAddress, nonceAuthorityAddress },
          message,
        ) as unknown as TMessage,
      lastValidBlockHeight: undefined,
    };
  }

  async #sendAndConfirm(context: {
    abortSignal: AbortSignal | undefined;
    commitment: Commitment;
    lastValidBlockHeight: bigint | undefined;
    options: SendOptions;
    route: TransactionRoute;
    signature: Signature;
    txId: string;
    wire: string;
  }): Promise<{ deliveredVia: SendResult['deliveredVia']; rebroadcasts: number; slot: bigint }> {
    const { abortSignal, commitment, lastValidBlockHeight, options, route, signature, txId, wire } =
      context;
    const bus = this.#config.bus;
    const rpc = this.#config.rpc;
    // Durable-nonce confirmation has no block-height clock, so guard it with a deadline unless
    // the caller supplies their own abort signal.
    const effectiveAbortSignal =
      lastValidBlockHeight === undefined && !abortSignal
        ? AbortSignal.timeout(this.#config.durableNonceConfirmationTimeoutMs ?? 120_000)
        : abortSignal;
    const sendOptions = effectiveAbortSignal ? { abortSignal: effectiveAbortSignal } : undefined;

    const sendViaRpc = async (): Promise<void> => {
      await rpc
        .sendTransaction(wire, {
          encoding: 'base64',
          maxRetries: 0n, // Bastion owns the retry/rebroadcast schedule, not the RPC node.
          preflightCommitment: commitment,
          skipPreflight: options.skipPreflight ?? true,
        })
        .send(sendOptions);
    };

    let deliveredVia: SendResult['deliveredVia'];
    if (route === 'rpc') {
      await sendViaRpc();
      deliveredVia = 'rpc';
    } else {
      const jito = this.#config.jito!;
      try {
        await jito.sendTransaction(wire, {
          ...(options.revertProtection ? { revertProtection: true } : {}),
          ...(effectiveAbortSignal ? { abortSignal: effectiveAbortSignal } : {}),
        });
        deliveredVia = 'jito';
        bus.emit({ type: 'jito', phase: 'sent', at: this.#now() });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (route === 'jito') {
          bus.emit({ type: 'jito', phase: 'failed', reason, at: this.#now() });
          throw new MevProtectionUnavailableError(reason);
        }
        // 'jito-with-rpc-fallback': deliver anyway, loudly noting the lost MEV protection.
        bus.emit({ type: 'jito', phase: 'fallback', reason, at: this.#now() });
        await sendViaRpc();
        deliveredVia = 'jito-fallback-rpc';
      }
    }
    bus.emit({
      type: 'tx:stage',
      stage: 'sent',
      txId,
      signature,
      route: deliveredVia === 'jito' ? 'jito' : 'rpc',
      at: this.#now(),
    });

    // Rebroadcast policy: strict-Jito transactions only ever travel through the block engine
    // (rebroadcasting over RPC would forfeit the protection the caller demanded). Everything
    // else rebroadcasts over the resilient RPC pool.
    const rebroadcast =
      deliveredVia === 'jito' && route === 'jito'
        ? async () => {
            await this.#config.jito!.sendTransaction(wire, {
              ...(options.revertProtection ? { revertProtection: true } : {}),
              ...(effectiveAbortSignal ? { abortSignal: effectiveAbortSignal } : {}),
            });
          }
        : sendViaRpc;

    const wsConfirmation = this.#config.wsConfirmationFactory?.(
      signature,
      commitment,
      effectiveAbortSignal ?? new AbortController().signal,
    );

    const outcome = await watchConfirmation({
      ...(effectiveAbortSignal ? { abortSignal: effectiveAbortSignal } : {}),
      commitment,
      lastValidBlockHeight,
      onRebroadcast: () =>
        bus.emit({ type: 'tx:stage', stage: 'rebroadcast', txId, signature, at: this.#now() }),
      onRebroadcastError: (error) =>
        bus.emit({
          type: 'tx:stage',
          stage: 'rebroadcast',
          txId,
          signature,
          detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
          at: this.#now(),
        }),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      rebroadcast,
      ...(options.rebroadcastIntervalMs !== undefined
        ? { rebroadcastIntervalMs: options.rebroadcastIntervalMs }
        : {}),
      rpc,
      signature,
      wsConfirmation,
    });
    return { deliveredVia, rebroadcasts: outcome.rebroadcasts, slot: outcome.slot };
  }
}

/** Writable accounts across the instructions plus the fee payer: the fee market we bid in. */
export function collectWritableAccounts(
  instructions: readonly Instruction[],
  feePayer: Address,
): Address[] {
  const writable = new Set<Address>([feePayer]);
  for (const instruction of instructions) {
    for (const account of instruction.accounts ?? []) {
      if ('address' in account && isWritableRole(account.role)) writable.add(account.address);
    }
  }
  return [...writable];
}
