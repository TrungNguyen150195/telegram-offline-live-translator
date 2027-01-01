/**
 * Mini App root. Orchestration only — all logic lives in testable modules.
 * State map:
 *   boot      -> Telegram init + feature detection (AC-1, AC-13)
 *   auth      -> initData validation (AC-1, AC-2)
 *   models    -> download/progress/install (AC-9, AC-10, AC-15)
 *   session   -> record/stop/captions/pairs (AC-3..AC-8, AC-11)
 *   errors    -> mic denied (AC-12), offline (AC-14), backgrounded (AC-16)
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Capacitor } from '@capacitor/core';
import { initTelegramApp, registerBackgroundingHooks } from '../telegram/webapp';
import { authenticateSession } from '../telegram/session';
import { detectFeatures, probeEnvironment } from '../features/detect';
import { MicCapture } from '../audio/capture';
import { AsrPipeline } from '../asr/pipeline';
import { createEngineContext, type EngineContext } from '../engines/context';
import {
  httpLlmRuntimeProbe,
  httpRuntimeProbe,
  selectEngineMode,
  webGpuProbe as probeWebGpu,
  type EngineMode,
  type SelectionResult,
} from '../engines/selection';
import { ModelStore } from '../models/store';
import { IndexedDbPackCache } from '../models/idbPackCache';
import { clearAllWithNative, persistLlmPackToNative } from '../models/nativePersist';
import { Downloader } from '../models/downloader';
import { LatencyRecorder } from '../shared/latency';
import { ErrorCode, toAppError } from '../shared/errors';
import type { Caption, LangPair } from '../shared/types';
import { CaptionsView, DownloadConsent, LanguageSelector, ModelPicker, NativeLlmOffer, NeuralVoiceOffer, OfflineBanner, SpeechRateSlider, SpeechToggle, StoragePanel } from './components';
import { ensureModelsForPair, gateErrorMessage, planModelsForPair, type PlannedPack } from './modelGate';
import { hotSwitchPair } from './pairSwitch';
import {
  adoptNativeLlmEngine,
  installNativeLlmPack,
  NativeLlmOfferGuard,
  shouldOfferNativeLlm,
} from './nativeLlmOffer';
import { nativeLlamaSupported } from '../mt/llm/nativeLlama';
import { nativeLlmPackAvailable } from '../models/nativePersist';
import { assetUrl } from '../shared/assetUrl';
import { parsePair } from '../shared/languages';
import { createSpeaker } from '../speech/tts';
import { clampSpeechRate, readSpeechRate, writeSpeechRate, type SpeechRateStorage } from '../speech/speechRate';
import { createAdaptiveSpeaker, createNeuralTtsSpeaker, type NeuralTtsSpeaker } from '../speech/neural';
import { fetchManifestWithLocalOverride } from '../models/planner';
import { isLlmPair, neuralTtsPackId, requiredPackIds, requiredPackIdsForLlm, requiredLlmMtPackId, resolveLlmMtPackId, getLlmMtPackOverride, setLlmMtPackOverride } from '../models/packIds';
import { llmMtForPair } from '../mt/llm/llmFlag';
import { llmEngineLabel, llmModelLabel } from '../engines/context';
import { CAPTION_WINDOW_CAP } from '../session/sessionStore';
import { subscribeDiag, getDiagLines, getLastDiagLine, diagLog } from '../shared/diag';
import { TranscriptsStore, transcriptToCaption } from '../session/transcripts';
// Issue #28: memory watchdog (sampler + auto-soft-reload + boot toast).
import {
  BOOT_TOAST_MS,
  clearReloadMarker,
  createMemoryWatchdog,
  productionHeapBytes,
  readReloadMarker,
  safeSessionStorage,
} from './memoryWatchdog';
import type { Lang } from '../shared/types';
import { LlmMtEngine } from '../mt/llm/llmEngine';
import { createWllamaLlmRuntime } from '../mt/llm/wllamaRuntime';

type Screen =
  | { kind: 'loading' }
  | { kind: 'unsupported'; missing: string[] }
  | { kind: 'session-invalid'; reason: string }
  | { kind: 'ready' };

/**
 * Test-only since #32 (clean refresh): no production consumer — boot/pipeline
 * restore was removed. Kept for the storage-only transcripts design and a
 * future history UI; do not delete in this issue.
 *
 * Semantics unchanged from the pre-#32 helper: capped restore of the most
 * recent persisted history for the pair (best-effort; never throws).
 */
export function restoreCaptions(transcripts: TranscriptsStore, forPair: LangPair): Caption[] {
  try {
    return transcripts
      .listRecent(CAPTION_WINDOW_CAP)
      .filter((t) => t.pair === forPair)
      .map(transcriptToCaption);
  } catch {
    return []; // restore is best-effort; never blocks boot or a session
  }
}


/** [diag] on-screen event overlay for device debugging (issue #46). */
function DiagOverlay() {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    const off = subscribeDiag(() => setLines(getDiagLines()));
    return off;
  }, []);
  const last = getLastDiagLine();
  if (!lines.length && !last) return null;
  return (
    <div style={{ position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 99999, background: 'rgba(0,0,0,0.85)', color: '#0f0', fontSize: '9px', fontFamily: 'monospace', padding: '4px', maxHeight: '40vh', overflow: 'hidden' }}>
      {last && <div style={{ color: '#fbbf24' }}>LAST-CRASH: {last}</div>}
      {lines.slice(-8).map((l, i) => <div key={i}>{l}</div>)}
    </div>
  );
}

export function App() {
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });
  const [pair, setPair] = useState<LangPair>('de->en');
  const [captions, setCaptions] = useState<Caption[]>([]);
  const [phase, setPhase] = useState<string>('idle');
  const [micError, setMicError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [download, setDownload] = useState<{ id: string; fraction: number } | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [storageBytes, setStorageBytes] = useState(0);
  const [resumedBanner, setResumedBanner] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [engineMode, setEngineMode] = useState<EngineMode>('mock');
  // Issue #60 (AC-60-1): the model picker's session-scoped override, mirrored
  // from the packIds seam so the picker's active entry re-renders. null = no
  // override — the #57 resolution (override -> rollout gate -> RAM threshold)
  // applies unchanged (AC-60-4); NOT persisted (session scope, see handoff).
  const [llmPackOverride, setLlmPackOverride] = useState<string | null>(() => getLlmMtPackOverride());
  // Issue #44: precise MT engine indicator — "LLM · WebGPU" / "LLM · CPU" /
  // "Bergamot" (LLM fallback) — falls back to the coarse mode when null.
  const [mtEngineLabel, setMtEngineLabel] = useState<string | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [switchingPair, setSwitchingPair] = useState(false);
  // Issue #24 (AC-6): transcript persistence failures surface as an
  // actionable banner — never a crash, and the session continues.
  const [storageError, setStorageError] = useState<string | null>(null);
  // Issue #28 (AC-WD-4): watchdog notice (non-dismissable, ~3 s before the
  // soft reload), boot toast after an auto-reload, and the reload-loop
  // guard's persistent banner (AC-WD-6).
  const [watchdogNotice, setWatchdogNotice] = useState(false);
  const [watchdogToast, setWatchdogToast] = useState<string | null>(null);
  const [watchdogSuppressed, setWatchdogSuppressed] = useState(false);

  // Issue #24: transcript persistence/restore (own namespace, separate from
  // the model cache). Full history is persisted; only the render window
  // (CAPTION_WINDOW_CAP) is ever held in memory.
  const transcriptsRef = useRef<TranscriptsStore | null>(null);
  function transcripts(): TranscriptsStore {
    if (!transcriptsRef.current) transcriptsRef.current = new TranscriptsStore();
    return transcriptsRef.current;
  }

  // Issues #7 + #9: speak finalized translations aloud. The facade routes
  // per-speak: neural Piper voice when the tts-<lang> pack is installed,
  // Web Speech API otherwise. Enabled state + persistence (speech.v1) stay
  // in the Web Speech speaker (AC-TTS-1/AC-NTTS-6 semantics unchanged).
  const [speakOn, setSpeakOn] = useState<boolean | null>(null);
  const [speechHint, setSpeechHint] = useState<string | null>(null);
  const [neuralOffer, setNeuralOffer] = useState<{ lang: Lang; bytes: number } | null>(null);
  // Issue #49 rework round 1 (user-approved): non-blocking, DISMISSIBLE offer
  // of the one-time 484 MB on-device LLM download while a de<->vi session
  // runs on a device with the native llama.cpp plugin. Modeled on the
  // neural-voice offer above (session-scoped guard, never blocks start).
  const [nativeLlmOffer, setNativeLlmOffer] = useState<{ bytes: number } | null>(null);
  const nativeLlmOfferRef = useRef<{ bytes: number } | null>(null);
  nativeLlmOfferRef.current = nativeLlmOffer;
  const nativeLlmOfferGuardRef = useRef(new NativeLlmOfferGuard());
  // Issue #65: an offer evaluation that hit the in-flight-download gate is
  // DEFERRED, not dropped — this flag marks a pending re-evaluation, which
  // the download settlement paths fire via settleLlmOfferDeferral().
  const llmOfferDeferredRef = useRef(false);
  // Issue #10 (AC-DL-1..4): pending download consent. The banner's Download
  // button continues the interrupted start/switch; Cancel just clears the
  // state (no download, current session/pair untouched, retry = try again).
  const [pendingConsent, setPendingConsent] = useState<{
    kind: 'start' | 'switch';
    pair: LangPair;
    packs: PlannedPack[];
    totalBytes: number;
  } | null>(null);
  // QA defect D2 (issue #9): the memoized adaptive speaker captures the FIRST
  // render's offerNeuralVoice/installNeuralVoice closures, whose guards would
  // read stale null offer/download state. These refs always hold the current
  // values so the guards behave correctly from any render's closure.
  const neuralOfferRef = useRef<{ lang: Lang; bytes: number } | null>(null);
  const downloadRef = useRef<{ id: string; fraction: number } | null>(null);
  neuralOfferRef.current = neuralOffer;
  downloadRef.current = download;
  // Issue #18: user base rate R (default 1.15 = the pre-#18 feel), persisted
  // under the dedicated 'speech-rate.v1' key, owned here and forwarded to
  // BOTH speakers as live getters — re-read on every speak/synthesis, so a
  // slider change applies on the NEXT speak with no cancel/restart/reload
  // (AC-3/AC-4/AC-6). The ONE voice for the language is spoken at exactly R
  // for every speaker (issue #30 — no per-speaker offsets). It is user
  // preference state: it survives pair switches and sessions (AC-9).
  const [speakRate, setSpeakRate] = useState<number>(() =>
    readSpeechRate((globalThis as { localStorage?: SpeechRateStorage }).localStorage),
  );
  const speakRateRef = useRef(speakRate);
  speakRateRef.current = speakRate;
  const webSpeaker = useMemo(() => createSpeaker({ onHint: setSpeechHint, getRate: () => speakRateRef.current }), []);
  const neuralSpeaker = useMemo(
    () =>
      createNeuralTtsSpeaker({
        store: new ModelStore(new IndexedDbPackCache()),
        // Neural synthesis failure -> actionable info banner + the failed
        // utterance falls back to Web Speech (never silently lost).
        onSynthesisError: (message, failed) => {
          setSpeechHint(`Neural voice problem: ${message} — using the system voice instead.`);
          webSpeaker.speakFinalized(failed.segmentId, failed.text, failed.lang);
        },
        // Live base rate: absolute length_scale = 1/R per synth (issue #18);
        // no worker/model reload on a rate change (#13 cache untouched).
        lengthScale: () => 1 / speakRateRef.current,
      }),
    [],
  );
  const speaker = useMemo(
    () =>
      createAdaptiveSpeaker({
        web: webSpeaker,
        neural: neuralSpeaker,
        onNeuralMissing: (lang) => void offerNeuralVoice(lang),
      }),
    [webSpeaker, neuralSpeaker],
  );
  const effectiveSpeakOn = speakOn ?? speaker.enabled;
  const [mtError, setMtError] = useState<string | null>(null);
  const engineRef = useRef<EngineContext | null>(null);
  // D1 fix (QA rework round 2): live pair reference — installNativeLlm's
  // adopt continuation must never apply a pair the user already left.
  const pairRef = useRef<LangPair>(pair);
  pairRef.current = pair;
  /** Telegram WebApp instance captured at boot (AC-16 backgrounding events). */
  const webAppRef = useRef<ReturnType<typeof initTelegramApp>['webApp']>(null);

  const latency = useMemo(() => new LatencyRecorder(), []);
  const captureRef = useRef<{ stop(): Promise<void>; stream: MediaStream } | null>(null);
  const pipelineRef = useRef<AsrPipeline | null>(null);

  // Boot: Telegram init, feature detection, initData validation (AC-1, AC-2, AC-13).
  // Demo mode: when running outside Telegram (no initData), skip server auth
  // and go straight to 'ready' so the UI can be explored on any static host.
  useEffect(() => {
    void (async () => {
      const { webApp, initData } = initTelegramApp();
      webAppRef.current = webApp;
      // Outside Telegram (no initData) the SDK script hardcodes WebApp.version
      // = '6.0', so the client-version gate would block demo mode everywhere;
      // skip only that gate there (amended AC-2). Real Telegram clients always
      // carry initData and get the full AC-13 check.
      const report = detectFeatures(probeEnvironment(), {
        skipTelegramVersionGate: !initData,
      });
      if (!report.supported) {
        setScreen({ kind: 'unsupported', missing: report.missing });
        return;
      }
      if (initData) {
        const auth = await authenticateSession(initData);
        if (auth.state === 'invalid') {
          setScreen({ kind: 'session-invalid', reason: auth.reason });
          return;
        }
      } else {
        setDemoMode(true);
      }
      // Issue #32 (clean refresh): boot renders a clean slate — zero captions,
      // zero transcript reads. Persisted transcripts stay storage-only (#24
      // machinery kept); they are never auto-rendered on boot.
      setScreen({ kind: 'ready' });
      // Issue #40 device verification: ?selftest=1 (or a VITE_SELFTEST=1 build)
      // runs the real translation pipeline end-to-end (no mic) and logs
      // [selftest] steps to the console.
      if (
        new URLSearchParams(window.location.search).has('selftest') ||
        import.meta.env.VITE_SELFTEST === '1'
      ) {
        import('./selfTest').then(({ runSelfTest }) => runSelfTest('de->vi'));
      }
    })();
  }, []);

  // AC-16: deterministic stop/pause on backgrounding, clean resume on return.
  useEffect(() => {
    if (screen.kind !== 'ready') return;
    return registerBackgroundingHooks(webAppRef.current, {
      onBackground: () => {
        speaker.cancel(); // AC-TTS-4/AC-16: no stale speech when hidden
        if (phase === 'recording') {
          void captureRef.current?.stop();
          captureRef.current = null;
          pipelineRef.current?.pause();
          setPhase('paused');
        }
      },
      onForeground: () => {
        if (phase === 'paused') setResumedBanner(true);
      },
    });
  }, [screen.kind, phase]);

  // AC-11 QA hook: expose the measured report for instrumented sessions.
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__latencyReport = () => latency.getReport();
  }, [latency]);

  async function refreshStorage() {
    const store = new ModelStore(new IndexedDbPackCache());
    setStorageBytes(await store.totalBytes());
  }

  // Issue #44: the LLM path applies to de<->vi pairs when the flag allows it;
  // the pack-id derivation follows the path (LLM pack INSTEAD of the two
  // Bergamot pivot legs — AC-LLM-6).
  // Issue #73: for de<->vi pairs the REQUIRED set is tinyasr-<from> ONLY in
  // BOTH flag states — the Bergamot pivot legs are OPTIONAL (used when both
  // are cached, skipped without a download attempt or error otherwise; the
  // Apple TranslationBridge serves the pair packless), and the LLM pack
  // arrives through the #49 offer banner, never the blocking gate. en pairs
  // keep the full Bergamot requirement (Bergamot IS the engine there).
  function packIdsForPair(target: LangPair): string[] {
    try {
      if (isLlmPair(target)) {
        // de<->vi: the packless engine chain needs only the ASR pack.
        return [`tinyasr-${parsePair(target).from}`];
      }
      if (typeof sessionStorage === 'undefined' || !sessionStorage.getItem('diag-nonative')) {
        return requiredPackIds(target);
      }
    } catch { /* storage unavailable -> keep the full requirement */ }
    return llmMtForPair(target) ? requiredPackIdsForLlm(target) : requiredPackIds(target);
  }

  /** Capability-based engine selection incl. the #44 LLM probe chain. */
  function selectEngines(store: ModelStore, target: LangPair) {
    return selectEngineMode(store, target, {
      probeRuntime: httpRuntimeProbe(),
      preferLlm: llmMtForPair(target),
      probeWebGpu,
      probeLlmRuntime: httpLlmRuntimeProbe(),
    });
  }

  // ---------------------------------------------------------------------------
  // Issue #49 rework round 1: non-blocking LLM pack offer (user-approved).
  // The #44 zero-download instant start stays intact; when a de<->vi session
  // runs on a device with the native plugin and the LLM pack is neither
  // natively persisted nor web-cached (device evidence: packIdsForPair never
  // offered it, so the native tier could never engage), a dismissible banner
  // proposes the one-time download. Offline / flag-off / plugin-absent /
  // dismissed -> no offer. The blocking consent modal is NOT reused.
  // ---------------------------------------------------------------------------
  async function maybeOfferNativeLlm(target: LangPair): Promise<void> {
    const guard = nativeLlmOfferGuardRef.current;
    if (downloadRef.current) {
      // Issue #65 (AC-1): a download in flight at offer time must not swallow
      // the session's only offer — defer it; the download's settlement
      // (completion OR failure) re-fires it via settleLlmOfferDeferral().
      // This gate runs BEFORE the shown/dismissed memo checks: the memo can
      // legitimately clear while the deferral is pending (resetForRetry after
      // a failed install), and the settlement re-evaluates everything fresh.
      // Deferral requires a live session — it never outlives one (a session
      // stopped before the download settles costs nothing).
      if (pipelineRef.current) llmOfferDeferredRef.current = true;
      return;
    }
    if (!guard.canOffer() || guard.offerShown || nativeLlmOfferRef.current) return;
    if (!pipelineRef.current) return; // offer only while a session is running
    try {
      const decision = shouldOfferNativeLlm(
        {
          llmEnabled: llmMtForPair(target),
          nativeSupported: await nativeLlamaSupported(),
          packAvailable: await nativeLlmPackAvailable(new ModelStore(new IndexedDbPackCache()), requiredLlmMtPackId()),
          online: typeof navigator === 'undefined' ? false : navigator.onLine !== false,
        },
        target,
      );
      if (decision !== 'offer') return;
      const manifest = await fetchManifestWithLocalOverride(fetch);
      const pack = manifest.find((p) => p.id === requiredLlmMtPackId());
      if (!pack) return; // not in the release manifest — nothing to offer
      guard.markOffered(requiredLlmMtPackId());
      setNativeLlmOffer({ bytes: pack.bytes });
    } catch {
      /* manifest failure (offline) — no offer, session continues */
    }
  }

  function dismissNativeLlmOffer(): void {
    nativeLlmOfferGuardRef.current.dismiss(); // never re-offer this session
    setNativeLlmOffer(null);
  }

  /**
   * Issue #65 (AC-1/AC-2): the shared download settled — completed OR failed.
   * A deferred offer re-fires ONCE, as a FRESH decision (AC-3): the full
   * maybeOfferNativeLlm gate stack re-runs against CURRENT state (session
   * running, guard shown/dismissed, pack availability — a download that
   * installed the resolved pack suppresses it, online) for the CURRENT pair
   * only; a stale pair's offer never fires. The macrotask delay lets the
   * cleared download state reach downloadRef (state -> render -> ref) before
   * the fresh decision; if ANOTHER download is already in flight,
   * maybeOfferNativeLlm re-defers and that download's settlement re-triggers
   * (chained — the offer never renders mid-download).
   */
  function settleLlmOfferDeferral(): void {
    if (!llmOfferDeferredRef.current) return;
    llmOfferDeferredRef.current = false;
    setTimeout(() => {
      if (llmOfferDeferredRef.current) return; // a newer download re-deferred — its settlement owns the re-fire
      void maybeOfferNativeLlm(pairRef.current);
    }, 0);
  }

  // ---------------------------------------------------------------------------
  // Issue #60: model picker wiring (AC-60-1..3). The 4B entry activates the
  // session-scoped override via setLlmMtPackOverride — EXACTLY ONCE per
  // selection; the default entry clears it (back to the #57 resolution:
  // override -> rollout gate -> RAM threshold). With a live de<->vi session
  // the engines are re-selected through the SAME rebuildContext + switchPair
  // chain the native-LLM adopt path uses, so the badge (llmEngineLabel ->
  // resolved pack) follows the override and reverts when it clears (AC-60-3).
  // When the newly resolved pack is NOT yet available, the running engines
  // stay untouched and the offer flow proposes the override-selected pack
  // (AC-60-2, bytes/sha read from the manifest — never hardcoded).
  // ---------------------------------------------------------------------------
  async function applyLlmPackOverride(packId: string | null): Promise<void> {
    const resolvedBefore = requiredLlmMtPackId();
    setLlmMtPackOverride(packId); // AC-60-1: the seam, exactly once per selection
    setLlmPackOverride(packId);
    if (requiredLlmMtPackId() === resolvedBefore) return; // resolution unchanged
    if (!pipelineRef.current) return; // no live session — the next start re-resolves
    const currentPair = pairRef.current;
    if (!isLlmPair(currentPair)) return;
    try {
      if (
        !(await nativeLlmPackAvailable(new ModelStore(new IndexedDbPackCache()), requiredLlmMtPackId()))
      ) {
        // Issue #62 (QA round-4 one-shot): BOTH halves ship TOGETHER —
        // (a) tear down the stale visible banner: without this the re-offer
        // below early-returns at the top of maybeOfferNativeLlm on the truthy
        // nativeLlmOfferRef and the 1.7B banner blocks the 4B offer forever;
        // (b) reset the guard's shown/dismissed memo for the pack change —
        // explicit user intent supersedes the prior offer state, and the
        // offer re-fires for the NEW pack. Same-pack selections keep the
        // session-scoped no-spam rule (the guard compares its
        // lastOfferedPackId internally; the resolution-unchanged early
        // return above already short-circuits same-pack selections).
        setNativeLlmOffer(null);
        nativeLlmOfferRef.current = null;
        nativeLlmOfferGuardRef.current.resetForPackChange(requiredLlmMtPackId());
        void maybeOfferNativeLlm(currentPair); // pack missing -> offer it (AC-60-2)
        return;
      }
      const selection = await selectEngines(new ModelStore(new IndexedDbPackCache()), currentPair);
      if (!selection.mtEngine) return; // nothing better resolved — keep the running engines
      rebuildEngineContext(selection.mode, selection, currentPair);
      speaker.reset(parsePair(currentPair).to);
      await pipelineRef.current.switchPair(currentPair); // AC-8 stale drop, same pair
    } catch (err) {
      setDownloadError(gateErrorMessage(toAppError(err)));
    }
  }

  /** Accept: stream-download -> native persist (OQ-2) -> hot-switch engine. */
  async function installNativeLlm(): Promise<void> {
    // F-5 (QA round 2): a second concurrent install would clobber the shared
    // download progress state — one install at a time.
    if (downloadRef.current) return;
    if (!nativeLlmOfferRef.current) return;
    setNativeLlmOffer(null); // the banner switches to the progress display
    const store = new ModelStore(new IndexedDbPackCache(), new Downloader());
    const result = await installNativeLlmPack({
      store,
      onProgress: (p) => setDownload({ id: requiredLlmMtPackId(), fraction: p.fraction }),
    });
    setDownload(null);
    if (!result.ok) {
      // Existing error taxonomy (AC-15); the shown memo was never dismissed,
      // so the offer may re-fire on the next opportunity.
      nativeLlmOfferGuardRef.current.resetForRetry();
      setDownloadError(result.error);
      // Issue #65 (AC-2): the install download FAILED — a deferred offer must
      // still re-fire (after resetForRetry, so the fresh decision sees the
      // cleared shown memo); a failed download must not cost the session its
      // only offer.
      settleLlmOfferDeferral();
      return;
    }
    // Issue #65 (AC-3): the install download completed — a deferred offer
    // re-evaluates fresh; the resolved pack is now available, so no offer
    // fires (the engine adopt below hot-switches the running session).
    settleLlmOfferDeferral();
    await refreshStorage();
    // D1 fix (belt): the user may have switched pair during the multi-minute
    // download — never revert the pipeline to the accepted (stale) pair.
    if (pairRef.current !== pair) {
      diagLog('native-llm offer: pair changed during the download — engine switch skipped');
      return;
    }
    await adoptNativeLlmEngine({
      pair,
      currentPair: () => pairRef.current, // D1 fix (suspenders): re-checked inside adopt
      selectMode: (p) => selectEngines(new ModelStore(new IndexedDbPackCache()), p),
      rebuildContext: (mode, selection) => rebuildEngineContext(mode, selection, pair),
      applyEngineRebuild: async (p) => {
        // Same-pair engine rebuild: AC-TTS-4 cancel + fresh dedupe, then the
        // pipeline's switchPair — generation bump + stale drop, so in-flight
        // segments of the OLD engine never double-fire onTranslated (AC-8).
        speaker.reset(parsePair(p).to);
        await pipelineRef.current?.switchPair(p);
      },
      reportError: setDownloadError,
    });
  }

  /**
   * Shared engine-context rebuild (pairSwitch's rebuildContext closure AND
   * the native-LLM adopt path): dispose + recreate with the selected kind.
   */
  function rebuildEngineContext(mode: EngineMode, selection: SelectionResult, fallbackPair: LangPair): void {
    setEngineMode(mode);
    setMtEngineLabel(selection.mtEngine ? llmEngineLabel(selection.mtEngine) : null); // AC-57-3f: model-level indicator
    engineRef.current?.dispose();
    engineRef.current = createEngineContext({
      mode,
      store: new ModelStore(new IndexedDbPackCache()),
      onEngineError: setEngineError,
      mtEngineKind: selection.mtEngine,
      llmMtEnabled: llmMtForPair(fallbackPair), // #73: flag-off -> Apple-direct chain for 'native'
      onMtEngineChange: (label) => {
        setMtEngineLabel(label);
        // `fallbackPair` (not the stale `pair` state): the fallback fires
        // during a switch to the NEW pair.
        if (label === 'Bergamot') void ensureModels(fallbackPair);
      },
    });
  }

  // AC-NTTS-2: one-click neural-voice download offer. Fired (once per
  // language) when TTS speaks but the tts-<lang> pack is missing; offline
  // manifest failures keep the Web Speech fallback with no offer.
  // Issue #40 device finding: in the native iOS shell the piper voice
  // (~60 MB) + onnxruntime spike the WKWebView WebContent process past its
  // jetsam budget while ASR+MT models are resident — the OS kills the
  // process and the session resets. The system voice (Web Speech) is the
  // memory-safe path there, so the offer is suppressed when native.
  async function offerNeuralVoice(lang: Lang): Promise<void> {
    if (Capacitor.isNativePlatform()) return;
    if (neuralOfferRef.current || downloadRef.current) return;
    try {
      const manifest = await fetchManifestWithLocalOverride(fetch);
      const pack = manifest.find((p) => p.id === neuralTtsPackId(lang));
      if (pack) setNeuralOffer({ lang, bytes: pack.bytes });
    } catch {
      /* offline: Web Speech fallback stays, offer simply not shown */
    }
  }

  /** Install the offered neural voice pack via the existing download pipeline. */
  async function installNeuralVoice(): Promise<void> {
    const offer = neuralOfferRef.current;
    if (!offer) return;
    const { lang } = offer;
    const store = new ModelStore(new IndexedDbPackCache(), new Downloader());
    try {
      const manifest = await fetchManifestWithLocalOverride(fetch);
      const pack = manifest.find((p) => p.id === neuralTtsPackId(lang));
      if (!pack) throw new Error(`Neural voice pack '${neuralTtsPackId(lang)}' is not in the manifest`);
      await store.install(pack, (p) => setDownload({ id: pack.id, fraction: p.fraction }));
      setDownload(null);
      settleLlmOfferDeferral(); // Issue #65: the neural download settled — fire any deferred LLM offer
      setNeuralOffer(null);
      await refreshNeuralPacks(neuralSpeaker);
      await refreshStorage(); // AC-NTTS-8: the storage panel now includes it
    } catch (err) {
      setDownload(null);
      settleLlmOfferDeferral(); // Issue #65 (AC-2): failures settle too — never swallow the offer
      // Existing error taxonomy (AC-15): actionable, dismissible banner.
      setDownloadError(gateErrorMessage(toAppError(err)));
    }
  }

  /** Scan installed tts-<lang> packs into the neural speaker's routing view. */
  async function refreshNeuralPacks(neural: NeuralTtsSpeaker): Promise<void> {
    // Issue #40: in the native iOS shell the piper voice is never routed to
    // (see offerNeuralVoice) — even an already-cached pack stays unused so a
    // cached download cannot push WebContent past the jetsam budget.
    if (Capacitor.isNativePlatform()) {
      await neural.refreshInstalled(async () => []);
      return;
    }
    const store = new ModelStore(new IndexedDbPackCache());
    await neural.refreshInstalled(async () => (await store.listInstalled()).map((m) => m.id));
  }

  useEffect(() => {
    if (screen.kind === 'ready') void refreshStorage();
    if (screen.kind === 'ready') void refreshNeuralPacks(neuralSpeaker);
  }, [screen.kind, neuralSpeaker]);

  // Issue #28: memory watchdog (AC-WD-1..6), started once the app reaches
  // the ready screen. Boot first consumes the `watchdog.reloading` marker
  // left by an auto-reload (toast + clear), then the sampler runs (or
  // disables itself with one debug log when `performance.memory` is absent,
  // AC-WD-5). Since #32 the post-reload view starts clean (no restored
  // captions) — the toast wording reflects that.
  useEffect(() => {
    if (screen.kind !== 'ready') return;
    const storage = safeSessionStorage();
    const bootMarker = readReloadMarker(storage);
    clearReloadMarker(storage); // must not survive a subsequent manual reload
    if (bootMarker) {
      setWatchdogToast('Restarted to free memory. Captions start fresh.');
      window.setTimeout(() => setWatchdogToast(null), BOOT_TOAST_MS);
    }
    const watchdog = createMemoryWatchdog({
      heapBytes: productionHeapBytes,
      isBusy: () =>
        neuralSpeaker.isBusy() ||
        // Edge case: a consented model download in flight is deferred exactly
        // like mid-synthesis (a reload must not abort it mid-download).
        downloadRef.current !== null,
      residentStats: () => neuralSpeaker.residentStats(),
      storage,
      bootMarkerSeen: bootMarker !== null,
      reload: () => window.location.reload(),
      onNotice: () => setWatchdogNotice(true),
      onSuppressed: () => setWatchdogSuppressed(true),
    });
    watchdog.start();
    return () => watchdog.stop();
  }, [screen.kind, neuralSpeaker]);

  async function ensureModels(targetPair: LangPair): Promise<{ ok: boolean; error: string | null }> {
    // AC-14/AC-15: cache-first gate (logic in src/app/modelGate.ts, backed by
    // src/models/planner.ts). A fully cached pair starts with ZERO network
    // calls; only genuinely missing packs hit the manifest/download path, and
    // a network failure there degrades to the dismissible non-blocking
    // offline banner instead of blocking the session.
    const store = new ModelStore(new IndexedDbPackCache(), new Downloader());
    const result = await ensureModelsForPair(
      {
        store,
        onProgress: (id, p) => setDownload({ id, fraction: p.fraction }),
        packIds: packIdsForPair, // #44: LLM-aware required set for de<->vi
        // #49 (AC-NLM-4/OQ-2): after the verified LLM-pack install the bytes
        // are handed to the native llama.cpp plugin exactly once and the web
        // GGUF copy is deleted (meta kept) — add-on, never blocks the gate.
        afterPackInstall: async (packId) => {
          // Device-QA defect #3 (issue #49), call-site belt: ONLY the LLM pack
          // may cross into the native persist (whose OQ-2 step deletes web
          // bytes). ASR/MT/TTS packs are web-cache-only — persisting one
          // natively + deleting its web bytes killed the ASR engine on device.
          // (persistLlmPackToNative now also guards internally.)
          if (packId !== requiredLlmMtPackId()) return;
          await persistLlmPackToNative(store, packId);
        },
      },
      targetPair,
    );
    setDownload(null);
    settleLlmOfferDeferral(); // Issue #65: the gate download settled (completed or failed) — fire any deferred LLM offer
    setOffline(result.offline);
    if (result.error) setDownloadError(result.error);
    await refreshStorage();
    return { ok: result.ok, error: result.error };
  }

  async function startSession() {
    setMicError(null);
    setDownloadError(null);
    setStorageError(null);
    // Issue #10 (AC-DL-1/5/6): plan first — cached pairs start with zero
    // prompts and zero downloads; missing+online packs require consent;
    // offline+missing keeps the non-blocking banner path (no prompt).
    const plan = await planModelsForPair(
      { store: new ModelStore(new IndexedDbPackCache()), packIds: packIdsForPair },
      pair,
    );
    if (plan.error) {
      setDownloadError(plan.error);
      return;
    }
    if (plan.offline) setOffline(true);
    if (!plan.complete && !plan.offline) {
      setPendingConsent({ kind: 'start', pair, packs: plan.missing, totalBytes: plan.totalBytes });
      return; // AC-DL-1: nothing downloads until the user confirms
    }
    await beginSession();
  }

  /** Consent granted (or nothing to download): ensure packs, then start. */
  async function beginSession(): Promise<void> {
    try {
      await beginSessionInner();
    } catch (err) {
      diagLog(`session BOOT FAILED: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      throw err;
    }
  }

  async function beginSessionInner(): Promise<void> {
    if (!(await ensureModels(pair)).ok) return;
    // Engine selection (issue #2): real TinyASR/Bergamot/LLM WASM engines
    // whenever the packs are cached and the runtimes are present — including
    // demo mode (a plain browser is exactly how real engines get verified).
    // #44: de<->vi prefers the direct LLM engine (WebGPU -> CPU probe chain)
    // with a visible Bergamot fallback; mocks are the last-resort fallback.
    // The active mode shows in the badge.
    const engineStore = new ModelStore(new IndexedDbPackCache());
    diagLog('session: gate passed, opening pack store…');
    const selection = await selectEngines(engineStore, pair);
    diagLog('session: engines selected, booting context…');
    const mode: EngineMode = selection.mode;
    setEngineMode(mode);
    setMtEngineLabel(selection.mtEngine ? llmEngineLabel(selection.mtEngine) : null); // AC-57-3f: model-level indicator
    setEngineError(null);
    setMtError(null);
    engineRef.current?.dispose();
    const engineCtx = createEngineContext({
      mode,
      store: engineStore,
      onEngineError: (message) => setEngineError(message),
      mtEngineKind: selection.mtEngine,
      llmMtEnabled: llmMtForPair(pair), // #73: flag-off -> Apple-direct chain for 'native'
      onMtEngineChange: (label) => {
        setMtEngineLabel(label);
        if (label === 'Bergamot') {
          // AC-LLM-7: fetch the pivot legs on demand if the LLM fallback
          // needs them — non-blocking, progress + errors via the existing UI.
          void ensureModels(pair);
        }
      },
    });
    diagLog('session: engine context ready, starting pipeline…');
    engineRef.current = engineCtx;
    const pipeline = new AsrPipeline({
      initialPair: pair, // honor a pre-Start pair selection (AC-8 start state)
      // Issue #32 (clean refresh): the pipeline is no longer seeded with
      // restored captions — every session starts empty; the first caption
      // comes from live ASR. In-session stop/start memory semantics (#24
      // AC-16) are unchanged.
      initialCaptions: [],
      // Route through engineRef (NOT the captured context): a hot pair switch
      // may rebuild the context (#44 D1 fix — en pair <-> de<->vi swaps the
      // MT engine kind), and the pipeline must use the REBUILT one.
      getAsrEngine: (p, _generation, cb) => {
        const ctx = engineRef.current;
        if (!ctx) throw new Error('Engine context is gone — restart the session.');
        return ctx.createAsr(p, cb);
      },
      getMtEngine: (p) => {
        const ctx = engineRef.current;
        if (!ctx) return Promise.reject(new Error('Engine context is gone — restart the session.'));
        return ctx.getMt(p);
      },
      latency,
      onState: (s) => {
        setCaptions(s.captions);
        setPhase(s.phase);
      },
      onTranslationError: setMtError,
      // Issue #7: speak each finalized translation once, in the target
      // language of the pair (never partials — this only fires on
      // TRANSLATED). The ONE voice for the target language speaks every
      // segment.
      onTranslated: (segmentId, translatedText, translatedPair, sourceText) => {
        speaker.speakFinalized(segmentId, translatedText, parsePair(translatedPair).to);
        // Issue #24 (AC-1/AC-5): every finalized segment is appended to the
        // persisted transcript — full history, including segments already
        // evicted from the render window. Batched + quota-safe (AC-6): a
        // storage failure shows the actionable banner and NEVER aborts
        // playback or ASR.
        try {
          transcripts().save({
            pair: translatedPair,
            text: sourceText ?? '',
            translatedText,
          });
        } catch (err) {
          const appErr = toAppError(err);
          setStorageError(
            appErr.code === ErrorCode.StorageQuotaExceeded
              ? 'Transcript storage is full. Captions and speech keep working; free up space to keep saving transcripts.'
              : `${appErr.message} Transcripts may not be saved.`,
          );
        }
      },
    });
    pipelineRef.current = pipeline;
    const capture = new MicCapture({
      getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
      createAudioContext: () => new AudioContext({ sampleRate: 16000 }),
      // Base-aware: the absolute '/worklets/...' path would break on the
      // GitHub Pages demo subpath (QA loop-2, vite base: './').
      workletUrl: assetUrl('worklets/pcm-capture.js'),
    });
    try {
      await pipeline.start();
      const session = await capture.start((chunk) => pipeline.handleAudioChunk(chunk));
      captureRef.current = session;
      // Issue #49 rework round 1: session running — offer the one-time LLM
      // download when the native plugin + missing pack + online (non-blocking).
      void maybeOfferNativeLlm(pair);
    } catch (err) {
      const appErr = toAppError(err);
      // AC-12: explicit re-enable instructions, app stays navigable.
      setMicError(
        appErr.code === ErrorCode.MicPermissionDenied
          ? 'Microphone blocked. Enable it in Telegram Settings > Permissions (iOS: Settings > Telegram > Microphone), then tap Start again. Telegram will re-prompt each session.'
          : `${appErr.message} Please retry.`,
      );
      setPhase('idle');
    }
  }

  async function stopSession() {
    speaker.cancel(); // AC-TTS-4: no stale speech after stop
    await captureRef.current?.stop(); // AC-4: OS mic released, worklet disconnected
    captureRef.current = null;
    await pipelineRef.current?.stop();
    engineRef.current?.dispose();
    engineRef.current = null;
    setPhase('stopped');
  }

  const switchingRef = useRef(false);

  async function switchPair(next: LangPair, opts: { skipConsent?: boolean } = {}): Promise<void> {
    if (next === pair || switchingRef.current) return;
    switchingRef.current = true;
    setSwitchingPair(true);
    // Issue #65: the switch-tail offer re-evaluation fires only when the
    // switch PROCEEDED past planning/consent (same trigger as pre-#65) — but
    // now also when the switch itself THREW (see the finally below).
    let switchProceeded = false;
    try {
      if (!opts.skipConsent) {
        // Issue #10 (AC-DL-4): ask before downloading the new pair's packs.
        // #44: LLM-aware plan for de<->vi (LLM pack instead of pivot legs).
        const plan = await planModelsForPair(
          { store: new ModelStore(new IndexedDbPackCache()), packIds: packIdsForPair },
          next,
        );
        if (plan.error) {
          setDownloadError(plan.error);
          return;
        }
        if (!plan.complete && !plan.offline) {
          // Prompt INSTEAD of downloading; the finally below releases the
          // switch lock while consent is pending (no dead-lock), and the
          // current session stays untouched on the current pair.
          setPendingConsent({ kind: 'switch', pair: next, packs: plan.missing, totalBytes: plan.totalBytes });
          return;
        }
        if (plan.offline) setOffline(true); // AC-DL-6: no prompt; hotSwitchPair still refuses below
      }
      switchProceeded = true;
      // Self-sufficient hot switch (issue-2 follow-up): packs first, then
      // engine re-selection/rebuild, then the AC-8 pipeline switch. On
      // failure the session stays on the current pair (no broken mixed
      // state) with an actionable error; recovery = tap the pair again.
      await hotSwitchPair(
        {
          ensureModels,
          selectMode: (p) => selectEngines(new ModelStore(new IndexedDbPackCache()), p),
          currentMode: engineRef.current?.mode ?? engineMode,
          // #44 D1 fix: rebuild also when the MT engine kind changes
          // (Bergamot <-> LLM) — not only on real<->mock mode flips.
          currentMtEngine: engineRef.current?.mtEngineKind,
          rebuildContext: (mode, selection) => rebuildEngineContext(mode, selection, next),
          applySwitch: async (nextPair) => {
            // AC-TTS-4: cancel speech + fresh dedupe for the new pair. Issue
            // #26 (AC-2): the NEW target language is forwarded so the neural
            // backend evicts (terminates) the previous target's workers
            // (target-language-only residency) instead of letting them linger
            // in the LRU cache toward a renderer OOM.
            speaker.reset(parsePair(nextPair).to);
            setPair(nextPair);
            await pipelineRef.current?.switchPair(nextPair); // AC-8, no reload
          },
          reportError: setDownloadError,
        },
        next,
        pair,
      );
    } finally {
      // Issue #49 rework round 1: a successful switch INTO a de<->vi pair
      // re-evaluates the (non-blocking) LLM pack offer.
      // Issue #65: the re-evaluation must ALSO run when the switch itself
      // THREW after proceeding (e.g. the ASR engine failed to boot for the
      // new pair — seen on device as an unhandled engine rejection) — a
      // failed switch must not cost the session its offer opportunity; the
      // guard/download/session gates inside maybeOfferNativeLlm decide.
      // (finally, not after the await: a throw used to skip this entirely.)
      if (switchProceeded) void maybeOfferNativeLlm(next);
      switchingRef.current = false;
      setSwitchingPair(false);
    }
  }

  // Issue #10: consent banner actions (AC-DL-2/3/4).
  async function confirmConsent(): Promise<void> {
    const pending = pendingConsent;
    if (!pending) return;
    setPendingConsent(null);
    if (pending.kind === 'start') {
      await beginSession(); // AC-DL-2: download with progress, then start
    } else {
      await switchPair(pending.pair, { skipConsent: true }); // consent already given
    }
  }

  function cancelConsent(): void {
    setPendingConsent(null); // AC-DL-3/4: no download, retry = try again
  }

  async function clearModels() {
    const store = new ModelStore(new IndexedDbPackCache());
    // #49 (AC-NLM-8): clears the web model cache AND the native llama.cpp
    // sandbox files (no orphaned ~460 MB file); transcripts are untouched.
    await clearAllWithNative(store);
    await refreshStorage();
  }

  if (screen.kind === 'loading') return <div class="screen">Loading…</div>;
  if (screen.kind === 'unsupported') {
    return (
      <div class="screen">
        <h2>Unsupported client</h2>
        <p>This app needs: {screen.missing.join(', ')}.</p>
        <p>Supported: Telegram iOS 7.0+, Android 7.0+, Desktop 4.x, Web (current Chrome/Safari).</p>
      </div>
    );
  }
  if (screen.kind === 'session-invalid') {
    return (
      <div class="screen">
        <h2>Session invalid</h2>
        <p>Please reopen this app from your Telegram chat. ({screen.reason})</p>
      </div>
    );
  }

  const recording = phase === 'recording';
  // Issue #40 device QA: tap the engine badge 5× within 3 s to run the voice
  // probe (getVoices + speak test + report to the QA receiver). Gesture-gated:
  // iOS requires a user gesture for speechSynthesis, and a boot-time
  // getVoices() call hangs WKWebView (see selfTest.ts runVoiceProbe).
  const badgeTaps = useRef<number[]>([]);
  const onBadgeTap = () => {
    const now = Date.now();
    badgeTaps.current = [...badgeTaps.current.filter((t) => now - t < 3000), now];
    if (badgeTaps.current.length >= 5) {
      badgeTaps.current = [];
      void import('./selfTest').then(({ runVoiceProbe }) => runVoiceProbe());
    }
  };
  const runLlmSelfTest = async () => {
    diagLog('selftest: LLM standalone begin');
    try {
      const store = new ModelStore(new IndexedDbPackCache());
      const engine = new LlmMtEngine({
        createRuntime: () => createWllamaLlmRuntime({ gpuLayers: 0 }),
        loadPackBytes: (id) => store.load(id),
        loadPackFile: (id) => store.loadFile(id),
      });
      await engine.loadPair('de->vi');
      diagLog('selftest: loaded, translating…');
      const t0 = performance.now();
      const out = await engine.translate('Ich habe einen Hund.', 'de', 'vi');
      diagLog(`selftest: OK in ${Math.round(performance.now() - t0)}ms -> "${out.slice(0, 40)}"`);
    } catch (err) {
      diagLog(`selftest: FAILED ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  // TEMP instrumented build (#65 device QA): the diag overlay is forced on;
  // the sessionStorage opt-in ('diag-mode=1') remains for normal builds.
  const diagMode = true || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('diag-mode') === '1');
  return (
    <div>
      {diagMode && <DiagOverlay />}
      {diagMode && <button onClick={() => void runLlmSelfTest()} style={{ position: 'fixed', top: 70, right: 16, zIndex: 99999, fontSize: '14px', padding: '10px 16px', background: '#ffcc00', color: '#000', borderRadius: 8, fontWeight: 'bold' }}>LLM test</button>}
      <h1>
        Live Translator{' '}
        <span class="engine-badge" data-engine={mtEngineLabel ?? engineMode} onClick={onBadgeTap}>
          engine: {mtEngineLabel ?? engineMode}
        </span>
      </h1>
      {demoMode && (
        <div class="banner" style="background:#1e3a5f; color:#93c5fd; padding:8px; margin-bottom:8px; border-radius:4px;">
          🎭 Demo mode — running outside Telegram (engine mode shown below)
        </div>
      )}
      {offline && <OfflineBanner onDismiss={() => setOffline(false)} />}
      {resumedBanner && (
        <div class="banner offline">
          Session resumed after backgrounding. Transcript preserved.
          <button class="link" onClick={() => setResumedBanner(false)}>Dismiss</button>
        </div>
      )}
      {mtError && (
        <div class="banner warn" role="status" aria-live="polite">
          Translation problem: {mtError}{' '}
          <button class="link" onClick={() => setMtError(null)}>Dismiss</button>
        </div>
      )}
      {/* Issue #24 (AC-6): quota-safe transcript persistence — visible,
          dismissible, non-fatal; the session continues unaffected. */}
      {storageError && (
        <div class="banner warn" role="status" aria-live="polite">
          {storageError}{' '}
          <button class="link" onClick={() => setStorageError(null)}>Dismiss</button>
        </div>
      )}
      {engineError && <div class="banner warn">{engineError}</div>}
      {micError && <div class="banner warn">{micError}</div>}
      {downloadError && <div class="banner warn">{downloadError}</div>}
      {/* Issue #28 (AC-WD-4): non-dismissable watchdog notice — the tab is
          about to soft-reload (3 s) to free memory before V8 OOM-kills it. */}
      {watchdogNotice && (
        <div class="banner warn" role="status" aria-live="polite">
          Restarting to free memory…
        </div>
      )}
      {/* Issue #28 (AC-WD-4): small auto-dismissing toast after an
          auto-reload (marker consumed; #32: the view starts fresh). */}
      {watchdogToast && (
        <div class="banner info" role="status">
          {watchdogToast}
        </div>
      )}
      {/* Issue #28 (AC-WD-6): reload-loop guard — auto-reload suppressed for
          this session; the user must recover manually. */}
      {watchdogSuppressed && (
        <div class="banner warn" role="status" aria-live="polite">
          Memory is critically high and the automatic restart was suppressed for this session. Stop the session or
          reopen the app to free memory.
        </div>
      )}
      {pendingConsent && (
        <DownloadConsent
          packIds={pendingConsent.packs.map((p) => p.id)}
          totalBytes={pendingConsent.totalBytes}
          onDownload={() => void confirmConsent()}
          onCancel={cancelConsent}
        />
      )}
      {download && (
        <div class="banner">Downloading {download.id}: {Math.round(download.fraction * 100)}%</div>
      )}
      {speechHint && (
        <div class="banner info" role="status">
          {speechHint}{' '}
          <button class="link" onClick={() => setSpeechHint(null)}>
            Dismiss
          </button>
        </div>
      )}
      {effectiveSpeakOn && neuralOffer && !download && (
        <NeuralVoiceOffer bytes={neuralOffer.bytes} onDownload={() => void installNeuralVoice()} />
      )}
      {/* Issue #49 rework round 1 + issue #62 root-cause fix (QA d9f7011):
          the offer banner is NOT gated on download state — the download
          progress banner and the offer banner are separate elements, so an
          in-flight pack download no longer suppresses the offer. */}
      {nativeLlmOffer && (
        <NativeLlmOffer
          bytes={nativeLlmOffer.bytes}
          onDownload={() => void installNativeLlm()}
          onDismiss={dismissNativeLlmOffer}
        />
      )}
      <div class="row">
        {/* D1 fix: switching pair during an active download (the consent flow
            or the #49 LLM offer) raced the download continuations — the
            selector stays disabled while a download is active, same as the
            consent modal. */}
        <LanguageSelector
          pair={pair}
          enabled={!switchingPair && !pendingConsent && !download}
          onSelect={(p) => void switchPair(p)}
        />
        {/* Issue #60 (AC-60-1): the de<->vi model picker — the Qwen3 4B opt-in.
            Only rendered for LLM pairs; en/Bergamot pairs are untouched. */}
        {isLlmPair(pair) && (
          <ModelPicker
            /* the NO-override entry: what the #57 resolution (gate + RAM rule)
               yields WITHOUT the override — never the override itself */
            defaultLabel={`Default · ${llmModelLabel(resolveLlmMtPackId({ overridePackId: null }))}`}
            overridePackId={llmPackOverride}
            enabled={!switchingPair && !pendingConsent && !download}
            onSelect={(packId) => void applyLlmPackOverride(packId)}
          />
        )}
        <SpeechToggle
          on={effectiveSpeakOn}
          onToggle={(next) => {
            setSpeakOn(next);
            speaker.setEnabled(next);
          }}
        />
        <SpeechRateSlider
          rate={speakRate}
          disabled={!effectiveSpeakOn}
          onChange={(rate) => {
            const clamped = clampSpeechRate(rate);
            setSpeakRate(clamped);
            writeSpeechRate(clamped, (globalThis as { localStorage?: SpeechRateStorage }).localStorage);
          }}
        />
      </div>
      <CaptionsView captions={captions} />
      <div class="controls">
        {recording && <span class="record-dot" aria-label="recording" />}
        {!recording ? (
          <button disabled={!!pendingConsent} onClick={() => void startSession()}>
            Start
          </button>
        ) : (
          <button onClick={() => void stopSession()}>Stop</button>
        )}
        {phase === 'paused' && <span>Paused (backgrounded) — tap Start to resume</span>}
      </div>
      <StoragePanel bytes={storageBytes} onClear={() => void clearModels()} />
    </div>
  );
}

