/**
 * `createBastion`: the one-call entry point that wires the whole resilience layer together.
 */
import { createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit';

import type { BackoffConfig } from './backoff';
import type { BreakerConfig } from './breaker';
import { TransactionConductor, type SendOptions, type SendResult } from './conductor';
import { createEventBus, type BastionEvent, type BastionEventListener } from './events';
import { composeFeeOracles, nativeFeeOracle, staticFeeOracle, type FeeOracle } from './fees';
import type { HealthConfig } from './health';
import { JitoSender, type JitoSenderConfig } from './jito';
import {
  EndpointPool,
  type EndpointInput,
  type PoolSnapshot,
  type SelectionStrategy,
} from './pool';
import {
  createBastionRpcSubscriptions,
  waitForSignatureViaWs,
  type BastionRpcSubscriptions,
} from './subscriptions';
import { createBastionTransport, type HedgingConfig, type RetryConfig } from './transport';
import type { Instruction } from '@solana/kit';

export type BastionConfig = Readonly<{
  /** RPC endpoints, in priority order. Bare URLs or per-endpoint options. */
  endpoints: readonly EndpointInput[];
  /** How traffic is distributed across healthy endpoints. Default 'weighted-health'. */
  strategy?: SelectionStrategy;
  retry?: RetryConfig;
  hedging?: HedgingConfig;
  health?: Partial<HealthConfig>;
  breaker?: Partial<BreakerConfig>;
  backoff?: Partial<BackoffConfig>;
  /** Default commitment for sends and confirmation. Default 'confirmed'. */
  commitment?: 'processed' | 'confirmed' | 'finalized';
  fees?: Readonly<{
    /**
     * Primary fee oracle (e.g. `heliusFeeOracle(url)`). Bastion always appends the native
     * on-chain oracle and a static floor as fallbacks, so fee estimation can degrade but
     * never fail a send.
     */
    oracle?: FeeOracle;
    /** Clamp on the per-CU price the oracle may set, in microlamports. */
    minMicroLamports?: bigint;
    maxMicroLamports?: bigint;
  }>;
  /** Jito block engine configuration; `false` disables MEV routing entirely. */
  jito?: JitoSenderConfig | false;
  /** WebSocket confirmation acceleration. Default true; never load-bearing. */
  subscriptions?: boolean;
  onEvent?: BastionEventListener;
  /** Injectable for tests. */
  now?: () => number;
  random?: () => number;
}>;

export type BastionRpc = ReturnType<typeof createSolanaRpcFromTransport<RpcTransport>>;

export type Bastion = Readonly<{
  /** Drop-in kit RPC client: every Solana RPC method, served through the resilient transport. */
  rpc: BastionRpc;
  /** The raw resilient transport, for power users composing their own kit clients. */
  transport: RpcTransport;
  /** Managed send: build, price, sign, route, confirm, rebroadcast. */
  sendTransaction: (
    instructions: readonly Instruction[],
    options: SendOptions,
  ) => Promise<SendResult>;
  /** Live health snapshot of every endpoint in the pool. */
  health: () => PoolSnapshot;
  /** Subscribe to Bastion's event stream. Returns an unsubscribe function. */
  on: (listener: BastionEventListener) => () => void;
  /** Kit RPC subscriptions on the healthiest WS endpoint, if any endpoint has one. */
  rpcSubscriptions: () => BastionRpcSubscriptions | undefined;
  feeOracle: FeeOracle;
  jito: JitoSender | undefined;
}>;

/**
 * Creates a Bastion instance: a health-scored endpoint pool, a resilient kit transport over
 * it, a managed transaction pipeline (fees, Jito routing, confirmation), and a unified event
 * stream for observability.
 *
 * @example
 * ```ts
 * import { createBastion } from 'solana-bastion';
 *
 * const bastion = createBastion({
 *   endpoints: [
 *     { url: 'https://mainnet.helius-rpc.com/?api-key=...', weight: 3 },
 *     'https://api.mainnet-beta.solana.com',
 *   ],
 * });
 *
 * const slot = await bastion.rpc.getSlot().send();
 * const result = await bastion.sendTransaction(instructions, {
 *   signer,
 *   route: 'jito-with-rpc-fallback',
 * });
 * ```
 */
export function createBastion(config: BastionConfig): Bastion {
  const bus = createEventBus();
  if (config.onEvent) bus.on(config.onEvent);

  const pool = new EndpointPool({
    endpoints: config.endpoints,
    bus,
    ...(config.strategy ? { strategy: config.strategy } : {}),
    ...(config.health ? { health: config.health } : {}),
    ...(config.breaker ? { breaker: config.breaker } : {}),
    ...(config.now ? { now: config.now } : {}),
    ...(config.random ? { random: config.random } : {}),
  });

  const retry =
    config.retry || config.backoff
      ? { ...config.retry, ...(config.backoff ? { backoff: config.backoff } : {}) }
      : undefined;
  const transport = createBastionTransport({
    pool,
    bus,
    ...(retry ? { retry } : {}),
    ...(config.hedging ? { hedging: config.hedging } : {}),
    ...(config.now ? { now: config.now } : {}),
    ...(config.random ? { random: config.random } : {}),
  });

  const rpc = createSolanaRpcFromTransport(transport);

  const fallbackOracles = [
    nativeFeeOracle(rpc as unknown as Parameters<typeof nativeFeeOracle>[0]),
    staticFeeOracle(1_000n),
  ];
  const feeOracle = composeFeeOracles(
    config.fees?.oracle ? [config.fees.oracle, ...fallbackOracles] : fallbackOracles,
  );

  const jito =
    config.jito === false
      ? undefined
      : new JitoSender({
          ...(config.jito ?? {}),
          ...(config.random ? { random: config.random } : {}),
        });

  const subscriptionsEnabled = config.subscriptions ?? true;
  const conductor = new TransactionConductor({
    rpc: rpc as unknown as ConstructorParameters<typeof TransactionConductor>[0]['rpc'],
    nonceRpc: rpc as unknown as NonNullable<
      ConstructorParameters<typeof TransactionConductor>[0]['nonceRpc']
    >,
    estimationRpc: rpc as unknown as ConstructorParameters<
      typeof TransactionConductor
    >[0]['estimationRpc'],
    feeOracle,
    jito,
    bus,
    ...(config.commitment ? { defaultCommitment: config.commitment } : {}),
    feeClamps: {
      ...(config.fees?.minMicroLamports !== undefined ? { min: config.fees.minMicroLamports } : {}),
      ...(config.fees?.maxMicroLamports !== undefined ? { max: config.fees.maxMicroLamports } : {}),
    },
    wsConfirmationFactory: subscriptionsEnabled
      ? (signature, commitment, abortSignal) => {
          const subscriptions = createBastionRpcSubscriptions(pool);
          if (!subscriptions) return Promise.resolve(undefined);
          return waitForSignatureViaWs(subscriptions, signature, commitment, abortSignal);
        }
      : undefined,
    ...(config.now ? { now: config.now } : {}),
    ...(config.random ? { random: config.random } : {}),
  });

  return {
    rpc,
    transport,
    sendTransaction: (instructions, options) => conductor.sendInstructions(instructions, options),
    health: () => pool.snapshot(),
    on: (listener: (event: BastionEvent) => void) => bus.on(listener),
    rpcSubscriptions: () => createBastionRpcSubscriptions(pool),
    feeOracle,
    jito,
  };
}
