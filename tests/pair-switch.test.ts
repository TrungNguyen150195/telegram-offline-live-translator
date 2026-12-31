// Hot pair switch orchestration (issue-2 follow-up): switching pairs must be
// self-sufficient — packs ensured first (cache-first, gaps downloaded with
// progress), engines re-selected/rebuilt for the new pair, then the AC-8
// pipeline switch. On failure the session stays on the current pair with an
// actionable error (no silent mock-degraded or mixed state).
import { describe, expect, it } from 'vitest';
import { hotSwitchPair, type PairSwitchDeps } from '../src/app/pairSwitch';
import type { SelectionResult } from '../src/engines/selection';
import { selectEngineMode } from '../src/engines/selection';
import { ensurePairModels, fetchPackManifest } from '../src/models/planner';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import { AppError, ErrorCode } from '../src/shared/errors';
import type { DownloadProgress } from '../src/models/downloader';
import type { ModelPackDescriptor, LangPair } from '../src/shared/types';

const probeTrue = async () => true;
const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);

function descriptor(id: string): ModelPackDescriptor {
  return {
    id,
    kind: id.startsWith('tinyasr') ? 'asr' : 'mt',
    langs: id.startsWith('tinyasr') ? ['de'] : ['de', 'en'],
    url: `https://releases.test/${id}.bin`,
    sha256: sha256Hex(bytesOf(id)),
    bytes: bytesOf(id).byteLength,
  };
}

const ALL_PACKS = [
  'tinyasr-de',
  'tinyasr-en',
  'tinyasr-vi',
  'bergamot-de-en',
  'bergamot-en-de',
  'bergamot-en-vi',
  'bergamot-vi-en',
];

/** Real ensurePairModels + selectEngineMode wiring over a fake cache. */
async function harness(seed: string[], opts: { offline?: boolean } = {}) {
  const cache = new FakePackCache();
  const manifest: ModelPackDescriptor[] = ALL_PACKS.map((id) => descriptor(id));

  let fetches = 0;
  const fetchFn = (async () => {
    fetches++;
    if (opts.offline) throw new TypeError('airplane mode');
    return new Response(JSON.stringify(manifest), { status: 200 });
  }) as unknown as typeof fetch;

  for (const id of seed) {
    const bytes = bytesOf(id);
    const dl = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, dl).install(descriptor(id));
  }

  const downloads: string[] = [];

  const ensureModels = async (
    pair: LangPair,
  ): Promise<{ ok: boolean; error: string | null }> => {
    try {
      const store = new ModelStore(cache, {
        download: async (
          url: string,
          dlOpts: { onProgress?: (p: DownloadProgress) => void },
        ) => {
          dlOpts.onProgress?.({ receivedBytes: 1, totalBytes: 1, fraction: 1 });
          return bytesOf(url.split('/').pop()!.replace(/\.bin$/, ''));
        },
      } as unknown as ConstructorParameters<typeof ModelStore>[1]);
      await ensurePairModels(
        store,
        pair,
        () => fetchPackManifest(fetchFn, 'https://manifest.test/manifest.local.json').then(() => manifest),
        fetchFn,
        (id: string) => {
          downloads.push(id);
        },
      );
      return { ok: true, error: null };
    } catch (err) {
      // Mirrors the App's modelGate semantics: offline with cached packs is
      // non-blocking (ok:true); anything else is a blocking error.
      if (err instanceof AppError && err.code === ErrorCode.NetworkOffline) {
        return { ok: true, error: null };
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  return {
    ensureModels,
    store: () => new ModelStore(cache),
    fetches: () => fetches,
    downloads,
  };
}

type Recorder = { calls: string[]; errors: string[] };

function recorderDeps(
  h: Awaited<ReturnType<typeof harness>>,
  rec: Recorder,
  overrides: Partial<PairSwitchDeps> = {},
): PairSwitchDeps {
  return {
    ensureModels: async (p) => {
      rec.calls.push('ensure');
      return h.ensureModels(p);
    },
    selectMode: async (p) => {
      rec.calls.push('select');
      return selectEngineMode(h.store(), p, { probeRuntime: probeTrue });
    },
    currentMode: 'real',
    rebuildContext: (mode) => rec.calls.push(`rebuild:${mode}`),
    applySwitch: async (next) => {
      rec.calls.push(`apply:${next}`);
    },
    reportError: (m) => {
      rec.errors.push(m);
      rec.calls.push('error');
    },
    ...overrides,
  };
}

describe('hotSwitchPair', () => {
  it('(a) switch to de->vi downloads the missing pivot pack, then real engines apply', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en']); // only de->en installed
    const rec: Recorder = { calls: [], errors: [] };

    const ok = await hotSwitchPair(recorderDeps(h, rec), 'de->vi', 'de->en');

    expect(ok).toBe(true);
    // order: packs first, then engine selection, then the pipeline switch
    expect(rec.calls).toEqual(['ensure', 'select', 'apply:de->vi']);
    expect(h.downloads).toContain('bergamot-en-vi'); // the gap was downloaded
    expect(h.fetches()).toBeGreaterThanOrEqual(1); // manifest reached for the gap
    expect(rec.errors).toEqual([]);
  });

  it('(b) offline with missing packs: switch refused, stays on current pair, actionable error', async () => {
    const h = await harness(['tinyasr-de'], { offline: true }); // de->en incomplete
    const rec: Recorder = { calls: [], errors: [] };

    const ok = await hotSwitchPair(recorderDeps(h, rec), 'de->en', 'de->vi');

    expect(ok).toBe(false);
    expect(rec.calls).toEqual(['ensure', 'select', 'error']); // refused before rebuild/apply
    expect(rec.errors[0]).toMatch(/bergamot-de-en/);
    expect(rec.errors[0]).toMatch(/reconnect|retry/i);
  });

  it('(b2) blocking model-gate failure refuses the switch before selection', async () => {
    const rec: Recorder = { calls: [], errors: [] };
    const deps = recorderDeps(
      await harness([]),
      rec,
      { ensureModels: async () => ({ ok: false, error: 'Manifest fetch failed: HTTP 500' }) },
    );

    const ok = await hotSwitchPair(deps, 'en->de', 'de->en');

    expect(ok).toBe(false);
    expect(rec.calls).toEqual(['error']);
    expect(rec.errors[0]).toBe('Manifest fetch failed: HTTP 500');
  });

  it('(c) all packs cached: zero downloads, no rebuild, switch applies', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en', 'tinyasr-en', 'bergamot-en-de']);
    const rec: Recorder = { calls: [], errors: [] };

    const ok = await hotSwitchPair(recorderDeps(h, rec), 'en->de', 'de->en');

    expect(ok).toBe(true);
    expect(h.fetches()).toBe(0); // cache-first: zero network
    expect(h.downloads).toEqual([]);
    expect(rec.calls).toEqual(['ensure', 'select', 'apply:en->de']); // no rebuild
  });

  it('mode change (real -> mock, e.g. runtimes gone) rebuilds the context, then switches', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en', 'tinyasr-en', 'bergamot-en-de']);
    const rec: Recorder = { calls: [], errors: [] };
    const deps = recorderDeps(h, rec, {
      selectMode: async () => ({ mode: 'mock', missingPacks: [] }),
    });

    const ok = await hotSwitchPair(deps, 'en->de', 'de->en');

    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'rebuild:mock', 'apply:en->de']);
  });

  it('same-pair switch is a no-op (true, no work)', async () => {
    const boom = () => {
      throw new Error('must not be called');
    };
    const ok = await hotSwitchPair(
      {
        ensureModels: async () => boom(),
        selectMode: async () => boom(),
        currentMode: 'real',
        rebuildContext: boom,
        applySwitch: async () => boom(),
        reportError: () => undefined,
      },
      'de->en',
      'de->en',
    );
    expect(ok).toBe(true);
  });
});

describe('hotSwitchPair — MT engine kind rebuild (#44 D1 fix)', () => {
  it('en pair -> de<->vi (both real) rebuilds the context with the LLM selection', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en', 'tinyasr-vi']);
    const rec: Recorder = { calls: [], errors: [] };
    const rebuilt: unknown[] = [];
    const ok = await hotSwitchPair(
      recorderDeps(h, rec, {
        currentMode: 'real',
        currentMtEngine: undefined, // context built for the en pair (Bergamot-only)
        selectMode: async () => {
          rec.calls.push('select');
          return { mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' } as SelectionResult;
        },
        rebuildContext: (mode, selection) => {
          rec.calls.push(`rebuild:${mode}`);
          rebuilt.push(selection);
        },
      }),
      'de->vi',
      'de->en',
    );
    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'select', 'rebuild:real', 'apply:de->vi']);
    expect(rebuilt[0]).toEqual({ mode: 'real', missingPacks: [], mtEngine: 'llm-webgpu' });
  });

  it('de<->vi -> en pair (both real) rebuilds back to the Bergamot context', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en', 'tinyasr-en']);
    const rec: Recorder = { calls: [], errors: [] };
    const ok = await hotSwitchPair(
      recorderDeps(h, rec, {
        currentMode: 'real',
        currentMtEngine: 'llm-webgpu',
        selectMode: async () => {
          rec.calls.push('select');
          return { mode: 'real', missingPacks: [] } as SelectionResult;
        },
      }),
      'de->en',
      'de->vi',
    );
    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'select', 'rebuild:real', 'apply:de->en']);
  });

  it('same MT engine kind does NOT rebuild (no churn within a kind)', async () => {
    const h = await harness(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi', 'tinyasr-vi']);
    const rec: Recorder = { calls: [], errors: [] };
    const ok = await hotSwitchPair(
      recorderDeps(h, rec, {
        currentMode: 'real',
        currentMtEngine: 'llm-cpu',
        selectMode: async () => {
          rec.calls.push('select');
          return { mode: 'real', missingPacks: [], mtEngine: 'llm-cpu' } as SelectionResult;
        },
      }),
      'vi->de',
      'de->vi',
    );
    expect(ok).toBe(true);
    expect(rec.calls).toEqual(['ensure', 'select', 'apply:vi->de']);
  });
});
