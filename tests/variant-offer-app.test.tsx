/**
 * Issue #17 — App-level variant-offer banner state machine (happy-dom).
 * The real App is mounted with the ASR pipeline + neural speaker mocked (the
 * offer trigger is `onTranslated` with a second distinct speaker) and the
 * browser/fetch/cache layers stubbed, so the banner semantics are
 * deterministic:
 *  - AC-1: successful install dismisses the banner (and re-scans routing);
 *  - AC-2: variant already installed -> no banner, even in a FRESH session;
 *  - AC-4: "Not now" dismisses and never re-offers within the session;
 *  - AC-5: failed install -> banner gone, actionable error shown, no
 *    offer+error pair, no re-offer in-session.
 */

/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { App } from '../src/app/App';
import { sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';


// --- mocked seams -----------------------------------------------------------

type AnyPipelineConfig = Record<string, unknown>;
/** The subset of the real pipeline config these tests drive. */
interface AppPipelineConfig {
  onTranslated?(segmentId: string, translatedText: string, translatedPair: string, speakerId?: number): void;
}
const pipelineConfigs: AnyPipelineConfig[] = [];
vi.mock('../src/asr/pipeline', () => ({
  AsrPipeline: class {
    config: AnyPipelineConfig;
    constructor(config: AnyPipelineConfig) {
      this.config = config;
      pipelineConfigs.push(config);
    }
    async start(): Promise<void> {
      // The real pipeline reports the recording phase via onState.
      (this.config.onState as ((s: { captions: unknown[]; phase: string }) => void) | undefined)?.({
        captions: [],
        phase: 'recording',
      });
    }
    async stop(): Promise<void> {}
    handleAudioChunk(): void {}
    setDiarizationEnabled(): void {}
  },
}));

/** Controllable neural-speaker fake the App's wiring consults. */
const neuralState = {
  canSpeak: true,
  installedVoices: 1,
  ids: [] as string[],
  spoken: [] as Array<{ id: string; text: string; lang: string; speakerId?: number }>,
};
vi.mock('../src/speech/neural', () => ({
  createNeuralTtsSpeaker: () => ({
    canSpeak: () => neuralState.canSpeak,
    installedVoices: () => neuralState.installedVoices,
    hasVoiceFor: () => neuralState.canSpeak,
    refreshInstalled: async (list: () => Promise<string[]>) => {
      neuralState.ids = await list();
    },
    speakFinalized: (id: string, text: string, lang: string, speakerId?: number) => {
      neuralState.spoken.push({ id, text, lang, speakerId });
    },
    cancel(): void {},
    reset(): void {},
    enabled: true,
    setEnabled(): void {},
  }),
  createAdaptiveSpeaker: (deps: { neural: { speakFinalized: (id: string, text: string, lang: string, speakerId?: number) => void } }) => ({
    enabled: true,
    setEnabled(): void {},
    hasVoiceFor: () => true,
    reset(): void {},
    cancel(): void {},
    speakFinalized: (id: string, text: string, lang: string, speakerId?: number) => {
      deps.neural.speakFinalized(id, text, lang, speakerId);
    },
  }),
}));

// --- browser/Telegram stubs (same pattern as download-consent.test.tsx) -----

const containers: HTMLElement[] = [];
const REQUIRED_PACKS = ['tinyasr-de', 'bergamot-de-en'];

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

function ttsDescriptor(id: string): ModelPackDescriptor {
  const bytes = new TextEncoder().encode(`bytes-of-${id}`);
  return {
    id,
    kind: 'tts',
    langs: ['en'],
    url: `https://releases.test/${id}.bin`,
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

const ALL_IDS = [...REQUIRED_PACKS, 'tts-en', 'tts-en-2'];

function stubFetch(opts: { failVariant?: boolean } = {}): { packFetches: string[] } {
  const packFetches: string[] = [];
  const manifest = ALL_IDS.map((id) => {
    if (id.startsWith('tinyasr')) return { id, kind: 'asr', langs: ['de'], url: `https://releases.test/${id}.bin`, sha256: sha256Hex(new TextEncoder().encode(`bytes-of-${id}`)), bytes: 1 };
    if (id.startsWith('bergamot')) return { id, kind: 'mt', langs: ['de', 'en'], url: `https://releases.test/${id}.bin`, sha256: sha256Hex(new TextEncoder().encode(`bytes-of-${id}`)), bytes: 1 };
    return ttsDescriptor(id);
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('manifest.local.json')) return new Response('', { status: 404 });
      if (url.includes('manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (init?.method === 'HEAD') return new Response('', { status: 404 });
      const id = url.split('/').pop()?.replace(/\.bin$/, '');
      if (id && ALL_IDS.includes(id)) {
        if (opts.failVariant && id === 'tts-en-2') return new Response('', { status: 404 });
        packFetches.push(id);
        return new Response(new TextEncoder().encode(`bytes-of-${id}`), { status: 200 });
      }
      return new Response('', { status: 404 });
    }),
  );
  return { packFetches };
}

async function seedRequiredPacks(): Promise<void> {
  const cache = await caches.open('model-packs-v1');
  for (const id of REQUIRED_PACKS) {
    const bytes = new TextEncoder().encode(`bytes-of-${id}`);
    await cache.put(
      new Request(`https://local.model-cache/${encodeURIComponent(`pack:${id}`)}`),
      new Response(bytes.slice().buffer as ArrayBuffer),
    );
    await cache.put(
      new Request(`https://local.model-cache/${encodeURIComponent(`meta:${id}`)}`),
      new Response(JSON.stringify({ id, sha256: sha256Hex(bytes), bytes: bytes.byteLength, installedAt: 0 })),
    );
  }
}

function mountApp(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  render(h(App, {}), container);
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

/** Mount, start a cached-pack session, return the pipeline config. */
async function startSession(container: HTMLElement): Promise<AppPipelineConfig> {
  await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');
  buttonByText(container, 'Start')!.click();
  await waitFor(container, () => !!buttonByText(container, 'Stop'), 'session started');
  expect(pipelineConfigs.length).toBeGreaterThan(0);
  return pipelineConfigs[pipelineConfigs.length - 1] as unknown as AppPipelineConfig;
}

async function showOfferBanner(container: HTMLElement): Promise<void> {
  const config = await startSession(container);
  neuralState.canSpeak = true;
  neuralState.installedVoices = 1;
  config.onTranslated!('s2', 'hello there', 'de->en', 2);
  await waitFor(container, () => container.textContent?.includes('extra voice') ?? false, 'variant offer banner');
}

afterEach(() => {
  for (const c of containers) render(null, c);
  containers.length = 0;
  document.body.innerHTML = '';
  delete (window as unknown as Record<string, unknown>).Telegram;
  pipelineConfigs.length = 0;
  neuralState.canSpeak = true;
  neuralState.installedVoices = 1;
  neuralState.ids = [];
  neuralState.spoken = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App variant-offer banner (issue #17)', () => {
  it('AC-1: a successful install dismisses the banner, re-scans the routing view and never re-offers', async () => {
    stubTelegram();
    stubCapabilities();
    const { packFetches } = stubFetch();
    await seedRequiredPacks();
    const container = mountApp();
    await showOfferBanner(container);

    buttonByText(container, 'Download')!.click();

    // Banner dismissed in the same session (was stuck before the fix).
    await waitFor(container, () => !container.textContent?.includes('extra voice'), 'banner dismissed');
    // The download + post-install re-scan really happened.
    expect(packFetches).toContain('tts-en-2');
    expect(neuralState.ids).toContain('tts-en-2');
    // No error banner, no stuck progress (AC-5's "no offer+error pair").
    expect(container.textContent).not.toContain('You can retry later');
    expect(container.textContent).not.toContain('Downloading');
    // A second second-speaker line does NOT re-offer (slot consumed + installed).
    (pipelineConfigs[pipelineConfigs.length - 1] as unknown as AppPipelineConfig).onTranslated!('s3', 'again', 'de->en', 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(container.textContent).not.toContain('extra voice');
  });

  it('AC-2: a variant installed in an EARLIER session is never re-offered (fresh policy + installed state)', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    await seedRequiredPacks();
    // Fresh session (this mount has a brand-new VariantOfferPolicy), but the
    // pack is already installed (persisted ModelStore state).
    neuralState.canSpeak = true;
    neuralState.installedVoices = 2;
    const container = mountApp();
    const config = await startSession(container);

    config.onTranslated!('s2', 'hello there', 'de->en', 2);
    await new Promise((r) => setTimeout(r, 30));

    expect(container.textContent).not.toContain('extra voice'); // suppressed
  });

  it('AC-4: "Not now" dismisses and never re-offers within the session', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    await seedRequiredPacks();
    const container = mountApp();
    await showOfferBanner(container);

    buttonByText(container, 'Not now')!.click();
    await waitFor(container, () => !container.textContent?.includes('extra voice'), 'banner dismissed');

    (pipelineConfigs[pipelineConfigs.length - 1] as unknown as AppPipelineConfig).onTranslated!('s3', 'again', 'de->en', 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(container.textContent).not.toContain('extra voice'); // no in-session re-offer
  });

  it('AC-5: a failed install dismisses the banner, shows the actionable error, and does not re-offer in-session', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch({ failVariant: true });
    await seedRequiredPacks();
    const container = mountApp();
    await showOfferBanner(container);

    buttonByText(container, 'Download')!.click();

    // Banner GONE (was stuck before the fix) — no offer+error pair.
    await waitFor(container, () => !container.textContent?.includes('extra voice'), 'banner dismissed');
    // Actionable AC-15 error banner is shown instead.
    await waitFor(container, () => container.textContent?.includes('You can retry later') ?? false, 'error banner');
    // Progress cleared.
    expect(container.textContent).not.toContain('Downloading');
    // No same-session re-offer (slot consumed; pack still missing).
    (pipelineConfigs[pipelineConfigs.length - 1] as unknown as AppPipelineConfig).onTranslated!('s3', 'again', 'de->en', 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(container.textContent).not.toContain('extra voice');
  });
});
