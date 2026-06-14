# Bastion wallet demo (devnet)

A ~150-line React app that connects a real wallet-standard wallet (Phantom is the named major
wallet; Solflare and Backpack work identically) and sends a memo transaction on **devnet**
through Bastion's managed pipeline.

```bash
cd ../.. && npm run build && cd -   # build solana-bastion (linked in)
npm install
npm run dev                          # open the printed localhost URL
```

Then:

1. Click **Connect Phantom** (or whichever wallet you have).
2. Click **Send memo via Bastion** - watch the live event feed show
   `tx:built -> simulated -> signed -> sent -> confirmed` and an explorer link.
3. Tick **degrade primary endpoint** and send again. Bastion now has a dead RPC ahead of
   devnet; the feed shows `request:failure` and `failover -> next endpoint`, and the
   transaction still confirms. That is the whole point: the failure is visible in telemetry,
   never to the user.

The only Bastion-specific code is the wallet bridge:

```ts
import { signerFromWalletStandardAccount } from 'solana-bastion/wallets';

const signer = signerFromWalletStandardAccount(wallet, account, { chain: 'solana:devnet' });
await bastion.sendTransaction([memoInstruction], { signer });
```

The bridge logic is unit-tested without a browser in
[`../../tests/wallets.test.ts`](../../tests/wallets.test.ts) using a mock wallet-standard
wallet backed by a real Ed25519 keypair, so this UI stays a thin demonstration.

> Need devnet SOL? `solana airdrop 1 <your-address> --url devnet`, or use any devnet faucet.
