import { defineConfig } from 'vitest/config';

// CI-friendly: node environment, no microphone, no WASM model downloads.
// The WASM/model layers are mocked behind interfaces (see tests/).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    globals: false,
  },
});
