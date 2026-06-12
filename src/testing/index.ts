/**
 * `solana-bastion/testing`: chaos engineering tools for Solana dApps.
 *
 * - {@link createMockCluster}: an in-process multi-endpoint mock Solana cluster (plus a mock
 *   Jito block engine) with scriptable fault profiles. Node-only.
 * - {@link chaosTransport}: wrap any kit `RpcTransport` with deterministic fault injection.
 *   Works anywhere.
 *
 * These power Bastion's own 90%+ coverage suite and the `bastion chaos` CLI, and are exported
 * so you can subject YOUR dApp to network failure in CI before mainnet does it for you.
 */
export { chaosTransport, type ChaosTransportOptions } from './chaos-transport';
export {
  createMockCluster,
  signatureOfWireTransactionBase64,
  type MockCluster,
  type MockClusterOptions,
  type MockEndpoint,
  type MockJito,
  type MockLedger,
  type MockTransactionRecord,
  type TransactionLandPolicy,
} from './mock-cluster';
export {
  createSeededRandom,
  NO_FAULTS,
  type EndpointStats,
  type FaultProfile,
} from './scenario';
