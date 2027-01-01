/**
 * Issue #60 — the model picker wires the Qwen3 4B LLM pack opt-in to the #57
 * session-scoped override seam.
 *
 *   - AC-60-1: the picker renders a `Qwen3 4B` entry whose activation calls
 *     setLlmMtPackOverride('llm-qwen3-4b-q4') EXACTLY ONCE per selection; the
 *     default entry clears the override; with no selection the override stays
 *     null and the resolution is unchanged.
 *   - AC-60-2: with the override set, the native-LLM offer flow
 *     (shouldOfferNativeLlm -> installNativeLlmPack) targets
 *     llm-qwen3-4b-q4 with the bytes/sha256 read from the committed manifest.
 *   - AC-60-3: the badge (llmEngineLabel) shows the resolved pack's model
 *     label with the override and reverts when the override clears.
 *   - AC-60-4: no-override non-regression — resolved ids, offer decision and
 *     install bytes are byte-identical to the pre-#60 build.
 *
 * Headless (happy-dom); browser/Telegram/fetch layers stubbed behind the
 * seams the app already uses (same pattern as download-consent.test.tsx).
 */

/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'preact';

// The App's applyLlmPackOverride is the ONLY runtime caller of the override
// seam — record every call so "exactly once per selection" is observable.
const seam = vi.hoisted(() => ({
  calls: [] as (string | null)[],
  actualSet: null as null | ((packId: string | null) => void),
}));

vi.mock('../src/models/packIds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/models/packIds')>();
  seam.actualSet = actual.setLlmMtPackOverride;
  return {
    ...actual,
    setLlmMtPackOverride: (packId: string | null) => {
      seam.calls.push(packId);
      actual.setLlmMtPackOverride(packId);
    },
  };
});

// The native (system Translation) bridge is stubbed so the de<->vi pair
// switch re-selection resolves through the same native-first chain the
// device build uses (issue #44), like download-consent.test.tsx.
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
import { ModelPicker } from '../src/app/components';
import {
  getLlmMtPackOverride,
  LLM_MT_PACK_ID_1_7B,
  LLM_MT_PACK_ID_4B,
  requiredPackIdsForLlm,
  resolveLlmMtPackId,
  setLlmMtPackOverride,
} from '../src/models/packIds';
import { llmEngineLabel } from '../src/engines/context';
import { installNativeLlmPack, shouldOfferNativeLlm } from '../src/app/nativeLlmOffer';
import { resetNativeLlamaProbeForTests } from '../src/mt/llm/nativeLlama';
import { ModelStore } from '../src/models/store';
import { sha256Hex } from './helpers';
import type { ModelPackDescriptor } from '../src/shared/types';

/** The REAL committed manifest — AC-60-2 reads bytes/sha from it (never hardcoded). */
function readManifest(): ModelPackDescriptor[] {
  // process.cwd() (not import.meta.url): under happy-dom the module url is not
  // a file: url. Vitest runs from the repo root.
  return JSON.parse(
    readFileSync(resolve(process.cwd(), 'public/models/manifest.json'), 'utf8'),
  ) as ModelPackDescriptor[];
}

beforeEach(() => {
  resetNativeLlamaProbeForTests();
  seam.calls.length = 0;
  // Reset the real seam WITHOUT recording (the recorder only tracks the
  // picker/App calls under test).
  seam.actualSet?.(null);
});

// ---------------------------------------------------------------------------
// ModelPicker component (pure presentation)
// ---------------------------------------------------------------------------

function mountPicker(overridePackId: string | null): {
  container: HTMLElement;
  selections: (string | null)[];
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const selections: (string | null)[] = [];
  render(
    <ModelPicker
      defaultLabel="Qwen3 1.7B"
      overridePackId={overridePackId}
      enabled={true}
      onSelect={(packId) => selections.push(packId)}
    />,
    container,
  );
  return { container, selections };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) ?? null;
}

describe('ModelPicker (AC-60-1: picker surface)', () => {
  it('renders the default entry and the Qwen3 4B entry; the default is active with no override', () => {
    const { container } = mountPicker(null);
    expect(buttonByText(container, 'Qwen3 1.7B')).toBeTruthy();
    expect(buttonByText(container, 'Qwen3 4B')).toBeTruthy();
    expect(buttonByText(container, 'Qwen3 1.7B')!.getAttribute('aria-checked')).toBe('true');
    expect(buttonByText(container, 'Qwen3 4B')!.getAttribute('aria-checked')).toBe('false');
  });

  it('activating the Qwen3 4B entry fires onSelect(LLM_MT_PACK_ID_4B) EXACTLY ONCE', () => {
    const { container, selections } = mountPicker(null);
    buttonByText(container, 'Qwen3 4B')!.click();
    expect(selections).toEqual([LLM_MT_PACK_ID_4B]);
  });

  it('activating the default entry fires onSelect(null) exactly once (clears the override)', () => {
    const { container, selections } = mountPicker(LLM_MT_PACK_ID_4B);
    expect(buttonByText(container, 'Qwen3 4B')!.getAttribute('aria-checked')).toBe('true');
    buttonByText(container, 'Qwen3 1.7B')!.click();
    expect(selections).toEqual([null]);
  });
});

// ---------------------------------------------------------------------------
// App wiring: real App, real override seam (recorded), stubbed environment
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

/** Fetch stub: manifest + packs served; wasm HEAD probes 404 (mock runtimes). */
function stubFetch(): void {
  const manifest = ALL_PACKS.map((id) => {
    const bytes = new TextEncoder().encode(`bytes-of-${id}`);
    return {
      id,
      kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
      langs: id.startsWith('tinyasr') ? ['de'] : ['de', 'en'],
      url: `https://releases.test/${id}.bin`,
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    } satisfies ModelPackDescriptor;
  });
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

function mountApp(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  render(<App />, container);
  return container;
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
  setLlmMtPackOverride(null);
});

describe('App model picker wiring (AC-60-1, AC-60-3, AC-60-4)', () => {
  it('AC-60-4: with NO selection the picker is absent for en pairs and the override seam is untouched', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // default pair de->en: no model picker, no override, default resolution
    expect(container.textContent).not.toContain('Qwen3 4B');
    expect(getLlmMtPackOverride()).toBeNull();
    expect(seam.calls).toEqual([]);
    expect(resolveLlmMtPackId()).toBe(LLM_MT_PACK_ID_1_7B); // gate off -> 1.7B
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', LLM_MT_PACK_ID_1_7B]);
  });

  it('AC-60-1/AC-60-3: de<->vi pair -> the 4B entry activates the override EXACTLY ONCE; the default entry clears it (badge reverts)', async () => {
    stubTelegram();
    stubCapabilities();
    stubFetch();
    const container = mountApp();
    await waitFor(container, () => !!buttonByText(container, 'Start'), 'ready screen');

    // switch to de->vi (pair switch is #57 behavior: consent -> ASR download)
    buttonByText(container, 'de->vi')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Download'), 'pair-switch consent');
    buttonByText(container, 'Download')!.click();
    await waitFor(container, () => !!buttonByText(container, 'Qwen3 4B'), 'model picker');

    // No override yet — the picker rendered with the default entry active.
    expect(getLlmMtPackOverride()).toBeNull();
    expect(seam.calls).toEqual([]);
    expect(buttonByText(container, 'Default · Qwen3 1.7B')!.getAttribute('aria-checked')).toBe('true');

    // Opt in: exactly ONE setLlmMtPackOverride('llm-qwen3-4b-q4') call.
    buttonByText(container, 'Qwen3 4B')!.click();
    // wait on the DOM (not the seam): preact flushes state updates async
    await waitFor(
      container,
      () => buttonByText(container, 'Qwen3 4B')?.getAttribute('aria-checked') === 'true',
      'picker 4B entry active',
    );
    expect(seam.calls).toEqual([LLM_MT_PACK_ID_4B]);
    expect(getLlmMtPackOverride()).toBe(LLM_MT_PACK_ID_4B);
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', LLM_MT_PACK_ID_4B]);

    // AC-60-3: with the override, the LLM badge resolves the 4B model label.
    expect(llmEngineLabel('llm-webgpu')).toBe('LLM · WebGPU · Qwen3 4B');

    // Default entry: the override clears; resolution + badge revert.
    buttonByText(container, 'Default · Qwen3 1.7B')!.click();
    await waitFor(
      container,
      () => buttonByText(container, 'Qwen3 4B')?.getAttribute('aria-checked') === 'false',
      'picker default entry active again',
    );
    expect(seam.calls).toEqual([LLM_MT_PACK_ID_4B, null]);
    expect(getLlmMtPackOverride()).toBeNull();
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', LLM_MT_PACK_ID_1_7B]);
    expect(llmEngineLabel('llm-webgpu')).toBe('LLM · WebGPU · Qwen3 1.7B');
  });
});

// ---------------------------------------------------------------------------
// Offer flow with the override (AC-60-2) + no-override non-regression (AC-60-4)
// ---------------------------------------------------------------------------

describe('native-LLM offer flow under the override (AC-60-2 / AC-60-4)', () => {
  const offerDeps = { llmEnabled: true, nativeSupported: true, online: true };

  it('AC-60-2: override set -> installNativeLlmPack targets the MANIFEST 4B entry (bytes + sha read from it)', async () => {
    setLlmMtPackOverride(LLM_MT_PACK_ID_4B);
    const manifest = readManifest();
    const fourB = manifest.find((p) => p.id === LLM_MT_PACK_ID_4B);
    expect(fourB).toBeDefined();
    // the pinned 4B entry (AC-57-1a) — asserted, not re-hardcoded as a source
    expect(fourB!.bytes).toBe(2497280256);
    expect(fourB!.sha256).toBe('7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5');

    const installed: ModelPackDescriptor[] = [];
    const store = {
      install: async (pack: ModelPackDescriptor) => {
        installed.push(pack);
      },
    } as unknown as ModelStore;
    const result = await installNativeLlmPack({
      store,
      fetchManifest: async () => manifest,
      persistAfterInstall: async () => true,
    });

    expect(result).toEqual({ ok: true, error: null });
    expect(installed.map((p) => p.id)).toEqual([LLM_MT_PACK_ID_4B]);
    expect(installed[0].bytes).toBe(fourB!.bytes); // from the manifest, not a constant
    expect(installed[0].sha256).toBe(fourB!.sha256);
  });

  it('AC-60-2: the offer DECISION is unchanged — the override only moves WHICH pack is missing', () => {
    // The override-selected 4B pack missing -> the same 'offer' verdict...
    setLlmMtPackOverride(LLM_MT_PACK_ID_4B);
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: false }, 'de->vi')).toBe('offer');
    // ...and a present override-selected pack still suppresses the offer.
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: true }, 'de->vi')).toBe('pack-available');
    // non-LLM pairs are never offered, override or not
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: false }, 'de->en')).toBe('not-llm-pair');
  });

  it('AC-60-4: fresh state (no override) — resolution + offer install stay byte-identical to the pre-#60 build', async () => {
    expect(getLlmMtPackOverride()).toBeNull();
    expect(resolveLlmMtPackId()).toBe(LLM_MT_PACK_ID_1_7B);
    expect(requiredPackIdsForLlm('de->vi')).toEqual(['tinyasr-de', LLM_MT_PACK_ID_1_7B]);
    expect(requiredPackIdsForLlm('vi->de')).toEqual(['tinyasr-vi', LLM_MT_PACK_ID_1_7B]);
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: false }, 'de->vi')).toBe('offer');
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: true }, 'de->vi')).toBe('pack-available');
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: false, online: false }, 'de->vi')).toBe('offline');

    const manifest = readManifest();
    const one7 = manifest.find((p) => p.id === LLM_MT_PACK_ID_1_7B)!;
    const installed: ModelPackDescriptor[] = [];
    const store = {
      install: async (pack: ModelPackDescriptor) => {
        installed.push(pack);
      },
    } as unknown as ModelStore;
    const result = await installNativeLlmPack({
      store,
      fetchManifest: async () => manifest,
      persistAfterInstall: async () => true,
    });

    expect(result).toEqual({ ok: true, error: null });
    expect(installed.map((p) => p.id)).toEqual([LLM_MT_PACK_ID_1_7B]);
    expect(installed[0].bytes).toBe(one7.bytes);
    expect(installed[0].sha256).toBe(one7.sha256);
  });
});
