/**
 * Issue #65 follow-up (device QA, instrumented build) — the de<->vi session
 * with the Qwen3 4B override and the 4B pack NOT installed:
 *
 *   - the engine chain attempted the BERGAMOT PIVOT for de<->vi and failed on
 *     the missing 'bergamot-de-en' leg (a pack the de<->vi LLM path NEVER
 *     downloads) before landing on the Apple native bridge;
 *   - the badge mislabeled the active engine as "engine: Bergamot" while the
 *     Apple TranslationBridge was the engine actually translating;
 *   - a transient native translate crash ("LAST-CRASH: native: translate…")
 *     permanently killed translations (the fallback chain never retried the
 *     working primary);
 *   - the boot must settle with the offer still firing (the #65 deferral).
 *
 * Headless (happy-dom); REAL App + REAL engine context/fallback chain + REAL
 * pipeline. Two seams are faked: the ASR engine emits a scripted final
 * segment (headless CI has no WASM/mic), and the TranslationBridge is a
 * scripted Capacitor fake (crash-once then recover, mirroring the device).
 */

/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';

// The scripted Apple TranslationBridge: supported (the tier engages, exactly
// like the device) with a per-call script. Default: always works.
const bridge65 = vi.hoisted(() => ({
  script: [] as Array<'crash' | 'ok'>,
  translateCalls: 0,
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    registerPlugin: (name: string) => {
      if (name === 'TranslationBridge') {
        return {
          isSupported: async () => ({ supported: true }),
          translate: async (opts: { text: string; from: string; to: string }) => {
            bridge65.translateCalls++;
            const verdict = bridge65.script.length > 0 ? bridge65.script.shift()! : 'ok';
            if (verdict === 'crash') {
              throw new Error('ABORT: Translation framework crash (simulated device jetsam)');
            }
            return { text: `[native:${opts.from}->${opts.to}] ${opts.text}` };
          },
        };
      }
      return actual.registerPlugin(name);
    },
  };
});

// Resettable pack cache: WITHOUT IndexedDB (happy-dom has none) the real
// IndexedDbPackCache degrades to a MODULE-LEVEL memory map, which persists
// across every test in this file (an earlier test's installed packs would
// suppress the next test's consent flow). Same fallback semantics, cleared
// per test.
const idb65 = vi.hoisted(() => ({ map: new Map<string, Uint8Array>() }));

vi.mock('../src/models/idbPackCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/models/idbPackCache')>();
  class ResettablePackCache {
    async put(key: string, data: Uint8Array): Promise<void> {
      idb65.map.set(key, data);
    }
    async get(key: string): Promise<Uint8Array | undefined> {
      return idb65.map.get(key);
    }
    async delete(key: string): Promise<boolean> {
      return idb65.map.delete(key);
    }
    async keys(): Promise<string[]> {
      return [...idb65.map.keys()];
    }
    async getFile(): Promise<File | undefined> {
      return undefined;
    }
  }
  return { ...actual, IndexedDbPackCache: ResettablePackCache as unknown as typeof actual.IndexedDbPackCache };
});

// The ASR seam: a scripted engine that finalizes one segment shortly after
// creation (the pipeline then runs the REAL MT path: getMt -> the fallback
// chain). Without this, headless CI has no WASM and getMt is never reached.
vi.mock('../src/asr/real', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/asr/real')>();
  class ScriptedAsrEngine {
    readonly language: Lang;
    private disposed = false;
    constructor(lang: Lang, cb: { onFinal: (id: string, text: string, s: number | null, e: number | null) => void }) {
      this.language = lang;
      setTimeout(() => {
        if (!this.disposed) cb.onFinal('seg-scripted', 'Ich habe einen Hund', 0, 1000);
      }, 30);
    }
    feed(): void {}
    async reset(): Promise<void> {}
    dispose(): void {
      this.disposed = true;
    }
  }
  return { ...actual, RealAsrEngine: ScriptedAsrEngine as unknown as typeof actual.RealAsrEngine };
});

import { App } from '../src/app/App';
import { LLM_MT_PACK_ID_4B, setLlmMtPackOverride } from '../src/models/packIds';
import { resetNativeLlamaProbeForTests, setLlamaCppBridgeForTests } from '../src/mt/llm/nativeLlama';
import { setNativeBridgeForTests } from '../src/mt/native/nativeEngine';
import { FakeLlamaBridge } from './fakeLlamaBridge';
import { sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';
import type { Lang } from '../src/shared/types';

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

function stubCapabilities(): void {
  vi.stubGlobal('Worker', class {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: MessageEvent) => void) | null = null;
    onmessageerror: ((ev: MessageEvent) => void) | null = null;
    postMessage(data?: unknown): void {
      // The Bergamot MT worker handshake: the real worker replies {type:'ready'}
      // once the glue/wasm boot; the scripted stub replies immediately so the
      // fallback chain reaches the PACK check (exactly where the device failed).
      if ((data as { type?: string } | undefined)?.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } } as MessageEvent));
      }
    }
    terminate(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
    dispatchEvent(): boolean {
      return false;
    }
  });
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

/**
 * Manifest + fetch: tinyasr-de downloadable; BOTH Bergamot pivot legs present
 * in the manifest (the pre-fix bogus hop triggers their on-demand download —
 * observable!); the 4B pack advertised (the offer bytes) but NEVER installed.
 */
const ALL_PACKS = ['tinyasr-de', 'tinyasr-en', 'tinyasr-vi', 'bergamot-de-en', 'bergamot-en-de', 'bergamot-en-vi', 'bergamot-vi-en'];

function stubFetch(): void {
  const manifest: ModelPackDescriptor[] = [
    ...ALL_PACKS.map((id) => {
      const bytes = new TextEncoder().encode(`bytes-of-${id}`);
      return {
        id,
        kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
        langs: id.startsWith('tinyasr') ? ['de'] : ['de', 'en'],
        url: `https://releases.test/${id}.bin`,
        sha256: sha256Hex(bytes),
        bytes: bytes.byteLength,
      } satisfies ModelPackDescriptor;
    }),
    {
      id: LLM_MT_PACK_ID_4B,
      kind: 'llm',
      langs: ['de', 'vi'],
      url: 'https://releases.test/llm-qwen3-4b-q4.bin',
      sha256: sha256Hex(new TextEncoder().encode('bytes-of-4b')),
      bytes: 2497280256,
    },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('manifest.local.json')) return new Response('', { status: 404 });
      if (url.includes('manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (init?.method === 'HEAD') return new Response('', { status: 404 });
      const id = url.split('/').pop()?.replace(/\.bin$/, '');
      if (id && ALL_PACKS.includes(id)) {
        return new Response(new TextEncoder().encode(`bytes-of-${id}`), { status: 200 });
      }
      return new Response('', { status: 404 });
    }),
  );
}

const containers: HTMLElement[] = [];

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

function badge(container: HTMLElement): string | null {
  return container.querySelector('.engine-badge')?.textContent ?? null;
}

function engineErrorBanner(container: HTMLElement): string | null {
  return [...container.querySelectorAll('.banner')].map((b) => b.textContent ?? '').find((t) => t.includes('unavailable') || t.includes('not installed')) ?? null;
}

async function waitFor(container: HTMLElement, pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${what}; container: ${container.textContent?.slice(0, 400)}; body: ${document.body.textContent?.slice(0, 1600)}`);
}

beforeEach(() => {
  idb65.map.clear();
  resetNativeLlamaProbeForTests();
  setLlamaCppBridgeForTests(new FakeLlamaBridge());
  bridge65.script = [];
  bridge65.translateCalls = 0;
  setLlmMtPackOverride(LLM_MT_PACK_ID_4B); // the 4B override (the device sequence)
});

afterEach(() => {
  for (const c of containers) render(null, c);
  containers.length = 0;
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).Telegram;
  setLlamaCppBridgeForTests(undefined);
  setNativeBridgeForTests(undefined);
  resetNativeLlamaProbeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLlmMtPackOverride(null);
});

describe('issue #65 follow-up: de<->vi boot with the 4B pack missing (device trace)', () => {
  it('boot settles, translations land on the Apple bridge, the badge NEVER mislabels Bergamot, the pivot legs are never downloaded, and the 4B offer still fires', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // de->vi: consent for the ASR pack only (the #44 native path), then the session.
    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
    buttonByText(container, 'Download')!.click();
    // The picker (rendered only for LLM pairs) is the switch-applied signal —
    // the bare 'Start' button exists in every render and must never be used
    // as a settle point (a Start tap racing the switch boots the STALE pair).
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'pair ready (switch applied)');

    // START (the device freeze point) — the boot must settle.
    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started (boot settled)');

    // The scripted ASR finalizes a segment -> the REAL MT path runs: getMt ->
    // the LLM-first chain (the 4B pack MISSING) -> ... -> the Apple bridge.
    await waitFor(
      container,
      () => (container.textContent?.includes('[native:de->vi]') ?? false),
      'translation rendered via the Apple bridge fallback',
    );

    // RC-2: the badge reflects the ACTIVE engine (the Apple bridge), never the
    // bogus intermediate 'Bergamot' hop.
    expect(badge(container)).toContain('Apple · Native');
    expect(badge(container)).not.toContain('Bergamot');

    // RC-1: the honest error names the MISSING LLM pack, not the pivot leg.
    const err = engineErrorBanner(container);
    expect(err).toBeTruthy();
    expect(err).toContain('llm-qwen3-4b-q4');
    expect(err).not.toContain('bergamot-de-en');

    // RC-1b: the bogus hop must not trigger the on-demand pivot-legs download.
    expect(container.textContent).not.toContain('Downloading bergamot-de-en');

    // The #65/#49 offer still fired for the missing 4B pack (manifest bytes) —
    // EXACTLY ONCE (the #66 deferral machinery must not duplicate it after the
    // boot settles).
    await waitFor(
      container,
      () => [...container.querySelectorAll('[role="status"]')].some((el) =>
        el.textContent?.includes('on-device LLM engine') && el.textContent.includes('~2.3 GB'),
      ),
      '4B offer banner (manifest bytes)',
    );
    const offerBanners = [...container.querySelectorAll('[role="status"]')].filter((el) =>
      el.textContent?.includes('on-device LLM engine'),
    );
    expect(offerBanners).toHaveLength(1);
  });

  it('a TRANSIENT native translate crash does not kill translations: the chain flips back to the primary and the SAME segment recovers on the Apple bridge', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    bridge65.script = ['crash']; // the device's "LAST-CRASH: native: translate…" moment
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
    buttonByText(container, 'Download')!.click();
    // The picker (rendered only for LLM pairs) is the switch-applied signal —
    // the bare 'Start' button exists in every render and must never be used
    // as a settle point (a Start tap racing the switch boots the STALE pair).
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'pair ready (switch applied)');

    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started');

    // Segment 1: the native crash -> the fallback tiers fail through honestly
    // (missing 4B pack / missing pivot legs) -> the chain flips BACK to the
    // working primary and retries WITHIN the same segment — no hang, no
    // permanently dead translations.
    await waitFor(container, () => bridge65.translateCalls >= 2, 'second translate attempt (primary retry)');
    await waitFor(
      container,
      () => (container.textContent?.includes('[native:de->vi]') ?? false),
      'translation recovered on the Apple bridge',
    );

    // The recovery is real: the retry's translation IS the segment's caption.
    expect(container.textContent).toContain('Ich habe einen Hund');
    expect(container.textContent).toContain('[native:de->vi]');

    // RC-2 (again, post-crash): the badge reflects the ACTIVE engine — never
    // the bogus intermediate 'Bergamot' hop the inner fallback announced.
    expect(badge(container)).toContain('Apple · Native');
    expect(badge(container)).not.toContain('Bergamot');

    // No hang residue: the 30s MT timeout never had to fire for this segment.
    expect(container.textContent).not.toContain('did not complete within');
  });
});
