/**
 * Issue #10 — ask before downloading language packs (AC-DL-1..6).
 * - planModelsForPair: cache-first plan-only step (no downloads, no prompt
 *   when cached/offline; lists packs+bytes when consent applies).
 * - App flow (happy-dom): Start with missing packs -> consent banner, NO
 *   download; Cancel -> no download, retry works; Download -> progress then
 *   the session starts automatically.
 *
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { App } from '../src/app/App';
import { planModelsForPair } from '../src/app/modelGate';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);

function descriptor(id: string): ModelPackDescriptor {
  const bytes = bytesOf(id);
  return {
    id,
    kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
    langs: id.startsWith('tinyasr') ? ['de'] : ['de', 'en'],
    url: `https://releases.test/${id}.bin`,
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

const ALL_PACKS = ['tinyasr-de', 'tinyasr-en', 'tinyasr-vi', 'bergamot-de-en', 'bergamot-en-de', 'bergamot-en-vi', 'bergamot-vi-en'];

describe('planModelsForPair (plan-only, no downloads — issue #10)', () => {
  async function makeStore(seed: string[], manifest: ModelPackDescriptor[], opts: { offline?: boolean; status?: number } = {}) {
    const cache = new FakePackCache();
    let manifestFetches = 0;
    const fetchFn = (async () => {
      manifestFetches++;
      if (opts.offline) throw new TypeError('airplane mode');
      if (opts.status) return new Response('{}', { status: opts.status });
      return new Response(JSON.stringify(manifest), { status: 200 });
    }) as unknown as typeof fetch;
    for (const id of seed) {
      const bytes = bytesOf(id);
      const dl = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
      await new ModelStore(cache, dl).install(descriptor(id));
    }
    // A downloader that MUST never run from the plan step.
    const store = new ModelStore(cache, {
      download: async () => {
        throw new Error('planModelsForPair must never download');
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1]);
    return { store, fetchFn, manifestFetches: () => manifestFetches };
  }

  it('AC-DL-5: fully cached pair -> complete, ZERO manifest fetches, no prompt data', async () => {
    const h = await makeStore(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi'], ALL_PACKS.map(descriptor));
    const plan = await planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->vi');
    expect(plan).toMatchObject({ complete: true, offline: false, missing: [], totalBytes: 0, error: null });
    expect(h.manifestFetches()).toBe(0);
  });

  it('AC-DL-1: missing packs + online -> lists the gaps with sizes; downloads NOTHING', async () => {
    const h = await makeStore(['tinyasr-de', 'bergamot-de-en'], ALL_PACKS.map(descriptor));
    const plan = await planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->vi');
    expect(plan.complete).toBe(false);
    expect(plan.offline).toBe(false);
    expect(plan.missing.map((p) => p.id)).toEqual(['bergamot-en-vi']);
    expect(plan.totalBytes).toBe(bytesOf('bergamot-en-vi').byteLength);
    expect(plan.error).toBeNull();
    expect(h.manifestFetches()).toBe(1); // one manifest fetch for the sizes only
  });

  it('AC-DL-6: missing packs + offline -> offline-degraded, NO prompt data, no error', async () => {
    const h = await makeStore(['tinyasr-de'], ALL_PACKS.map(descriptor), { offline: true });
    const plan = await planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->en');
    expect(plan).toMatchObject({ complete: false, offline: true, missing: [], totalBytes: 0, error: null });
  });

  it('manifest HTTP failure -> actionable error (AC-15), no prompt', async () => {
    const h = await makeStore(['tinyasr-de'], ALL_PACKS.map(descriptor), { status: 500 });
    const plan = await planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->en');
    expect(plan.offline).toBe(false);
    expect(plan.error).toMatch(/HTTP 500/);
    expect(plan.missing).toEqual([]);
  });

  it('pack absent from the manifest -> actionable error (AC-15)', async () => {
    const h = await makeStore(['tinyasr-de'], ALL_PACKS.filter((id) => id !== 'bergamot-de-en').map(descriptor));
    const plan = await planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->en');
    expect(plan.error).toMatch(/bergamot-de-en/);
    expect(plan.error).toMatch(/missing from the release manifest/);
  });

  it('planning never throws (all failures are reported, AC-15)', async () => {
    const h = await makeStore([], [], { offline: true });
    await expect(planModelsForPair({ store: h.store, fetchFn: h.fetchFn }, 'de->en')).resolves.toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// App-level flow (real App, stubbed browser/Telegram/fetch/mic layers).
// ---------------------------------------------------------------------------

const containers: HTMLElement[] = [];

function stubTelegram(): void {
  (window as unknown as Record<string, unknown>).Telegram = {
    WebApp: {
      ready: vi.fn(),
      expand: vi.fn(),
      initData: '',
      version: '6.0',
      colorScheme: 'light',
      onEvent: vi.fn(),
      offEvent: vi.fn(),
    },
  };
}

/** Capability + mic + AudioContext stubs so a stubbed session can start (mock engines). */
function stubCapabilities(): void {
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('AudioWorkletNode', class {
    port = { onmessage: null, postMessage() {} };
    connect() {}
    disconnect() {}
  });
  vi.stubGlobal('AudioContext', class {
    audioWorklet = { addModule: async () => undefined };
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
    createGain = () => ({ connect() {}, disconnect() {}, gain: { value: 0 } });
    destination = {};
    resume = async () => undefined;
    close = async () => undefined;
  });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
  });
  // Store BYTES and serve a fresh Response per match: happy-dom Response
  // bodies are single-read ("Body has already been used").
  const entries = new Map<string, ArrayBuffer>();
  vi.stubGlobal('caches', {
    open: async () => ({
      put: async (req: Request, res: Response) => void entries.set(req.url, await res.arrayBuffer()),
      match: async (req: Request) =>
        entries.has(req.url) ? new Response(entries.get(req.url)!.slice(0)) : undefined,
      delete: async (req: Request) => entries.delete(req.url),
      keys: async () => [...entries.keys()].map((u) => new Request(u)),
    }),
  });
}

/** Fetch stub: manifest.local 404 -> manifest + packs served; wasm probes 404 (mock engines). */
function stubFetch(): { calls: string[] } {
  const calls: string[] = [];
  const manifest = ALL_PACKS.map(descriptor);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(init?.method === 'HEAD' ? `HEAD ${url}` : url);
      if (url.includes('manifest.local.json')) return new Response('', { status: 404 });
      if (url.includes('manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (init?.method === 'HEAD') return new Response('', { status: 404 }); // wasm probes -> mock engines
      const id = url.split('/').pop()?.replace(/\.bin$/, '');
      if (id && ALL_PACKS.includes(id)) return new Response(bytesOf(id), { status: 200 });
      return new Response('', { status: 404 });
    }),
  );
  return { calls };
}

function mountApp(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  render(<App />, container);
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) ?? null;
}

async function waitFor(container: HTMLElement, pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${what}; body: ${container.textContent?.slice(0, 400)}`);
}

afterEach(() => {
  for (const c of containers) render(null, c);
  containers.length = 0;
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).Telegram;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App startSession consent flow (issue #10)', () => {
  it('AC-DL-1: Start with missing packs shows the consent prompt and downloads NOTHING', async () => {
    stubTelegram();
    stubCapabilities();
    const { calls } = stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => container.textContent?.includes('Download now?') ?? false, 'consent banner');

    expect(container.textContent).toMatch(/bergamot-de-en/);
    expect(container.textContent).toMatch(/model packs?\s*\(/); // pack count + list
    expect(buttonByText(container, 'Download')).toBeTruthy();
    expect(buttonByText(container, 'Cancel')).toBeTruthy();
    expect(calls.filter((u) => u.includes('.bin') || u.includes('.pack'))).toEqual([]); // NO downloads
    expect(container.textContent).not.toContain('Downloading'); // no progress banner
  });

  it('AC-DL-3: Cancel downloads nothing and stays on the start screen; Start prompts again', async () => {
    stubTelegram();
    stubCapabilities();
    const { calls } = stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Cancel'), 'consent banner');
    buttonByText(container, 'Cancel')!.click();
    await waitFor(container, () => !container.textContent?.includes('Download now?'), 'banner dismissed');

    expect(calls.filter((u) => u.includes('.bin') || u.includes('.pack'))).toEqual([]);
    expect(buttonByText(container, 'Start')).toBeTruthy(); // start screen
    expect(container.textContent).not.toMatch(/recording/);

    // Retry: the prompt comes back (AC-DL-3).
    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'consent banner again');
  });

  it('AC-DL-2: Download fetches the packs with progress, then the session starts automatically', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'consent banner');
    buttonByText(container, 'Download')!.click();

    // The session starts WITHOUT a second prompt.
    await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started');
    expect(container.textContent).not.toContain('Download now?'); // no re-prompt
    expect(container.textContent).not.toMatch(/engine: mock.*Download now/);
  });

  it('AC-DL-5: a fully cached pair starts with zero prompts and zero pack downloads', async () => {
    stubTelegram();
    stubCapabilities();
    const { calls } = stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // Pre-install the de->en packs using the adapter's REAL key scheme
    // (CacheStoragePackCache: https://local.model-cache/<pack:|meta:>id).
    const cache = await caches.open('model-packs-v1');
    for (const id of ['tinyasr-de', 'bergamot-de-en']) {
      const bytes = bytesOf(id);
      await cache.put(
        new Request(`https://local.model-cache/${encodeURIComponent(`pack:${id}`)}`),
        new Response(bytes.slice().buffer as ArrayBuffer),
      );
      await cache.put(
        new Request(`https://local.model-cache/${encodeURIComponent(`meta:${id}`)}`),
        new Response(
          JSON.stringify({ id, sha256: sha256Hex(bytes), bytes: bytes.byteLength, installedAt: 0 }),
        ),
      );
    }

    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started');

    expect(container.textContent).not.toContain('Download now?'); // zero prompts
    expect(calls.filter((u) => u.includes('.bin'))).toEqual([]); // zero downloads
  });
});

describe('App pair-switch consent flow (issue #10, AC-DL-4)', () => {
  it('switch to a pair with missing packs asks first; cancel keeps the session; confirm completes the switch', async () => {
    stubTelegram();
    stubCapabilities();
    const { calls } = stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // Cache de->en so the session starts without any prompt.
    const cache = await caches.open('model-packs-v1');
    for (const id of ['tinyasr-de', 'bergamot-de-en']) {
      const bytes = bytesOf(id);
      await cache.put(new Request(`https://local.model-cache/${encodeURIComponent(`pack:${id}`)}`), new Response(bytes.slice().buffer as ArrayBuffer));
      await cache.put(new Request(`https://local.model-cache/${encodeURIComponent(`meta:${id}`)}`), new Response(JSON.stringify({ id, sha256: sha256Hex(bytes), bytes: bytes.byteLength, installedAt: 0 })));
    }
    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started');

    // Hot-switch to de->vi (bergamot-en-vi missing) -> consent prompt, no download.
    const selectorButton = [...container.querySelectorAll('button')].find((b) => b.textContent === 'de->vi')!;
    selectorButton.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'switch consent banner');
    expect(container.textContent).toMatch(/bergamot-en-vi/);
    expect(calls.filter((u) => u.includes('.bin'))).toEqual([]); // nothing downloaded yet
    expect(!!buttonByText(container, 'Stop')).toBe(true); // session keeps running

    // Cancel: stays on the current working pair, no broken state.
    buttonByText(container, 'Cancel')!.click();
    await waitFor(container, () => !container.textContent?.includes('Download now?'), 'banner dismissed');
    expect(!!buttonByText(container, 'Stop')).toBe(true); // session intact
    expect(calls.filter((u) => u.includes('.bin'))).toEqual([]);
    const activePair = [...container.querySelectorAll('[role="radio"]')].find((b) => b.getAttribute('aria-checked') === 'true');
    expect(activePair?.textContent).toBe('de->en'); // still on the old pair

    // Confirm: download then the switch completes (AC-8 semantics).
    selectorButton.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'consent again');
    buttonByText(container, 'Download')!.click();
    await waitFor(container, () => {
      const checked = [...container.querySelectorAll('[role="radio"]')].find((b) => b.getAttribute('aria-checked') === 'true');
      return checked?.textContent === 'de->vi';
    }, 'switch completed');
    expect(!!buttonByText(container, 'Stop')).toBe(true); // no reload, session continues
    expect(container.textContent).not.toContain('Download now?');
  });
});

describe('planModelsForPair corrupt-cache handling (QA D1, issue #10 / AC-15)', () => {
  it('a corrupt cached pack -> actionable error (no throw, no prompt data)', async () => {
    const cache = new FakePackCache();
    const bytes = bytesOf('tinyasr-de');
    // Install a pack, then corrupt the cached bytes in place (like the
    // AC-10 non-regression test) so store.load throws ChecksumMismatch.
    const dl = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, dl).install(descriptor('tinyasr-de'));
    await cache.put('pack:tinyasr-de', new TextEncoder().encode('flipped-bits!!'));

    const manifestFetcherRan = vi.fn();
    const fetchFn = (async () => {
      manifestFetcherRan();
      return new Response(JSON.stringify(ALL_PACKS.map(descriptor)), { status: 200 });
    }) as unknown as typeof fetch;
    const store = new ModelStore(cache, {
      download: async () => {
        throw new Error('planModelsForPair must never download');
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1]);

    const plan = await planModelsForPair({ store, fetchFn }, 'de->en');
    expect(plan.complete).toBe(false);
    expect(plan.offline).toBe(false); // not an offline case: a real, actionable failure
    expect(plan.error).toMatch(/corrupted/i);
    expect(plan.error).toMatch(/retry/i); // actionable copy (AC-15)
    expect(plan.missing).toEqual([]); // no consent prompt data
    expect(manifestFetcherRan).not.toHaveBeenCalled(); // failed before the manifest step
    // The corrupt entry was evicted by the failed load -> the next plan self-heals.
    const retry = await planModelsForPair({ store, fetchFn }, 'de->en');
    expect(retry.offline).toBe(false);
    expect(retry.missing.map((p) => p.id)).toEqual(['tinyasr-de', 'bergamot-de-en']); // now listed as missing
  });
});
