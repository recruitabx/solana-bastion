import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'testing/index': 'src/testing/index.ts',
    'kit-plugin': 'src/kit-plugin.ts',
    wallets: 'src/wallets.ts',
    otel: 'src/otel.ts',
    'cli/index': 'src/cli/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  platform: 'neutral',
  splitting: false,
  shims: false,
  external: [/^node:/, '@solana/kit', '@solana-program/compute-budget', '@solana-program/system', '@opentelemetry/api'],
});
