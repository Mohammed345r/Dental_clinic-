import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `vite build --mode demo`: one self-contained HTML file with recorded data and no server (src/demo.ts).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/v1': 'http://localhost:4000' },
    fs: { allow: ['../..'] },
  },
  ...(mode === 'demo' ? {
    base: './',
    resolve: { alias: [{ find: /^\.\/demo-boot$/, replacement: fileURLToPath(new URL('./src/demo.ts', import.meta.url)) }] },
    build: { outDir: 'dist-demo', assetsInlineLimit: 100_000_000, cssCodeSplit: false, rollupOptions: { output: { inlineDynamicImports: true } } },
  } : {}),
}));
