/**
 * App boot-gate regression tests (rework loop 3, amended AC-2 / AC-13):
 *  (d) demo mode is REACHABLE when initData is absent — ready screen + demo
 *      banner, NOT the unsupported screen, even though the SDK script
 *      hardcodes WebApp.version = '6.0' outside Telegram (QA loop-2 +
 *      coordinator repro: demo mode was dead code on every static host);
 *  (e) session-invalid screen when initData is present but the server
 *      rejects it (401);
 * plus AC-13 stays intact for real Telegram clients: initData present with
 * version < 7.0 still lands on the unsupported screen.
 *
 * Headless (happy-dom); browser/Telegram/fetch layers are stubbed behind the
 * seams the app already uses (window.Telegram, global fetch, Cache API).
 */

/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { App } from '../src/app/App';
import { TranscriptsStore } from '../src/session/transcripts';

const containers: HTMLElement[] = [];

function mountApp(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  render(h(App, {}), container);
  return container;
}

/** Telegram WebApp stub: initData '' + version '6.0' is what the SDK gives a plain browser. */
function stubTelegram(opts: { initData: string; version: string }): void {
  (window as unknown as Record<string, unknown>).Telegram = {
    WebApp: {
      ready: vi.fn(),
      expand: vi.fn(),
      initData: opts.initData,
      version: opts.version,
      colorScheme: 'light',
      onEvent: vi.fn(),
      offEvent: vi.fn(),
    },
  };
}

/** Capability stubs so probeEnvironment() sees a capable browser. */
function stubCapabilities(): void {
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('AudioWorkletNode', class { port = { onmessage: null, postMessage() {} }; connect() {} disconnect() {} });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
  });
  // Minimal Cache API stub (the app's ModelStore/refreshStorage uses it).
  const entries = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      put: async (req: Request, res: Response) => void entries.set(req.url, res),
      match: async (req: Request) => entries.get(req.url),
      delete: async (req: Request) => entries.delete(req.url),
      keys: async () => [...entries.keys()].map((u) => new Request(u)),
    }),
  });
}

async function waitFor(container: HTMLElement, text: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (container.textContent?.includes(text)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for text: ${text}`);
}

afterEach(() => {
  for (const c of containers) render(null, c);
  containers.length = 0;
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).Telegram;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App boot gate (amended AC-2 / AC-13)', () => {
  it('(d) demo mode is reachable with initData absent and SDK-hardcoded version 6.0', async () => {
    stubTelegram({ initData: '', version: '6.0' }); // what a plain browser/Pages link sees
    stubCapabilities();
    const fetchCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      throw new TypeError('Failed to fetch');
    }));

    const container = mountApp();

    await waitFor(container, 'Live Translator'); // ready screen, not unsupported
    expect(container.textContent).toContain('Demo mode');
    expect(container.textContent).not.toContain('Unsupported client');
    expect(container.textContent).not.toContain('Session invalid');
    // Demo boot makes zero network calls (no auth, no manifest fetch).
    expect(fetchCalls).toEqual([]);
    expect((window as unknown as { Telegram: { WebApp: { ready: () => void } } }).Telegram.WebApp.ready).toHaveBeenCalled();
  });

  it('(d) demo mode still applies the non-version capability checks', async () => {
    stubTelegram({ initData: '', version: '6.0' });
    stubCapabilities();
    vi.stubGlobal('AudioWorkletNode', undefined); // simulate a browser without AudioWorklet
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));

    const container = mountApp();

    await waitFor(container, 'Unsupported client');
    expect(container.textContent).toContain('AudioWorklet');
    expect(container.textContent).not.toContain('Demo mode');
  });

  it('(e) initData present but server rejects -> session-invalid screen, no demo', async () => {
    stubTelegram({ initData: 'tampered-init-data', version: '9.0' });
    stubCapabilities();
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ reason: 'tampered' }), { status: 401 }),
    ));

    const container = mountApp();

    await waitFor(container, 'Session invalid');
    expect(container.textContent).toContain('reopen this app from your Telegram chat');
    expect(container.textContent).not.toContain('Demo mode');
    expect(container.textContent).not.toContain('Live Translator');
  });

  it('AC-13 intact: real Telegram client with old version is still unsupported', async () => {
    stubTelegram({ initData: 'real-init-data', version: '6.0' }); // initData present -> full check
    stubCapabilities();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));

    const container = mountApp();

    await waitFor(container, 'Unsupported client');
    expect(container.textContent).toContain('Telegram client >= 7.0');
    expect(container.textContent).toContain('6.0');
  });
});

// ---------------------------------------------------------------------------
// Issue #24 (AC-2): boot restore — at most the most recent 200 persisted
// entries enter render state; storage keeps the full history untouched.
// ---------------------------------------------------------------------------
describe('App boot restore (issue #24, AC-2)', () => {
  it('restores at most the most recent 200 captions and deletes nothing', async () => {
    window.localStorage.clear();
    stubTelegram({ initData: '', version: '6.0' });
    stubCapabilities();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));

    const store = new TranscriptsStore(window.localStorage as unknown as Storage);
    const total = 230;
    for (let i = 0; i < total; i++) {
      store.save({ pair: 'de->en', text: `old caption ${i}`, translatedText: `trans ${i}` });
    }

    const container = mountApp();
    await waitFor(container, 'Live Translator');

    const items = container.querySelectorAll('ul.captions li');
    expect(items.length).toBe(200); // window cap, not 230
    expect(items[0].textContent).toContain('old caption 30'); // oldest 30 evicted
    expect(items[199].textContent).toContain('old caption 229');
    // Storage still holds the FULL history (nothing deleted at boot).
    expect(store.list()).toHaveLength(total);
    window.localStorage.clear();
  });
});

// ---------------------------------------------------------------------------
// Issue #28 (AC-WD-4): boot after an auto-soft-reload — the
// `watchdog.reloading` sessionStorage marker becomes a small auto-dismissing
// info toast and is consumed at boot (never survives a subsequent reload);
// with no marker, boot UX is byte-identical to pre-#28 (no toast).
// ---------------------------------------------------------------------------
describe('App boot after memory-watchdog reload (issue #28, AC-WD-4)', () => {
  it('shows the "reloaded to free memory" toast when the marker is present and clears the marker', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.sessionStorage.setItem('watchdog.reloading', JSON.stringify({ at: 12345, heap: 600 * 1024 * 1024 }));
    stubTelegram({ initData: '', version: '6.0' });
    stubCapabilities();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));

    const container = mountApp();
    await waitFor(container, 'Live Translator');

    expect(container.textContent).toContain('Reloaded to free memory');
    expect(window.sessionStorage.getItem('watchdog.reloading')).toBeNull(); // consumed at boot
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('no toast when the marker is absent (byte-identical boot to pre-#28)', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    stubTelegram({ initData: '', version: '6.0' });
    stubCapabilities();
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));

    const container = mountApp();
    await waitFor(container, 'Live Translator');

    expect(container.textContent).not.toContain('Reloaded to free memory');
    expect(container.textContent).not.toContain('Restarting to free memory');
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
});
