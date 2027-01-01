/**
 * TWO App-level regression suites share this harness:
 *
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
 * Issue #65 — the session-start LLM offer must survive an in-flight pack
 * download: when maybeOfferNativeLlm evaluates while downloadRef.current is
 * truthy, the offer is DEFERRED (not swallowed) and re-fires — as a FRESH
 * decision, exactly once — when the download settles, whether it completes
 * or FAILS.
 *
 * Headless (happy-dom); real App component, real override seam, environment
 * stubbed behind the seams the app already uses (same pattern as
 * tests/model-picker.test.tsx). The #65 suite additionally gates the REAL
 * Downloader (decoder seam) so a pack download can be held mid-stream with
 * the shared download state live, and parks the session boot at getUserMedia
 * so the session-start offer evaluates while that download is in flight —
 * the device race, deterministically.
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

// ---------------------------------------------------------------------------
// Issue #65 test gates: hold a REAL pack download mid-stream (Downloader
// decoder seam) and park the session boot at getUserMedia, so the
// session-start offer deterministically evaluates while a download is in
// flight (the device race from the issue).
// ---------------------------------------------------------------------------
const dl65 = vi.hoisted(() => {
  type Verdict = 'continue' | 'fail';
  const holds: Array<{ resolve: (v: Verdict) => void; result: Promise<Verdict> }> = [];
  return {
    armed: false,
    urlPart: 'llm-qwen3-1.7b-q4',
    holds,
    progressCount: 0,
    /** Queue one hold point; the gated download blocks after its next chunk. */
    queueHold(): { resolve: (v: Verdict) => void; result: Promise<Verdict> } {
      let resolve!: (v: Verdict) => void;
      const result = new Promise<Verdict>((r) => (resolve = r));
      holds.push({ resolve, result });
      return { resolve, result };
    },
  };
});

const boot65 = vi.hoisted(() => ({
  park: false,
  called: false,
  gate: null as null | { promise: Promise<void>; release: () => void },
  arm(): void {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    this.gate = { promise, release };
  },
}));

// Resettable pack cache: WITHOUT IndexedDB (happy-dom has none) the real
// IndexedDbPackCache degrades to a MODULE-LEVEL memory map, which persists
// across every test in this file — packs installed by an earlier test (the
// #62 suite installs tinyasr-de via the consent flow) would leak into the
// next test's plan/consent. Mock it with the same fallback semantics over a
// hoisted map that beforeEach clears.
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
      return undefined; // same as the real headless fallback (no OPFS)
    }
  }
  return { ...actual, IndexedDbPackCache: ResettablePackCache as unknown as typeof actual.IndexedDbPackCache };
});

// Gate the REAL Downloader: for the armed pack URL, re-chunk the streamed
// body so the download blocks mid-flight at test-controlled hold points
// (the shared download progress state stays LIVE while held — exactly the
// device state the session-start offer races against).
vi.mock('../src/models/downloader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/models/downloader')>();
  const RealDownloader = actual.Downloader;
  class GatedDownloader extends RealDownloader {
    override async downloadWithDigest(url: string, opts: DownloadOptions): Promise<DownloadResult> {
      if (!dl65.armed || !url.includes(dl65.urlPart)) return super.downloadWithDigest(url, opts);
      return super.downloadWithDigest(url, {
        ...opts,
        onProgress: (p) => {
          dl65.progressCount++;
          opts.onProgress?.(p);
        },
        decoder: (body: ReadableStream<Uint8Array>) =>
          (async function* () {
            const reader = body.getReader();
            const chunks: Uint8Array[] = [];
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) chunks.push(value);
            }
            const total = chunks.reduce((n, c) => n + c.byteLength, 0);
            const all = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              all.set(c, off);
              off += c.byteLength;
            }
            const half = Math.max(1, Math.floor(all.byteLength / 2));
            yield all.slice(0, half); // chunk 1 -> progress -> download in flight
            const hold = dl65.holds.shift();
            if (hold) {
              const verdict = await hold.result;
              if (verdict === 'fail') throw new Error('simulated connection loss mid-download');
            }
            yield all.slice(half); // the controlled "drip" chunk -> progress again
            const hold2 = dl65.holds.shift();
            if (hold2) {
              const verdict = await hold2.result;
              if (verdict === 'fail') throw new Error('simulated connection loss mid-download');
            }
            // done -> the incremental checksum runs over both chunks
          })(),
      });
    }
  }
  return { ...actual, Downloader: GatedDownloader };
});

import { App } from '../src/app/App';
import { LLM_MT_PACK_ID_1_7B, LLM_MT_PACK_ID_4B, setLlmMtPackOverride } from '../src/models/packIds';
import { resetNativeLlamaProbeForTests, setLlamaCppBridgeForTests } from '../src/mt/llm/nativeLlama';
import type { DownloadOptions, DownloadResult } from '../src/models/downloader';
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

/**
 * The size label the NativeLlmOffer banner renders for manifest bytes —
 * mirrors the component's formatting (GB at/above 1 GiB, MB below).
 */
function gbLabel(bytes: number): string {
  return bytes >= 1024 * 1024 * 1024
    ? `~${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
    : `~${(bytes / (1024 * 1024)).toFixed(0)} MB`;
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
  vi.stubGlobal('Worker', class {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: MessageEvent) => void) | null = null;
    onmessageerror: ((ev: MessageEvent) => void) | null = null;
    postMessage(): void {}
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
    value: {
      getUserMedia: async () => {
        boot65.called = true;
        // Issue #65: park the session boot HERE (before capture.start
        // resolves, i.e. before the session-start offer runs) so the test can
        // drip the held download and release the boot with the download
        // still in flight.
        if (boot65.park && boot65.gate) await boot65.gate.promise;
        return { getTracks: () => [{ stop() {} }] };
      },
    },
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

/**
 * Issue #65 variant: the downloadable 1.7B pack advertises a SMALL size —
 * the downloader preallocates advertised-size buffers, and a 1.28 GB
 * Uint8Array is not feasible headlessly. The asserted banner label is still
 * derived from THIS manifest entry (never hardcoded).
 */
/** The small downloadable 1.7B entry served by stubFetchSmallLlm (see above). */
const SMALL_SERVED_1_7 = new Uint8Array(5 * 1024 * 1024);
SMALL_SERVED_1_7[0] = 0x61;
const SMALL_1_7_ENTRY: ModelPackDescriptor = {
  id: LLM_MT_PACK_ID_1_7B,
  kind: 'llm',
  langs: ['de', 'vi'],
  url: 'https://releases.test/llm-qwen3-1.7b-q4.bin',
  sha256: sha256Hex(SMALL_SERVED_1_7),
  bytes: SMALL_SERVED_1_7.byteLength,
};

function stubFetchSmallLlm(): void {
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
    SMALL_1_7_ENTRY,
    {
      id: LLM_MT_PACK_ID_4B,
      kind: 'llm',
      langs: ['de', 'vi'],
      url: 'https://releases.test/llm-qwen3-4b-q4.bin',
      sha256: sha256Hex(new TextEncoder().encode('bytes-of-4b')),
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
      if (url.includes(LLM_MT_PACK_ID_1_7B)) return new Response(SMALL_SERVED_1_7.slice(0));
      return new Response('', { status: 404 });
    }),
  );
}

/** The #10 consent banner's Download button, scoped so the LLM offer banner's
 * own Download button (also present while an offer is up) can never be hit. */
function consentDownloadButton(container: HTMLElement): HTMLButtonElement | null {
  const consent = container.querySelector('[role="alertdialog"][aria-label="Download language packs"]');
  return (consent ? [...consent.querySelectorAll('button')] : []).find(
    (b) => b.textContent?.trim() === 'Download',
  ) as HTMLButtonElement | null;
}

/** The small-LLM manifest entry the #65 suites assert the banner label against. */
function stubManifest1_7(): ModelPackDescriptor {
  return SMALL_1_7_ENTRY;
}

beforeEach(() => {
  idb65.map.clear(); // fresh pack cache per test (see the mock below)
  resetNativeLlamaProbeForTests();
  // The native llama.cpp plugin is present and functional (offer precondition).
  setLlamaCppBridgeForTests(new FakeLlamaBridge());
  dl65.armed = false;
  dl65.holds.length = 0;
  dl65.progressCount = 0;
  dl65.urlPart = 'llm-qwen3-1.7b-q4';
  boot65.park = false;
  boot65.called = false;
  boot65.gate = null;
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

// ---------------------------------------------------------------------------
// Issue #65: the session-start offer survives an in-flight pack download.
// The harness holds a REAL download mid-stream (gated Downloader decoder)
// and parks the session boot at getUserMedia, so the session-start offer
// deterministically evaluates with downloadRef.current truthy — the exact
// device race from the issue.
// ---------------------------------------------------------------------------

/**
 * Shared #65 driver: fresh app -> de->vi pair via the REAL consent flow ->
 * live session (the #49 session-start offer fires) -> the offered pack's
 * install download started and HELD mid-stream -> the session RESTARTED with
 * its boot PARKED at getUserMedia -> the held download dripped (the shared
 * download state live again) -> the boot released, so the session-start
 * offer evaluates with the download genuinely in flight. Returns the deferred
 * download's second hold (the settle verdict) and the served manifest entry.
 */
async function driveToDeferredInstallOffer(container: HTMLElement): Promise<{
  hold1: { resolve: (v: 'continue' | 'fail') => void };
  hold2: { resolve: (v: 'continue' | 'fail') => void };
  one7: ModelPackDescriptor;
}> {
  await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');
  buttonByText(container, 'de->vi')!.click();
  await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
  buttonByText(container, 'Download')!.click();
  await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'de->vi pair ready (ASR pack cached)');

  // Live session -> the #49 session-start offer fires for the 1.7B pack.
  buttonByText(container, 'Start')!.click();
  const one7 = stubManifest1_7();
  await waitFor(container, () => llmOfferBanners(container).length === 1, 'session-start offer banner');

  // Accept: hold the install download mid-stream (progress live).
  dl65.armed = true;
  const hold1 = dl65.queueHold();
  const hold2 = dl65.queueHold();
  buttonByText(container, 'Download')!.click();
  await waitFor(container, () => dl65.progressCount >= 2, 'install download in flight (initial + chunk-1 progress)');

  // Restart the session while the install is still streaming; park the boot
  // right before the mic opens (i.e. before the session-start offer).
  boot65.park = true;
  boot65.arm();
  buttonByText(container, 'Stop')!.click();
  await waitFor(container, () => !!buttonByText(container, 'Start'), 'session stopped');
  boot65.called = false; // observe THIS boot's getUserMedia (session 1 already called it)
  buttonByText(container, 'Start')!.click();
  await waitFor(container, () => boot65.called, 'session boot parked at getUserMedia');

  // The boot's ensureModels cleared the shared download state; DRIP the held
  // stream so a fresh progress event re-marks the download in flight, THEN
  // release the boot: the session-start offer evaluates with the download
  // genuinely in flight.
  hold1.resolve('continue');
  await waitFor(container, () => dl65.progressCount >= 3, 'drip progress event landed');
  boot65.gate!.release();
  await new Promise((r) => setTimeout(r, 50));
  expect(llmOfferBanners(container)).toHaveLength(0); // deferred — never rendered mid-download
  return { hold1, hold2, one7 };
}

describe('issue #65: session-start offer vs an in-flight download (App wiring)', () => {
  it('AC-1/AC-2: LLM pack download in flight at session-start offer time -> offer deferred, NOT swallowed; a FAILED download settle re-fires it exactly once (manifest bytes)', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetchSmallLlm();
    const container = mountApp();
    const { hold2, one7 } = await driveToDeferredInstallOffer(container);

    // The install download FAILS -> resetForRetry + the settlement hook
    // re-fires the deferred offer as a FRESH decision (guard memo cleared).
    hold2.resolve('fail');
    await waitFor(
      container,
      () => llmOfferBanners(container).length === 1 && (llmOfferBanners(container)[0].textContent?.includes(gbLabel(one7.bytes)) ?? false),
      `deferred offer re-fired after the FAILED download settled (${gbLabel(one7.bytes)})`,
    );
    expect(llmOfferBanners(container)).toHaveLength(1); // exactly once
    expect(llmOfferBanners(container)[0].textContent).toContain(gbLabel(one7.bytes)); // manifest-derived

    // AC-3: dismissal after the late offer -> no same-pack re-offer.
    buttonByText(container, 'Not now')!.click();
    await waitFor(container, () => llmOfferBanners(container).length === 0, 'late offer dismissed');
    expect(llmOfferBanners(container)).toHaveLength(0);
    boot65.park = false; // later boots run at full speed
    buttonByText(container, 'Stop')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'session stopped again');
    buttonByText(container, 'Start')!.click();
    await new Promise((r) => setTimeout(r, 100));
    expect(llmOfferBanners(container)).toHaveLength(0); // session-scoped dismissal holds
  });

  it('AC-3: the download COMPLETES and installs the resolved pack -> the deferred offer re-evaluates fresh and does NOT fire (pack available)', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetchSmallLlm();
    const container = mountApp();
    const { hold2 } = await driveToDeferredInstallOffer(container);

    // The install COMPLETES: the pack publishes (meta + native persist) and
    // the deferred offer re-evaluates FRESH — the resolved pack is now
    // available, so no offer fires (the engine adopt hot-switches instead).
    hold2.resolve('continue');
    await new Promise((r) => setTimeout(r, 200));
    expect(llmOfferBanners(container)).toHaveLength(0);
  });

  it('AC-1: a switch download in flight at session-start offer time -> the offer fires EXACTLY ONCE after the download completes (never mid-download)', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetchSmallLlm();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // (a) de->vi pair ready via the REAL consent flow; NO session yet (so the
    // offer guard is still FRESH — never shown, never dismissed).
    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
    buttonByText(container, 'Download')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'de->vi pair ready');

    // (b) Hold a tinyasr-vi download mid-stream (the pending vi->de switch).
    dl65.urlPart = 'tinyasr-vi';
    dl65.armed = true;
    const hold1 = dl65.queueHold();
    const hold2 = dl65.queueHold();
    buttonByText(container, 'vi->de')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'vi->de consent');
    buttonByText(container, 'Download')!.click();
    await waitFor(container, () => dl65.progressCount >= 2, 'switch download in flight (initial + chunk-1 progress)');

    // (c) Park the boot; start the session (plan complete on de->vi; no
    // session is running yet, so there is nothing to stop).
    boot65.park = true;
    boot65.arm();
    buttonByText(container, 'Start')!.click();
    await waitFor(container, () => boot65.called, 'session boot parked');
    hold1.resolve('continue'); // drip -> progress event #3
    await waitFor(container, () => dl65.progressCount >= 3, 'drip progress event landed');
    boot65.gate!.release();
    await new Promise((r) => setTimeout(r, 50));
    expect(llmOfferBanners(container)).toHaveLength(0); // deferred — never rendered mid-download

    // (d) The switch download COMPLETES (tinyasr-vi installs, the switch
    // applies) -> the deferred offer re-fires for the CURRENT (LLM) pair.
    hold2.resolve('continue');
    const one7 = stubManifest1_7();
    await waitFor(
      container,
      () => llmOfferBanners(container).length === 1 && (llmOfferBanners(container)[0].textContent?.includes(gbLabel(one7.bytes)) ?? false),
      'offer fired exactly once after the download completed',
    );
    expect(llmOfferBanners(container)).toHaveLength(1);
    expect(llmOfferBanners(container)[0].textContent).toContain(gbLabel(one7.bytes));
  });

  it('device toggle workaround (vi->de -> de->vi): the late offer survives BOTH switch-tail re-evaluations — exactly one banner, no duplicate', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetchSmallLlm();
    const container = mountApp();
    const { hold2, one7 } = await driveToDeferredInstallOffer(container);

    // The install download settles (FAILED) -> the deferred offer re-fires.
    hold2.resolve('fail');
    await waitFor(
      container,
      () => llmOfferBanners(container).length === 1 && (llmOfferBanners(container)[0].textContent?.includes(gbLabel(one7.bytes)) ?? false),
      'late offer re-fired',
    );

    // The DEVICE workaround sequence: toggle vi->de, then back de->vi. The
    // switch-tail re-evaluation runs on each toggle; with the offer already
    // shown (the late banner is up) it must NOT duplicate it, and the banner
    // must SURVIVE both toggles.
    boot65.park = false; // later boots run at full speed
    buttonByText(container, 'vi->de')!.click();
    await waitFor(container, () => !!consentDownloadButton(container), 'vi->de consent');
    consentDownloadButton(container)!.click();
    await waitFor(container, () => !!buttonByText(container, 'de->vi'), 'vi->de switch applied');
    expect(llmOfferBanners(container)).toHaveLength(1); // still exactly the one late banner

    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'vi->de'), 'de->vi switch applied');
    expect(llmOfferBanners(container)).toHaveLength(1); // no duplicate after the toggle-back
    expect(llmOfferBanners(container)[0].textContent).toContain(gbLabel(one7.bytes));
    // Let the toggle-back's async pipeline switch settle BEFORE afterEach
    // unstub the globals (its ASR-engine continuation still needs the
    // Worker stub; otherwise it rejects unhandled after the test ends).
    await new Promise((r) => setTimeout(r, 150));
  });
});
