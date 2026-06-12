/**
 * JSON-RPC method classification: what the transport's retry and hedging machinery is allowed
 * to do with each method.
 *
 * The key insight: at the transport layer every retry resends the SAME payload bytes. For
 * `sendTransaction` that means the same signed transaction, hence the same signature, and a
 * signature cannot land twice; failing over a send to another endpoint is therefore safe and
 * correct. What is NEVER safe to do automatically is re-signing (that creates a different
 * transaction), and that decision belongs exclusively to the conductor's explicit
 * `resignOnExpiry` path.
 *
 * Hedging (firing concurrent duplicates) is restricted to reads: duplicate concurrent sends
 * would be harmless but waste rate limits, and duplicate `requestAirdrop` calls would not be
 * harmless at all.
 */

/** Methods that may not be retried at all (each call can mutate independent state). */
const NO_RETRY_METHODS: ReadonlySet<string> = new Set(['requestAirdrop']);

/** Methods that may be retried/failed-over but never raced in parallel. */
const NO_HEDGE_METHODS: ReadonlySet<string> = new Set(['sendTransaction', 'requestAirdrop']);

export function isRetryableMethod(method: string): boolean {
  return !NO_RETRY_METHODS.has(method);
}

export function isHedgeableMethod(method: string): boolean {
  return !NO_HEDGE_METHODS.has(method);
}

/** @deprecated kept for API stability; equivalent to {@link isHedgeableMethod}. */
export function isIdempotentMethod(method: string): boolean {
  return isHedgeableMethod(method);
}

/**
 * Solana JSON-RPC server error codes that indicate the ENDPOINT is unhealthy or behind, rather
 * than anything being wrong with the request. These are worth retrying on a different endpoint,
 * and they count against the failing endpoint's health.
 *
 * Reference: agave `rpc_custom_error.rs`.
 */
export const ENDPOINT_HEALTH_RPC_ERROR_CODES: ReadonlySet<number> = new Set([
  -32001, // BlockCleanedUp
  -32004, // BlockNotAvailable
  -32005, // NodeUnhealthy (node is behind by N slots)
  -32007, // SlotSkipped (long-term storage variant follows)
  -32008, // NoSnapshot
  -32009, // LongTermStorageSlotSkipped
  -32011, // TransactionHistoryNotAvailable
  -32014, // BlockStatusNotAvailableYet
  -32016, // MinContextSlotNotReached
]);

export function isEndpointHealthRpcError(code: number): boolean {
  return ENDPOINT_HEALTH_RPC_ERROR_CODES.has(code);
}
