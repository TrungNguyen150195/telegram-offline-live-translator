/**
 * Issue #36 (AC-2): static response headers for the file server.
 *
 * Pure-helper tests for src/server/staticHeaders.ts, wired into the single
 * static `res.writeHead` in server/index.mjs. Node env, no HTTP harness —
 * consistent with validateInitData.test.ts. The server's path-traversal
 * guard and 404 fall-through live in server/index.mjs and are unchanged
 * (AC-3 non-regression); the helper only maps a resolved path to headers.
 */
import { describe, expect, it } from 'vitest';
import { staticHeaders, STATIC_MIME } from '../src/server/staticHeaders';

describe('staticHeaders (issue #36, AC-2)', () => {
  it('GET /models/manifest.json -> Cache-Control: no-cache + application/json', () => {
    expect(staticHeaders('/models/manifest.json')).toEqual({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
    });
    // Manifest at the dist root gets the same treatment.
    expect(staticHeaders('/manifest.json')).toEqual({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
    });
  });

  it('the header is scoped to manifest.json — manifest.local.json gets none', () => {
    expect(staticHeaders('/models/manifest.local.json')).toEqual({
      'Content-Type': 'application/json',
    });
  });

  it('non-manifest static assets keep existing behavior: content type only, no cache header', () => {
    const cases: Array<[string, string]> = [
      ['/index.html', 'text/html; charset=utf-8'],
      ['/assets/app.js', 'text/javascript'],
      ['/assets/app.css', 'text/css'],
      ['/models/tinyasr-de.wasm', 'application/wasm'],
      ['/icons/logo.svg', 'image/svg+xml'],
      ['/icons/logo.png', 'image/png'],
      ['/favicon.ico', 'image/x-icon'],
      ['/data/blob.bin', 'application/octet-stream'], // unknown extension fallback
    ];
    for (const [path, mime] of cases) {
      expect(staticHeaders(path)).toEqual({ 'Content-Type': mime });
      expect(staticHeaders(path)['Cache-Control']).toBeUndefined();
    }
  });

  it('MIME table exposes exactly the extensions the server used to serve', () => {
    expect(Object.keys(STATIC_MIME).sort()).toEqual(
      ['.css', '.html', '.ico', '.js', '.json', '.png', '.svg', '.wasm'].sort(),
    );
  });
});
