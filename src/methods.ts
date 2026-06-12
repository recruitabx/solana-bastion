/**
 * JSON-RPC method classification.
 *
 * The transport's retry and hedging machinery is only allowed to duplicate requests that are
 * safe to duplicate. Reads are idempotent. `sendTransaction` is NOT retried or hedged at the
 * transport layer: resending is only safe as a rebroadcast of the same signed bytes, which the
 * transaction conductor performs deliberately with lifetime tracking. `requestAirdrop` mutates
 * faucet state and is likewise excluded.
 */

const NON_IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['sendTransaction', 'requestAirdrop']);

export function isIdempotentMethod(method: string): boolean {
  return !NON_IDEMPOTENT_METHODS.has(method);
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
