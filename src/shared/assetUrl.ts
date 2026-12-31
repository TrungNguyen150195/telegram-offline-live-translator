/**
 * Resolve an asset path against the Vite deploy base (`base: './'` in
 * vite.config.ts, `import.meta.env.BASE_URL`). Works unchanged at the server
 * root (http://127.0.0.1:8787) and on GitHub Pages subpaths (/repo/).
 *
 * The result is ALWAYS absolutized against the document baseURI: these URLs
 * are handed to Web Workers (bergamot glue/wasm, tinyasr wasm), where a
 * relative "./x" would resolve against the worker script's own directory
 * (/bergamot/, /assets/) instead of the app root — a production-build-only
 * bug that surfaced in the native iOS shell (WKWebView "Load failed").
 */
export function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL ?? '/';
  const resolved = `${base.endsWith('/') ? base : `${base}/`}${path}`;
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(resolved, document.baseURI).href;
  }
  return resolved;
}
