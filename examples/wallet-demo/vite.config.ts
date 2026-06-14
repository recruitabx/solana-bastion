import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // solana-bastion is linked from the parent; let Vite follow it out of node_modules.
  server: { fs: { allow: ['..', '../..'] } },
});
