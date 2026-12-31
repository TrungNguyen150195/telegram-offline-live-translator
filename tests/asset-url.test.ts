/**
 * assetUrl regression (issue #40): URLs handed to Web Workers must be
 * absolute against the document baseURI. A relative "./x" resolves against
 * the WORKER script's directory in worker scope (/bergamot/, /assets/), so
 * the bergamot glue/wasm and tinyasr wasm loads 404'd in production builds
 * (Vite base './') — surfaced as WebKit's "Load failed" banner in the native
 * Capacitor iOS shell.
 */
import { describe, expect, it } from 'vitest';
import { assetUrl } from '../src/shared/assetUrl';

describe('assetUrl', () => {
  it('absolutizes against document.baseURI when a document is present (main thread)', () => {
    const g = globalThis as { document?: unknown };
    const doc = g.document;
    g.document = { baseURI: 'http://localhost:8787/' };
    try {
      const url = assetUrl('wasm/bergamot-translator-worker.js');
      expect(url).toBe('http://localhost:8787/wasm/bergamot-translator-worker.js');
      // Base with a subpath (production build uses base './'): the relative
      // result resolves against baseURI, preserving the subpath.
      g.document = { baseURI: 'https://user.github.io/repo/' };
      expect(assetUrl('bergamot/bergamot-worker.js')).toBe(
        'https://user.github.io/bergamot/bergamot-worker.js',
      );
    } finally {
      g.document = doc;
    }
  });

  it('resolves nested asset paths under the base', () => {
    const g = globalThis as { document?: unknown };
    const doc = g.document;
    g.document = { baseURI: 'http://localhost:8787/' };
    try {
      expect(assetUrl('bergamot/bergamot-worker.js')).toBe(
        'http://localhost:8787/bergamot/bergamot-worker.js',
      );
    } finally {
      g.document = doc;
    }
  });

  it('falls back to the base-relative string when document is unavailable (worker scope)', () => {
    const g = globalThis as { document?: unknown };
    const doc = g.document;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (g as any).document;
    try {
      // BASE_URL is '/' in the vitest Vite transform; relative shape preserved.
      expect(assetUrl('models/manifest.json')).toBe('/models/manifest.json');
    } finally {
      g.document = doc;
    }
  });
});
