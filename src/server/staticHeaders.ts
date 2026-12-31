/**
 * Static response headers for the file server (issue #36, AC-2/AC-3).
 *
 * Pure helper so the header policy is unit-testable headlessly (repo
 * convention for server logic, see validateInitData.ts): `server/index.mjs`
 * wires this into its single static `res.writeHead` call. Only the release
 * manifest gets `Cache-Control: no-cache` (defense in depth against the
 * browser's heuristic caching of a stale manifest); every other static asset
 * keeps its previous behavior — content type only, no cache headers.
 */
import { extname } from 'node:path';

/**
 * MIME table (moved verbatim from server/index.mjs so there is exactly one
 * source of truth for static content types).
 */
export const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Headers for a static file path. `no-cache` iff the resolved path targets
 * `manifest.json` (NOT `manifest.local.json`, which is a dev-only override
 * served by the Vite dev server, not by this helper's consumers).
 */
export function staticHeaders(filePath: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': STATIC_MIME[extname(filePath)] ?? 'application/octet-stream',
  };
  if (/\/manifest\.json$/.test(filePath)) {
    headers['Cache-Control'] = 'no-cache';
  }
  return headers;
}
