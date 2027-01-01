import { defineConfig } from 'vitest/config';

// CI-friendly: node environment, no microphone, no WASM model downloads.
// The WASM/model layers are mocked behind interfaces (see tests/).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    globals: false,
    // Issue #53: the fragment-merge policy ships ON in the app; CI pins the
    // build env default OFF so the pre-#53 suites run byte-identically
    // (the policy behavior is exercised explicitly via the pipeline's
    // fragmentPolicy dep in tests/fragment-merge.test.ts).
    env: { VITE_ASR_FRAGMENT_MERGE: 'off' },
  },
});
