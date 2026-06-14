/**
 * Bastion wallet demo (devnet).
 *
 * Detects wallet-standard wallets (Phantom, Solflare, Backpack...), connects one, and sends a
 * memo transaction through Bastion's managed pipeline. The live event feed shows the real
 * lifecycle (built -> simulated -> signed -> sent -> confirmed), and the "degrade primary
 * endpoint" toggle inserts a dead RPC in front of devnet so you can watch Bastion fail over
 * without a single user-visible error.
 *
 * The wallet bridge (`signerFromWalletStandardAccount`) is the only Bastion-specific glue; it
 * is unit-tested in ../../tests/wallets.test.ts with a mock wallet, so this UI stays a thin
 * demonstration.
 */
import { getWallets } from '@wallet-standard/app';
import { getAddMemoInstruction } from '@solana-program/memo';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { createBastion, type Bastion, type BastionEvent } from 'solana-bastion';
import { signerFromWalletStandardAccount } from 'solana-bastion/wallets';

const DEVNET = 'https://api.devnet.solana.com';
// A non-routable .invalid host: DNS fails fast, so failover is instant and visible.
const DEAD_PRIMARY = 'https://bastion-demo-dead-endpoint.invalid/';

type WalletEntry = { name: string; icon: string; account: WalletAccountLike; wallet: WalletLike };
type WalletAccountLike = { address: string; features: readonly string[] };
type WalletLike = {
  name: string;
  icon: string;
  accounts: readonly WalletAccountLike[];
  features: Record<string, unknown>;
};

function buildBastion(degraded: boolean, onEvent: (e: BastionEvent) => void): Bastion {
  return createBastion({
    endpoints: degraded ? [DEAD_PRIMARY, DEVNET] : [DEVNET],
    strategy: 'primary-with-failover',
    jito: false,
    subscriptions: false,
    onEvent,
  });
}

export function App() {
  const [wallets, setWallets] = useState<WalletEntry[]>([]);
  const [connected, setConnected] = useState<WalletEntry | null>(null);
  const [degraded, setDegraded] = useState(false);
  const [sending, setSending] = useState(false);
  const [feed, setFeed] = useState<{ text: string; cls: string }[]>([]);

  const log = useCallback((text: string, cls = 'dim') => {
    setFeed((prev) => [...prev.slice(-200), { cls, text: `${new Date().toLocaleTimeString()}  ${text}` }]);
  }, []);

  const onEvent = useCallback(
    (event: BastionEvent) => {
      if (event.type === 'request:failure')
        log(`request:failure  ${event.endpoint}  ${event.kind}`, 'err');
      else if (event.type === 'request:retry') log(`failover -> next endpoint (${event.reason})`, 'warn');
      else if (event.type === 'endpoint:state')
        log(`endpoint ${event.endpoint} -> ${event.state}`, event.state === 'healthy' ? 'ok' : 'warn');
      else if (event.type === 'tx:stage')
        log(`tx:${event.stage}${event.signature ? `  ${event.signature.slice(0, 12)}...` : ''}`, event.stage === 'confirmed' ? 'ok' : 'dim');
    },
    [log],
  );

  const bastionRef = useRef<Bastion>(buildBastion(false, onEvent));
  useEffect(() => {
    bastionRef.current = buildBastion(degraded, onEvent);
    log(degraded ? 'primary endpoint degraded (dead RPC inserted ahead of devnet)' : 'endpoints healthy (devnet only)', degraded ? 'warn' : 'ok');
  }, [degraded, onEvent, log]);

  useEffect(() => {
    const { get, on } = getWallets();
    const refresh = () =>
      setWallets(
        get()
          .filter((w) => 'solana:signTransaction' in w.features && w.accounts.length > 0)
          .map((w) => {
            const account = w.accounts[0]! as unknown as WalletAccountLike;
            return { account, icon: w.icon, name: w.name, wallet: w as unknown as WalletLike };
          }),
      );
    refresh();
    const offRegister = on('register', refresh);
    const offChange = on('change', refresh);
    return () => {
      offRegister();
      offChange();
    };
  }, []);

  const sendMemo = useCallback(async () => {
    if (!connected) return;
    setSending(true);
    log('sending memo through Bastion...', 'dim');
    try {
      const signer = signerFromWalletStandardAccount(
        connected.wallet as never,
        connected.account,
        { chain: 'solana:devnet' },
      );
      const result = await bastionRef.current.sendTransaction(
        [getAddMemoInstruction({ memo: `bastion devnet demo @ ${Date.now()}` })],
        { signer, commitment: 'confirmed' },
      );
      log(`confirmed in slot ${result.slot} via ${result.deliveredVia} (${result.rebroadcasts} rebroadcasts)`, 'ok');
      log(`https://explorer.solana.com/tx/${result.signature}?cluster=devnet`, 'ok');
    } catch (error) {
      log(`send failed: ${error instanceof Error ? error.message : String(error)}`, 'err');
    } finally {
      setSending(false);
    }
  }, [connected, log]);

  const health = useMemo(() => bastionRef.current.health(), [degraded, feed.length]);

  return (
    <>
      <h1>Bastion wallet demo <span className="dim">(devnet)</span></h1>
      <p className="dim">
        Sends a memo transaction through Bastion's resilient pipeline. Toggle "degrade primary"
        and watch it fail over with zero user-visible errors.
      </p>

      {!connected ? (
        <div className="row">
          {wallets.length === 0 && <span className="warn">No wallet-standard wallet detected. Install Phantom, Solflare, or Backpack.</span>}
          {wallets.map((w) => (
            <button key={w.name} onClick={() => { setConnected(w); log(`connected ${w.name}: ${w.account.address.slice(0, 8)}...`, 'ok'); }}>
              Connect {w.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="row">
          <span className="ok">Connected: <code>{connected.account.address.slice(0, 16)}...</code></span>
          <button onClick={sendMemo} disabled={sending}>{sending ? 'Sending...' : 'Send memo via Bastion'}</button>
          <label>
            <input type="checkbox" checked={degraded} onChange={(e) => setDegraded(e.target.checked)} />
            degrade primary endpoint
          </label>
          <button onClick={() => { setConnected(null); setFeed([]); }}>Disconnect</button>
        </div>
      )}

      <div className="row dim">
        pool: {health.endpoints.map((e) => `${e.label} [${e.state}]`).join('  ')}
      </div>

      <div className="feed">
        {feed.length === 0 ? <span className="dim">event feed will appear here...</span> : feed.map((line, i) => (
          <div key={i} className={line.cls}>{line.text}</div>
        ))}
      </div>

      <p className="dim">
        Need devnet SOL? <code>solana airdrop 1 &lt;your-address&gt; --url devnet</code> or use a faucet.
      </p>
    </>
  );
}
