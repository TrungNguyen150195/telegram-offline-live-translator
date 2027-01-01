/**
 * Issue #62 (QA round-4 one-shot) — App-level regression test for the exact
 * defect interaction QA flagged in rounds 1–3 (DEFECT-1/2/4): with the #49
 * 1.7B offer banner VISIBLE, a model-picker override to the missing Qwen3 4B
 * pack must tear down the stale banner, reset the offer guard's shown memo,
 * and re-fire the offer for the NEW pack — so exactly ONE banner remains and
 * it describes the 4B pack (bytes read from the committed manifest, never
 * hardcoded).
 *
 *   Pre-fix (85242f8): the missing-pack branch resets the guard but never
 *   clears the banner, so maybeOfferNativeLlm early-returns on the truthy
 *   nativeLlmOfferRef and the stale 1.7B banner persists forever.
 *   Post-fix: setNativeLlmOffer(null) + nativeLlmOfferRef.current = null +
 *   resetForPackChange(requiredLlmMtPackId()) ship TOGETHER -> single 4B banner.
 *
 * Headless (happy-dom); real App component, real override seam, environment
 * stubbed behind the seams the app already uses (same pattern as
 * tests/model-picker.test.tsx).
 */

/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'preact';

// The native (system Translation) bridge is stubbed so the de<->vi pair
// session resolves through the same native-first chain the device build uses
// (issue #44), like download-consent.test.tsx / model-picker.test.tsx.
vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    registerPlugin: (name: string) =>
      name === 'TranslationBridge'
        ? {
            isSupported: async () => ({ supported: true }),
            translate: async (opts: { text: string }) => ({ text: `[native] ${opts.text}` }),
          }
        : actual.registerPlugin(name),
  };
});

import { App } from '../src/app/App';
import { LLM_MT_PACK_ID_1_7B, LLM_MT_PACK_ID_4B, setLlmMtPackOverride } from '../src/models/packIds';
import { resetNativeLlamaProbeForTests, setLlamaCppBridgeForTests } from '../src/mt/llm/nativeLlama';
import { FakeLlamaBridge } from './fakeLlamaBridge';
import { sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';

/** The REAL committed manifest — the expected banner bytes are read from it. */
function readManifest(): ModelPackDescriptor[] {
  // process.cwd() (not import.meta.url): under happy-dom the module url is not
  // a file: url. Vitest runs from the repo root.
  return JSON.parse(
    readFileSync(resolve(process.cwd(), 'public/models/manifest.json'), 'utf8'),
  ) as ModelPackDescriptor[];
}

const REAL_MANIFEST = readManifest();
const ONE7 = REAL_MANIFEST.find((p) => p.id === LLM_MT_PACK_ID_1_7B)!;
const FOURB = REAL_MANIFEST.find((p) => p.id === LLM_MT_PACK_ID_4B)!;

/** The NativeLlmOffer banner renders the manifest bytes via this formatting. */
function gbLabel(bytes: number): string {
  return `~${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// ---------------------------------------------------------------------------
// Environment stubs (same pattern as model-picker.test.tsx)
// ---------------------------------------------------------------------------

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

const ALL_PACKS = ['tinyasr-de', 'tinyasr-en', 'tinyasr-vi', 'bergamot-de-en', 'bergamot-en-de', 'bergamot-en-vi', 'bergamot-vi-en'];

/**
 * Fetch stub: manifest + packs served; wasm HEAD probes 404. The manifest
 * INCLUDES the two LLM entries (the session-start offer must find the pack
 * bytes there) with bytes/sha copied from the REAL committed manifest.
 */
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
      id: LLM_MT_PACK_ID_1_7B,
      kind: 'llm',
      langs: ['de', 'vi'],
      url: 'https://releases.test/llm-qwen3-1.7b-q4.bin',
      sha256: ONE7.sha256,
      bytes: ONE7.bytes,
    },
    {
      id: LLM_MT_PACK_ID_4B,
      kind: 'llm',
      langs: ['de', 'vi'],
      url: 'https://releases.test/llm-qwen3-4b-q4.bin',
      sha256: FOURB.sha256,
      bytes: FOURB.bytes,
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

/** The #49 offer banners currently rendered (the neural-voice offer is separate). */
function llmOfferBanners(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="status"]')].filter((el) =>
    el.textContent?.includes('on-device LLM engine'),
  );
}

async function waitFor(_container: HTMLElement, pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${what}; body: ${document.body.textContent?.slice(0, 3000)}`);
}

beforeEach(() => {
  resetNativeLlamaProbeForTests();
  // The native llama.cpp plugin is present and functional (offer precondition).
  setLlamaCppBridgeForTests(new FakeLlamaBridge());
});

afterEach(() => {
  for (const c of containers) render(null, c);
  containers.length = 0;
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).Telegram;
  setLlamaCppBridgeForTests(undefined); // back to the (lazily registered) real bridge
  resetNativeLlamaProbeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLlmMtPackOverride(null);
});

describe('issue #62 round-4: visible-banner override re-offer (App wiring)', () => {
  it('AC-1/AC-4: 1.7B banner visible + 4B missing -> selecting Qwen3 4B leaves EXACTLY ONE banner showing the MANIFEST 4B bytes', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // Live de<->vi session: pair switch -> consent -> download -> session start.
    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
    buttonByText(container, 'Download')!.click();
    // hotSwitchPair applies the pair (the picker appears) only AFTER
    // ensureModels completes — so the picker is visible, the switch (and the
    // tinyasr-de install) has settled.
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'de->vi pair switched (picker visible)');

    // Start the live session (the pair switch alone does not open one):
    // startSession() -> pipeline.start() -> the #49 offer fires for the
    // missing DEFAULT (1.7B) pack.
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'Start button');
    buttonByText(container, 'Start')!.click();
    await waitFor(
      container,
      () => llmOfferBanners(container).some((b) => b.textContent?.includes(gbLabel(ONE7.bytes))),
      `1.7B offer banner (${gbLabel(ONE7.bytes)})`,
    );
    expect(llmOfferBanners(container)).toHaveLength(1);
    expect(llmOfferBanners(container)[0].textContent).toContain(gbLabel(ONE7.bytes));

    // Override to the ALSO-missing 4B pack while the 1.7B banner is visible.
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'model picker');
    buttonByText(container, 'Qwen3 4B')!.click();

    // Exactly ONE offer banner remains and it describes the 4B pack — its
    // size label is derived from the REAL manifest bytes (never hardcoded).
    await waitFor(
      container,
      () => {
        const banners = llmOfferBanners(container);
        return banners.length === 1 && (banners[0].textContent?.includes(gbLabel(FOURB.bytes)) ?? false);
      },
      `single 4B offer banner (${gbLabel(FOURB.bytes)}; manifest bytes ${FOURB.bytes})`,
    );
    expect(llmOfferBanners(container)).toHaveLength(1);
    expect(llmOfferBanners(container)[0].textContent).toContain(gbLabel(FOURB.bytes));
    expect(llmOfferBanners(container)[0].textContent).not.toContain(gbLabel(ONE7.bytes));
  });
});
