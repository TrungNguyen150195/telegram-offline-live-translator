/**
 * Issue #49 rework round 1 — non-blocking LLM pack OFFER (user-approved):
 * decision matrix, session-scoped guard, the accept path (existing streaming
 * download -> native persist per OQ-2 -> hot-switch to 'llm-native' with
 * AC-8 stale-drop), and the failure paths. All headless with fakes.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  adoptNativeLlmEngine,
  installNativeLlmPack,
  NativeLlmOfferGuard,
  shouldOfferNativeLlm,
} from '../src/app/nativeLlmOffer';
import { resetNativeLlamaProbeForTests, setLlamaCppBridgeForTests } from '../src/mt/llm/nativeLlama';
import { FakeLlamaBridge } from './fakeLlamaBridge';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import { resolveLlmMtPackId } from '../src/models/packIds';
// Issue #57: the runtime chain exercises the RESOLVED LLM pack (rollout
// gate off -> llm-qwen3-1.7b-q4; the #57 RAM-threshold/override matrix
// lives in llm-pack-selection.test.ts).
const RESOLVED_LLM_MT_PACK_ID = resolveLlmMtPackId();
import { AsrPipeline } from '../src/asr/pipeline';
import { LatencyRecorder } from '../src/shared/latency';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { EngineMode, SelectionResult } from '../src/engines/selection';
import type { DownloadProgress } from '../src/models/downloader';
import type { Lang, ModelPackDescriptor, LangPair } from '../src/shared/types';

const bytesOf = (id: string) => new TextEncoder().encode(`bytes-of-${id}`);
const llmSha = sha256Hex(bytesOf(RESOLVED_LLM_MT_PACK_ID));

function llmPackDescriptor(): ModelPackDescriptor {
  return {
    id: RESOLVED_LLM_MT_PACK_ID,
    kind: 'llm',
    langs: ['de', 'vi'],
    url: `https://releases.test/${RESOLVED_LLM_MT_PACK_ID}`,
    sha256: llmSha,
    bytes: bytesOf(RESOLVED_LLM_MT_PACK_ID).byteLength,
  };
}

beforeEach(() => {
  resetNativeLlamaProbeForTests();
  setLlamaCppBridgeForTests(undefined);
});

// ---------------------------------------------------------------------------
// Offer decision (pure)
// ---------------------------------------------------------------------------
describe('shouldOfferNativeLlm — decision matrix', () => {
  const offerDeps = { llmEnabled: true, nativeSupported: true, packAvailable: false, online: true };

  it('offers when a de<->vi session runs, plugin present, pack missing, online', () => {
    expect(shouldOfferNativeLlm(offerDeps, 'de->vi')).toBe('offer');
    expect(shouldOfferNativeLlm(offerDeps, 'vi->de')).toBe('offer');
  });

  it('NOT offered for non-LLM pairs (en pairs stay Bergamot-only)', () => {
    expect(shouldOfferNativeLlm(offerDeps, 'de->en')).toBe('not-llm-pair');
    expect(shouldOfferNativeLlm(offerDeps, 'en->de')).toBe('not-llm-pair');
  });

  it('NOT offered when the flag is off (opt-out keeps Bergamot-only, AC-NLM-13)', () => {
    expect(shouldOfferNativeLlm({ ...offerDeps, llmEnabled: false }, 'de->vi')).toBe('flag-off');
  });

  it('NOT offered when the native plugin probe fails (plain web)', () => {
    expect(shouldOfferNativeLlm({ ...offerDeps, nativeSupported: false }, 'de->vi')).toBe('plugin-unavailable');
  });

  it('NOT offered when the pack is already available — either storage', () => {
    // natively persisted (post-handoff state) or still web-cached
    expect(shouldOfferNativeLlm({ ...offerDeps, packAvailable: true }, 'de->vi')).toBe('pack-available');
  });

  it('NOT offered offline (AC-DL-6: nothing to consent to)', () => {
    expect(shouldOfferNativeLlm({ ...offerDeps, online: false }, 'de->vi')).toBe('offline');
  });
});

// ---------------------------------------------------------------------------
// Session-scoped guard (neural-voice offer pattern)
// ---------------------------------------------------------------------------
describe('NativeLlmOfferGuard — session scoping', () => {
  it('offer shown once; dismissal suppresses for the rest of the session', () => {
    const guard = new NativeLlmOfferGuard();
    expect(guard.canOffer()).toBe(true);
    guard.markOffered();
    expect(guard.offerShown).toBe(true);
    guard.dismiss();
    expect(guard.canOffer()).toBe(false); // never re-offer this session
  });

  it('a FAILED install may re-fire, but a prior dismissal still wins', () => {
    const guard = new NativeLlmOfferGuard();
    guard.markOffered();
    guard.resetForRetry(); // install failed
    expect(guard.offerShown).toBe(false);
    expect(guard.canOffer()).toBe(true); // may re-offer
    guard.dismiss();
    expect(guard.canOffer()).toBe(false); // user said no — no more offers
  });
});

// ---------------------------------------------------------------------------
// Issue #62: an override to a DIFFERENT missing pack supersedes the
// shown/dismissed memo (explicit user intent); same-pack stays suppressed.
// ---------------------------------------------------------------------------
describe('NativeLlmOfferGuard — override pack change (issue #62)', () => {
  it('pack change resets both the shown memo and a prior dismissal', () => {
    const guard = new NativeLlmOfferGuard();
    guard.markOffered('llm-qwen3-1.7b-q4');
    guard.dismiss();
    expect(guard.canOffer()).toBe(false); // dismissed
    guard.resetForPackChange('llm-qwen3-4b-q4'); // NEW pack -> re-offer allowed
    expect(guard.canOffer()).toBe(true);
    expect(guard.offerShown).toBe(false);
  });

  it('same-pack re-selection does NOT reset a dismissal (no re-offer spam)', () => {
    const guard = new NativeLlmOfferGuard();
    guard.markOffered('llm-qwen3-4b-q4');
    guard.dismiss();
    guard.resetForPackChange('llm-qwen3-4b-q4'); // same pack -> memo holds
    expect(guard.canOffer()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Accept path part 1: existing download pipeline -> native persist (OQ-2)
// ---------------------------------------------------------------------------
describe('installNativeLlmPack — accept path', () => {
  /** Fake streaming downloader: reports progress, returns the pack bytes. */
  function fakeDownloader() {
    return {
      download: async (_url: string, opts: { onProgress?: (p: DownloadProgress) => void }) => {
        opts.onProgress?.({ receivedBytes: 1, totalBytes: 1, fraction: 1 });
        return bytesOf(RESOLVED_LLM_MT_PACK_ID);
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1];
  }

  async function offerableStore() {
    const cache = new FakePackCache();
    return { cache, store: new ModelStore(cache, fakeDownloader()) };
  }

  it('downloads via the streaming pipeline, persists natively, deletes web bytes (OQ-2)', async () => {
    const bridge = new FakeLlamaBridge();
    setLlamaCppBridgeForTests(bridge);
    const { cache, store } = await offerableStore();
    const progress: DownloadProgress[] = [];
    const result = await installNativeLlmPack({
      store,
      fetchManifest: async () => [llmPackDescriptor()],
      onProgress: (p) => progress.push(p),
      // default persistAfterInstall = the REAL persistLlmPackToNative
    });
    expect(progress.length).toBeGreaterThan(0); // #46-style progress reports
    expect(result).toEqual({ ok: true, error: null });
    // streaming install happened (meta exists), then the native handoff:
    expect(await store.getMeta(RESOLVED_LLM_MT_PACK_ID)).toBeDefined();
    // OQ-2: web GGUF bytes deleted after the VERIFIED persist, meta kept
    expect(await cache.get(`pack:${RESOLVED_LLM_MT_PACK_ID}`)).toBeUndefined();
    expect(bridge.files.get(RESOLVED_LLM_MT_PACK_ID)).toEqual(bytesOf(RESOLVED_LLM_MT_PACK_ID));
  });

  it('reports a missing manifest pack through the existing taxonomy', async () => {
    const { store } = await offerableStore();
    const result = await installNativeLlmPack({ store, fetchManifest: async () => [] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('missing from the release manifest');
  });

  it('network drop mid-download -> mapped actionable error, offer may re-fire', async () => {
    const failingStore = new ModelStore(new FakePackCache(), {
      download: async () => {
        throw new TypeError('network dropped');
      },
    } as unknown as ConstructorParameters<typeof ModelStore>[1]);
    const result = await installNativeLlmPack({
      store: failingStore,
      fetchManifest: async () => [llmPackDescriptor()],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('You can retry later'); // gateErrorMessage taxonomy
  });

  it('native persist failure still reports ok (pack stays web-cached, wllama path)', async () => {
    const bridge = new FakeLlamaBridge();
    bridge.failChunkAt = 0; // I/O failure during the handoff
    setLlamaCppBridgeForTests(bridge);
    const { cache, store } = await offerableStore();
    const result = await installNativeLlmPack({ store, fetchManifest: async () => [llmPackDescriptor()] });
    expect(result.ok).toBe(true); // the download itself succeeded
    expect(await cache.get(`pack:${RESOLVED_LLM_MT_PACK_ID}`)).toEqual(bytesOf(RESOLVED_LLM_MT_PACK_ID)); // web copy kept
  });
});

// ---------------------------------------------------------------------------
// Accept path part 2: hot-switch to 'llm-native' without a session restart
// ---------------------------------------------------------------------------
describe('adoptNativeLlmEngine — hot-switch wiring', () => {
  const selectionOf = (mtEngine: SelectionResult['mtEngine']): SelectionResult => ({
    mode: 'real' as EngineMode,
    missingPacks: [],
    ...(mtEngine ? { mtEngine } : {}),
  });

  it('rebuilds the context + applies the same-pair engine rebuild; indicator via rebuild', async () => {
    const rebuilt: Array<[EngineMode, SelectionResult]> = [];
    const applied: LangPair[] = [];
    const errors: string[] = [];
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi',
      selectMode: async () => selectionOf('llm-native'),
      rebuildContext: (mode, selection) => rebuilt.push([mode, selection]),
      applyEngineRebuild: async (p) => {
        applied.push(p);
      },
      reportError: (m) => errors.push(m),
    });
    expect(ok).toBe(true);
    expect(rebuilt).toEqual([['real', selectionOf('llm-native')]]);
    expect(applied).toEqual(['de->vi']);
    expect(errors).toEqual([]);
  });

  it('selection NOT llm-native after the download -> actionable error, session untouched', async () => {
    const rebuilt: unknown[] = [];
    const applied: LangPair[] = [];
    const errors: string[] = [];
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi',
      selectMode: async () => selectionOf('native'), // Apple bridge still picked
      rebuildContext: (mode, selection) => rebuilt.push([mode, selection]),
      applyEngineRebuild: async (p) => {
        applied.push(p);
      },
      reportError: (m) => errors.push(m),
    });
    expect(ok).toBe(false);
    expect(rebuilt).toEqual([]);
    expect(applied).toEqual([]); // the session stays on the current engine
    expect(errors[0]).toContain('not available after the download');
  });

  it('D1: session pair changed during the download -> SILENT no-op (stale pair never applied)', async () => {
    const rebuilt: unknown[] = [];
    const applied: LangPair[] = [];
    const errors: string[] = [];
    const livePair = { current: 'en->de' as LangPair }; // the session moved on mid-download
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi', // the pair captured at ACCEPT time (stale)
      currentPair: () => livePair.current,
      selectMode: async () => selectionOf('llm-native'), // would succeed — but must never run
      rebuildContext: (mode, selection) => rebuilt.push([mode, selection]),
      applyEngineRebuild: async (p) => {
        applied.push(p);
      },
      reportError: (m) => errors.push(m),
    });
    expect(ok).toBe(false);
    expect(rebuilt).toEqual([]); // context NOT rebuilt for the stale pair
    expect(applied).toEqual([]); // pipeline.switchPair('de->vi') NEVER fired
    expect(errors).toEqual([]); // silent skip — the session legitimately moved on
  });

  it('D1: pair unchanged -> adopt proceeds (the guard never blocks the happy path)', async () => {
    const applied: LangPair[] = [];
    const livePair = { current: 'de->vi' as LangPair };
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi',
      currentPair: () => livePair.current,
      selectMode: async () => selectionOf('llm-native'),
      rebuildContext: () => undefined,
      applyEngineRebuild: async (p) => {
        applied.push(p);
      },
      reportError: () => undefined,
    });
    expect(ok).toBe(true);
    expect(applied).toEqual(['de->vi']);
  });

  it('selection failure -> reported through the taxonomy, never an unhandled rejection', async () => {
    const errors: string[] = [];
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi',
      selectMode: async () => {
        throw new Error('selection exploded');
      },
      rebuildContext: () => undefined,
      applyEngineRebuild: async () => undefined,
      reportError: (m) => errors.push(m),
    });
    expect(ok).toBe(false);
    expect(errors[0]).toContain('You can retry later');
  });
});

// ---------------------------------------------------------------------------
// End-to-end accept flow over a REAL pipeline: no stale-duplicate onTranslated
// ---------------------------------------------------------------------------
class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  constructor(public readonly language: Lang) {}
  feed(): void {}
  async reset(): Promise<void> {}
  dispose(): void {}
  emitFinal(id: string, text: string): void {
    this.cb.onFinal(id, text, 0, 10);
  }
}

describe('accept flow over a real pipeline (stale-drop, no double-fire)', () => {
  it('in-flight translation of the OLD engine is dropped on the hot-switch; new engine used after', async () => {
    const flush = () => new Promise((r) => setTimeout(r, 0));
    // Emulates the App wiring: engineRef-like mutable kind + rebuild closure.
    let mtEngineKind: 'native' | 'llm-native' = 'native';
    let engineCounter = 0;
    const translated: Array<{ id: string; text: string; engine: number }> = [];

    const slowMtEngines: Array<{ resolve: (v: string) => void; engine: number }> = [];
    const makeMt = (): MtEngine => {
      engineCounter += 1;
      const engine = engineCounter;
      const translate = (_text: string, from: Lang, to: Lang): Promise<string> =>
        // Slow generation: resolved manually (simulates an in-flight LLM run).
        new Promise<string>((resolve) => {
          slowMtEngines.push({ resolve: (v) => resolve(`${from}>${to}:${v}`), engine });
        });
      return {
        async loadPair() {},
        translate,
        // Direct single-pass path (like LlmMtEngine) — exactly ONE hop per FINAL.
        translateWithTimings: async (text, from, to) => ({
          text: await translate(text, from, to),
          passes: [{ from, to, ms: 0 }],
        }),
      };
    };
    const getMtEngine = async (): Promise<MtEngine> => makeMt();

    const engines: ScriptedAsrEngine[] = [];
    const pipeline = new AsrPipeline({
      getAsrEngine: (p, _generation, cb) => {
        const engine = new ScriptedAsrEngine(p.split('->')[0] as Lang);
        engine.cb = cb;
        engines.push(engine);
        return engine;
      },
      getMtEngine,
      latency: new LatencyRecorder(() => 0),
      onState: () => undefined,
      onTranslated: (segmentId, translatedText) => translated.push({ id: segmentId, text: translatedText, engine: engineCounter }),
    });
    await pipeline.start();

    // Segment 1 is mid-translation when the user accepts the offer.
    engines[0].emitFinal('s1', 'hallo welt');
    await flush();
    expect(slowMtEngines).toHaveLength(1); // translation in flight (old engine)

    // The accept flow: rebuild the context for 'llm-native' + same-pair switch.
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi',
      selectMode: async () => ({ mode: 'real' as EngineMode, missingPacks: [], mtEngine: 'llm-native' }),
      rebuildContext: () => {
        mtEngineKind = 'llm-native'; // indicator flips via the App's rebuild closure
      },
      applyEngineRebuild: async (p) => {
        await pipeline.switchPair(p); // generation bump + stale drop (AC-8)
      },
      reportError: () => undefined,
    });
    expect(ok).toBe(true);
    expect(mtEngineKind).toBe('llm-native');

    // The abandoned generation completes LATE — it must NEVER fire onTranslated.
    slowMtEngines[0].resolve('STALE');
    await flush();
    expect(translated).toEqual([]); // no stale-duplicate caption/speech

    // A fresh segment translates once through the rebuilt ('llm-native') engine:
    // the same-pair switchPair rebuilt the ASR engine (engines[1]).
    expect(engines).toHaveLength(2);
    engines[1].emitFinal('s2', 'guten tag');
    await flush();
    expect(slowMtEngines).toHaveLength(2);
    slowMtEngines[1].resolve('xin chào');
    await flush();
    expect(translated).toHaveLength(1);
    expect(translated[0].text).toBe('de>vi:xin chào');
    pipeline.dispose();
  });
});

describe('D1 regression — accept, switch pair mid-download, adopt must not disturb the new pair', () => {
  it('stale adopt is a no-op; the in-flight translation of the NEW pair completes exactly once', async () => {
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const translated: Array<{ id: string; pair: LangPair; text: string }> = [];
    const pending: Array<{ resolve: (v: string) => void; pair: LangPair }> = [];
    const makeMt = (p: LangPair): MtEngine => {
      const translate = (_text: string, from: Lang, to: Lang): Promise<string> =>
        new Promise<string>((resolve) => {
          pending.push({ resolve: (v) => resolve(`${from}>${to}:${v}`), pair: p });
        });
      return {
        async loadPair() {},
        translate,
        translateWithTimings: async (text, from, to) => ({
          text: await translate(text, from, to),
          passes: [{ from, to, ms: 0 }],
        }),
      };
    };
    const getMtEngine = async (p: LangPair): Promise<MtEngine> => makeMt(p);

    const engines: ScriptedAsrEngine[] = [];
    const pipeline = new AsrPipeline({
      getAsrEngine: (p, _generation, cb) => {
        const engine = new ScriptedAsrEngine(p.split('->')[0] as Lang);
        engine.cb = cb;
        engines.push(engine);
        return engine;
      },
      getMtEngine,
      latency: new LatencyRecorder(() => 0),
      onState: () => undefined,
      onTranslated: (segmentId, translatedText, translatedPair) =>
        translated.push({ id: segmentId, pair: translatedPair, text: translatedText }),
    });
    // Session started on de->vi; the user accepted the offer (download began),
    // then switched to en->de mid-download (the new, LIVE pair).
    await pipeline.start();
    await pipeline.switchPair('en->de');
    engines[1].emitFinal('s1', 'hello world');
    await flush();
    expect(pending).toHaveLength(1); // the NEW pair's translation is in flight
    expect(pending[0].pair).toBe('en->de');

    // The download finishes; the stale adopt continuation must be a NO-OP.
    const livePair = { current: 'en->de' as LangPair };
    const ok = await adoptNativeLlmEngine({
      pair: 'de->vi', // accepted at offer time (stale)
      currentPair: () => livePair.current,
      selectMode: async () => ({ mode: 'real' as EngineMode, missingPacks: [], mtEngine: 'llm-native' }),
      rebuildContext: () => {
        throw new Error('must never rebuild for the stale pair');
      },
      applyEngineRebuild: async () => {
        throw new Error('must never switchPair back to de->vi');
      },
      reportError: () => undefined,
    });
    expect(ok).toBe(false);
    expect(livePair.current).toBe('en->de'); // pipeline stays on the new pair

    // In-flight segments of the NEW pair are never disturbed: the pending
    // en->de translation completes and fires onTranslated exactly once.
    pending[0].resolve('hallo welt');
    await flush();
    expect(translated).toEqual([{ id: 's1', pair: 'en->de', text: 'en>de:hallo welt' }]);
    pipeline.dispose();
  });
});
