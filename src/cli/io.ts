/** Injectable IO surface so every CLI command is unit-testable without a terminal. */

export type CliIo = Readonly<{
  write(text: string): void;
  isTty: boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
}>;

export function realIo(): CliIo {
  return {
    write: (text) => process.stdout.write(text),
    isTty: process.stdout.isTTY === true,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export function captureIo(): CliIo & { output: () => string } {
  let buffer = '';
  return {
    write: (text) => {
      buffer += text;
    },
    isTty: false,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    output: () => buffer,
  };
}

export const DEFAULT_PUBLIC_ENDPOINTS = [
  'https://api.mainnet-beta.solana.com',
  'https://api.devnet.solana.com',
];
