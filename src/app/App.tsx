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
import { initTelegramApp, registerBackgroundingHooks } from '../telegram/webapp';
import { authenticateSession } from '../telegram/session';
import { detectFeatures, probeEnvironment } from '../features/detect';
import { MicCapture } from '../audio/capture';
import { AsrPipeline } from '../asr/pipeline';
import { createEngineContext, type EngineContext } from '../engines/context';
import { httpRuntimeProbe, selectEngineMode, type EngineMode } from '../engines/selection';
import { ModelStore } from '../models/store';
import { CacheStoragePackCache } from '../models/cacheStorageAdapter';
import { Downloader } from '../models/downloader';
import { LatencyRecorder } from '../shared/latency';
import { ErrorCode, toAppError } from '../shared/errors';
import type { Caption, LangPair } from '../shared/types';
import { CaptionsView, DiarizationToggle, DownloadConsent, LanguageSelector, NeuralVoiceOffer, OfflineBanner, SpeechRateSlider, SpeechToggle, StoragePanel, VariantVoiceOffer } from './components';
import { ensureModelsForPair, gateErrorMessage, planModelsForPair, type PlannedPack } from './modelGate';
import { hotSwitchPair } from './pairSwitch';
import { assetUrl } from '../shared/assetUrl';
import { parsePair } from '../shared/languages';
import { createSpeaker } from '../speech/tts';
import { clampSpeechRate, readSpeechRate, writeSpeechRate, type SpeechRateStorage } from '../speech/speechRate';
import { createAdaptiveSpeaker, createNeuralTtsSpeaker, type NeuralTtsSpeaker } from '../speech/neural';
import { createDiarizer, readDiarizationEnabled, writeDiarizationEnabled, type DiarizationStorage } from '../asr/diarization';
import { VariantOfferPolicy } from '../speech/variantOffer';
import { decideVariantOffer, installVariantPack } from './variantOfferFlow';
import { fetchManifestWithLocalOverride } from '../models/planner';
import { neuralTtsPackId } from '../models/packIds';
import { CAPTION_WINDOW_CAP } from '../session/sessionStore';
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

type Screen =
  | { kind: 'loading' }
  | { kind: 'unsupported'; missing: string[] }
  | { kind: 'session-invalid'; reason: string }
  | { kind: 'ready' };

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

  /** Issue #24 (AC-2): capped restore of persisted history for the pair. */
  function restoreCaptions(forPair: LangPair): Caption[] {
    try {
      return transcripts()
        .listRecent(CAPTION_WINDOW_CAP)
        .filter((t) => t.pair === forPair)
        .map(transcriptToCaption);
    } catch {
      return []; // restore is best-effort; never blocks boot or a session
    }
  }

  // Issues #7 + #9: speak finalized translations aloud. The facade routes
  // per-speak: neural Piper voice when the tts-<lang> pack is installed,
  // Web Speech API otherwise. Enabled state + persistence (speech.v1) stay
  // in the Web Speech speaker (AC-TTS-1/AC-NTTS-6 semantics unchanged).
  const [speakOn, setSpeakOn] = useState<boolean | null>(null);
  const [speechHint, setSpeechHint] = useState<string | null>(null);
  const [neuralOffer, setNeuralOffer] = useState<{ lang: Lang; bytes: number } | null>(null);
  // Issue #11: diarization toggle — persisted under the dedicated
  // 'diarization.v1' key (own namespace, never transcripts/models), default
  // ON (decision D1). OFF => no speaker labels, single TTS voice (AC-4).
  const [diarizationOn, setDiarizationOn] = useState<boolean>(() =>
    readDiarizationEnabled((globalThis as { localStorage?: DiarizationStorage }).localStorage),
  );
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
  // (AC-3/AC-4/AC-6). Speaker 1 = exactly R; per-speaker offsets stay
  // relative multipliers of R (AC-5). It is user preference state: it
  // survives pair switches and sessions (AC-9).
  const [speakRate, setSpeakRate] = useState<number>(() =>
    readSpeechRate((globalThis as { localStorage?: SpeechRateStorage }).localStorage),
  );
  const speakRateRef = useRef(speakRate);
  speakRateRef.current = speakRate;
  const webSpeaker = useMemo(() => createSpeaker({ onHint: setSpeechHint, getRate: () => speakRateRef.current }), []);
  const neuralSpeaker = useMemo(
    () =>
      createNeuralTtsSpeaker({
        store: new ModelStore(new CacheStoragePackCache()),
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
      // Issue #24 (AC-2): boot restore — at most the most recent
      // CAPTION_WINDOW_CAP entries enter memory; storage stays untouched.
      setCaptions(restoreCaptions(pair));
      setScreen({ kind: 'ready' });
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
    const store = new ModelStore(new CacheStoragePackCache());
    setStorageBytes(await store.totalBytes());
  }

  // AC-NTTS-2: one-click neural-voice download offer. Fired (once per
  // language) when TTS speaks but the tts-<lang> pack is missing; offline
  // manifest failures keep the Web Speech fallback with no offer.
  async function offerNeuralVoice(lang: Lang): Promise<void> {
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
    const store = new ModelStore(new CacheStoragePackCache(), new Downloader());
    try {
      const manifest = await fetchManifestWithLocalOverride(fetch);
      const pack = manifest.find((p) => p.id === neuralTtsPackId(lang));
      if (!pack) throw new Error(`Neural voice pack '${neuralTtsPackId(lang)}' is not in the manifest`);
      await store.install(pack, (p) => setDownload({ id: pack.id, fraction: p.fraction }));
      setDownload(null);
      setNeuralOffer(null);
      await refreshNeuralPacks(neuralSpeaker);
      await refreshStorage(); // AC-NTTS-8: the storage panel now includes it
    } catch (err) {
      setDownload(null);
      // Existing error taxonomy (AC-15): actionable, dismissible banner.
      setDownloadError(gateErrorMessage(toAppError(err)));
    }
  }

  /** Scan installed tts-<lang> packs into the neural speaker's routing view. */
  async function refreshNeuralPacks(neural: NeuralTtsSpeaker): Promise<void> {
    const store = new ModelStore(new CacheStoragePackCache());
    await neural.refreshInstalled(async () => (await store.listInstalled()).map((m) => m.id));
  }

  useEffect(() => {
    if (screen.kind === 'ready') void refreshStorage();
    if (screen.kind === 'ready') void refreshNeuralPacks(neuralSpeaker);
  }, [screen.kind, neuralSpeaker]);

  // Issue #28: memory watchdog (AC-WD-1..6), started once the app reaches
  // the ready screen. Boot first consumes the `watchdog.reloading` marker
  // left by an auto-reload (toast + clear; the #24 restore path above has
  // already rehydrated the captions — nothing new is persisted), then the
  // sampler runs (or disables itself with one debug log when
  // `performance.memory` is absent, AC-WD-5).
  useEffect(() => {
    if (screen.kind !== 'ready') return;
    const storage = safeSessionStorage();
    const bootMarker = readReloadMarker(storage);
    clearReloadMarker(storage); // must not survive a subsequent manual reload
    if (bootMarker) {
      setWatchdogToast('Reloaded to free memory');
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

  /**
   * Issue #14 (AC-5): install the offered variant voice pack (tts-<lang>-2)
   * through the same consented download pipeline, then re-scan the routing
   * view so the new voice is used for future speaks.
   */
  async function installVariantVoice(): Promise<void> {
    const lang = variantOffer;
    if (!lang) return;
    // Issue #17: the download pipeline lives in variantOfferFlow (never
    // throws — failures come back as { ok: false, error }).
    const result = await installVariantPack(lang, {
      fetchFn: fetch,
      store: new ModelStore(new CacheStoragePackCache(), new Downloader()),
      onProgress: (id, fraction) => setDownload({ id, fraction }),
      refresh: async () => {
        await refreshNeuralPacks(neuralSpeaker);
        await refreshStorage();
      },
    });
    // Issue #17: BOTH outcomes dismiss the banner. Success (AC-1): the pack
    // is in, so installed-state suppression takes over. Failure (AC-5): no
    // stuck offer and no offer+error pair — the actionable error is shown
    // and the one-time slot stays consumed (a later session may offer again
    // since the pack is still missing).
    setDownload(null);
    setVariantOffer(null);
    if (!result.ok) setDownloadError(result.error);
  }

  async function ensureModels(targetPair: LangPair): Promise<{ ok: boolean; error: string | null }> {
    // AC-14/AC-15: cache-first gate (logic in src/app/modelGate.ts, backed by
    // src/models/planner.ts). A fully cached pair starts with ZERO network
    // calls; only genuinely missing packs hit the manifest/download path, and
    // a network failure there degrades to the dismissible non-blocking
    // offline banner instead of blocking the session.
    const store = new ModelStore(new CacheStoragePackCache(), new Downloader());
    const result = await ensureModelsForPair(
      {
        store,
        onProgress: (id, p) => setDownload({ id, fraction: p.fraction }),
      },
      targetPair,
    );
    setDownload(null);
    setOffline(result.offline);
    if (result.error) setDownloadError(result.error);
    await refreshStorage();
    return { ok: result.ok, error: result.error };
  }

  /**
   * Issue #14 (AC-5): offer the variant voice pack (tts-<lang>-2) once per
   * language when a second distinct speaker was voiced. The offeredSet
   * guarantees the one-time semantics; Decline simply never re-offers (the
   * pitch/length-scale fallback path is unaffected).
   */
  const variantOffers = useRef(new VariantOfferPolicy());
  const [variantOffer, setVariantOffer] = useState<Lang | null>(null);
  function offerVariantOnce(lang: Lang): void {
    // Issue #17 (AC-3): the full gate — #15 base pack + installed variant
    // state (cross-session suppression; declines stay per-session per the
    // confirmed UX) + the one-time policy slot — lives in decideVariantOffer
    // (pure, headless-tested). The slot is consumed only when a banner is
    // actually shown.
    if (!decideVariantOffer({
      baseSpeakable: neuralSpeaker.canSpeak(lang),
      installedVoices: neuralSpeaker.installedVoices(lang),
      alreadyOffered: variantOffers.current.wasOffered(lang),
    })) {
      return;
    }
    variantOffers.current.markOffered(lang);
    setVariantOffer(lang);
  }

  async function startSession() {
    setMicError(null);
    setDownloadError(null);
    setStorageError(null);
    // Issue #10 (AC-DL-1/5/6): plan first — cached pairs start with zero
    // prompts and zero downloads; missing+online packs require consent;
    // offline+missing keeps the non-blocking banner path (no prompt).
    const plan = await planModelsForPair(
      { store: new ModelStore(new CacheStoragePackCache()) },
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
    if (!(await ensureModels(pair)).ok) return;
    // Engine selection (issue #2): real TinyASR/Bergamot WASM engines whenever
    // the packs are cached and the WASM runtimes are present — including demo
    // mode (a plain browser is exactly how real engines get verified). Mocks
    // are the fallback when packs/runtimes are missing. The active mode shows
    // in the badge.
    const engineStore = new ModelStore(new CacheStoragePackCache());
    const selection = await selectEngineMode(engineStore, pair, { probeRuntime: httpRuntimeProbe() });
    const mode: EngineMode = selection.mode;
    setEngineMode(mode);
    setEngineError(null);
    setMtError(null);
    engineRef.current?.dispose();
    const engineCtx = createEngineContext({
      mode,
      store: engineStore,
      onEngineError: (message) => setEngineError(message),
    });
    engineRef.current = engineCtx;
    const pipeline = new AsrPipeline({
      initialPair: pair, // honor a pre-Start pair selection (AC-8 start state)
      // Issue #24 (AC-2): restore the persisted history window into pipeline
      // state so the display survives Start/stop cycles (storage keeps all).
      initialCaptions: restoreCaptions(pair),
      getAsrEngine: (p, _generation, cb) => engineCtx.createAsr(p, cb),
      getMtEngine: (p) => engineCtx.getMt(p),
      latency,
      onState: (s) => {
        setCaptions(s.captions);
        setPhase(s.phase);
      },
      onTranslationError: setMtError,
      // Issue #11: on-device diarization of the single captured stream —
      // injectable like the other seams; disabled entirely when the toggle
      // is OFF (byte-identical captions/speech, AC-4). No model pack, no
      // consent flow, nothing added to requiredPackIds (AC-5). The factory
      // lets the pipeline attach a diarizer lazily when the toggle is
      // switched ON mid-session (QA loop 1, Defect 3).
      diarizer: diarizationOn ? createDiarizer() : null,
      createDiarizer: () => createDiarizer(),
      // Issue #7 + #11: speak each finalized translation once, in the target
      // language of the pair (never partials — this only fires on
      // TRANSLATED), with the segment's diarized speaker identity so each
      // speaker gets a distinct local voice (AC-7..AC-11).
      onTranslated: (segmentId, translatedText, translatedPair, speakerId, sourceText) => {
        speaker.speakFinalized(segmentId, translatedText, parsePair(translatedPair).to, speakerId);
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
        // Issue #14 (AC-5): once a SECOND distinct speaker was voiced, offer
        // the variant voice pack — exactly once per language (Decline keeps
        // the single-voice pitch/length-scale fallback; never re-offered).
        // Issues #15 (AC-5/AC-6) + #17 (AC-2/AC-3): the full gate (base pack
        // installed, variant not already installed, one-time slot) lives in
        // decideVariantOffer via offerVariantOnce.
        if (speakerId !== undefined && speakerId > 1) {
          offerVariantOnce(parsePair(translatedPair).to);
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
    try {
      if (!opts.skipConsent) {
        // Issue #10 (AC-DL-4): ask before downloading the new pair's packs.
        const plan = await planModelsForPair(
          { store: new ModelStore(new CacheStoragePackCache()) },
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
      // Self-sufficient hot switch (issue-2 follow-up): packs first, then
      // engine re-selection/rebuild, then the AC-8 pipeline switch. On
      // failure the session stays on the current pair (no broken mixed
      // state) with an actionable error; recovery = tap the pair again.
      await hotSwitchPair(
        {
          ensureModels,
          selectMode: (p) =>
            selectEngineMode(new ModelStore(new CacheStoragePackCache()), p, {
              probeRuntime: httpRuntimeProbe(),
            }),
          currentMode: engineRef.current?.mode ?? engineMode,
          rebuildContext: (mode) => {
            setEngineMode(mode);
            engineRef.current?.dispose();
            engineRef.current = createEngineContext({
              mode,
              store: new ModelStore(new CacheStoragePackCache()),
              onEngineError: setEngineError,
            });
          },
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
    const store = new ModelStore(new CacheStoragePackCache());
    await store.clearAll(); // never touches transcripts (separate namespace)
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
  return (
    <div>
      <h1>
        Live Translator{' '}
        <span class="engine-badge" data-engine={engineMode}>
          engine: {engineMode}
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
          auto-reload (marker consumed; session restored from storage). */}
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
      {variantOffer && (
        <VariantVoiceOffer
          onDownload={() => void installVariantVoice()}
          onDecline={() => setVariantOffer(null)}
        />
      )}
      <div class="row">
        <LanguageSelector
          pair={pair}
          enabled={!switchingPair && !pendingConsent}
          onSelect={(p) => void switchPair(p)}
        />
        <SpeechToggle
          on={effectiveSpeakOn}
          onToggle={(next) => {
            setSpeakOn(next);
            speaker.setEnabled(next);
          }}
        />
        <DiarizationToggle
          on={diarizationOn}
          onToggle={(next) => {
            setDiarizationOn(next);
            writeDiarizationEnabled(next, (globalThis as { localStorage?: DiarizationStorage }).localStorage);
            // Mid-session (QA loop 1, Defects 1+3): OFF stops labels AND
            // diarizer consultation immediately; ON attaches a fresh
            // diarizer via the pipeline factory (works even when the
            // session started OFF) — future captions gain labels at once.
            pipelineRef.current?.setDiarizationEnabled(next);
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

