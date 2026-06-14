/**
 * `solana-bastion/kit-plugin`: Bastion as a kit v6 client plugin.
 *
 * Kit 6 introduced the `createClient().use(plugin())` composition model. This plugin installs
 * Bastion's resilient RPC as `client.rpc` (satisfying the standard `ClientWithRpc` interface),
 * the full Bastion instance as `client.bastion`, and `client.rpcSubscriptions` backed by the
 * healthiest WebSocket endpoint. It composes with official plugins like
 * `@solana/kit-plugin-payer` and `@solana/kit-plugin-rpc`'s planners/executors.
 *
 * @example
 * ```ts
 * import { createClient } from '@solana/kit';
 * import { bastionRpc } from 'solana-bastion/kit-plugin';
 *
 * const client = createClient().use(
 *   bastionRpc({ endpoints: ['https://api.mainnet-beta.solana.com', 'https://...'] }),
 * );
 * const { value } = await client.rpc.getLatestBlockhash().send();
 * client.bastion.health(); // resilience introspection comes along for the ride
 * ```
 */
import { extendClient } from '@solana/kit';

import { createBastion, type Bastion, type BastionConfig, type BastionRpc } from './bastion';
import type { BastionRpcSubscriptions } from './subscriptions';

export type ClientWithBastion = Readonly<{
  bastion: Bastion;
  rpc: BastionRpc;
  rpcSubscriptions: BastionRpcSubscriptions | undefined;
}>;

/**
 * Creates the Bastion plugin. Apply with `.use(...)` on any kit client; requires nothing from
 * the input client and provides `rpc`, `rpcSubscriptions`, and `bastion`.
 */
export function bastionRpc(config: BastionConfig) {
  return <TClient extends object>(
    client: TClient,
  ): Omit<TClient, keyof ClientWithBastion> & ClientWithBastion => {
    const bastion = createBastion(config);
    return extendClient(client, {
      bastion,
      rpc: bastion.rpc,
      // A getter so each access picks the CURRENT healthiest WS endpoint.
      get rpcSubscriptions(): BastionRpcSubscriptions | undefined {
        return bastion.rpcSubscriptions();
      },
    });
  };
}
