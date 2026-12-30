import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  plugins: [preact()],
  server: {
    port: 5173,
    // Mini Apps must be served over HTTPS (except localhost) for getUserMedia.
    https: false,
  },
  build: { outDir: 'dist', sourcemap: true },
});
