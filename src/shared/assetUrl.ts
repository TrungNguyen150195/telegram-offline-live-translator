/**
 * Resolve an asset path against the Vite deploy base (`base: './'` in
 * vite.config.ts, `import.meta.env.BASE_URL`). Works unchanged at the server
 * root (http://127.0.0.1:8787) and on GitHub Pages subpaths (/repo/).
 */
export function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}${path}`;
}
