import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  // Relative base so the built app works on GitHub Pages (served from /<repo>/).
  base: './',
  plugins: [preact()],
  server: {
    port: 5173,
    // iOS spike: allow access from a phone via LAN IP or tunnel hostname.
    host: true,
    allowedHosts: true,
  },
  build: { outDir: 'dist', sourcemap: true },
});
