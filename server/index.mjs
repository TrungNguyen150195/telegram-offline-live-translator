/**
 * Minimal Node backend for the Mini App (AC-1, AC-2).
 *
 * - POST /api/validate  -> validates Telegram initData (HMAC-SHA256 vs bot token).
 *   The bot token is read from TELEGRAM_BOT_TOKEN env; the server refuses to
 *   start without it and never hardcodes it.
 * - Serves the built Mini App from ./dist.
 *
 * Usage: npm run server   (secrets come from .env or shell env)
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { validateInitData } from '../src/server/validateInitData.ts';

// Optional .env support: shell env vars win, .env fills the rest.
if (existsSync('.env')) process.loadEnvFile('.env');

const PORT = Number(process.env.PORT ?? 8787);
const DIST = new URL('../dist', import.meta.url).pathname;

// Node >= 22.19 strips TypeScript types natively; for older versions run with
// `node --experimental-strip-types`.

const botToken = process.env.TELEGRAM_BOT_TOKEN;
if (!botToken) {
  console.error(
    'FATAL: TELEGRAM_BOT_TOKEN env var is not set. The backend never hardcodes or proxies bot tokens.',
  );
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === '/api/validate' && req.method === 'POST') {
    // Never log initData or the bot token.
    try {
      const body = await readBody(req);
      let initData = body;
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && typeof parsed.initData === 'string') {
          initData = parsed.initData;
        }
      } catch {
        /* body was the raw initData string */
      }
      const result = validateInitData(initData, botToken);
      if (!result.ok) {
        // 401 per AC-2: missing, tampered or expired initData.
        return sendJson(res, 401, { ok: false, reason: result.reason ?? 'malformed' });
      }
      return sendJson(res, 200, { ok: true, user: result.user ?? null });
    } catch (err) {
      console.error('validation error', err instanceof Error ? err.message : err);
      return sendJson(res, 500, { ok: false, reason: 'server_error' });
    }
  }

  // Static files from dist/ with path-traversal protection.
  let filePath = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (filePath === '/' || filePath === '') filePath = '/index.html';
  try {
    const abs = join(DIST, filePath);
    if (!abs.startsWith(DIST)) throw new Error('path traversal');
    const data = await readFile(abs);
    res.writeHead(200, { 'Content-Type': MIME[extname(abs)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    sendJson(res, 404, { ok: false, reason: 'not_found' });
  }
});

server.listen(PORT, () => {
  console.log(`Mini App server listening on http://localhost:${PORT}`);
});
