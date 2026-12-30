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
import { MockAsrEngine } from '../asr/engine';
import { PivotTranslator, type MtEngine } from '../mt/translator';
import { ModelStore } from '../models/store';
import { CacheStoragePackCache } from '../models/cacheStorageAdapter';
import { requiredPackIds } from '../models/packIds';
import { Downloader } from '../models/downloader';
import { LatencyRecorder } from '../shared/latency';
import { AppError, ErrorCode, toAppError } from '../shared/errors';
import type { Caption, Lang, LangPair, ModelPackDescriptor } from '../shared/types';
import { CaptionsView, LanguageSelector, StoragePanel } from './components';

type Screen =
  | { kind: 'loading' }
  | { kind: 'unsupported'; missing: string[] }
  | { kind: 'session-invalid'; reason: string }
  | { kind: 'ready' };

/** Release manifest (GitHub Releases, BA Resolved Decision 4). */
async function fetchManifest(fetchFn: typeof fetch): Promise<ModelPackDescriptor[]> {
  const res = await fetchFn('/models/manifest.json');
  if (!res.ok) throw new Error(`manifest fetch failed: HTTP ${res.status}`);
  return (await res.json()) as ModelPackDescriptor[];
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
      setScreen({ kind: 'ready' });
    })();
  }, []);

  // AC-16: deterministic stop/pause on backgrounding, clean resume on return.
  useEffect(() => {
    if (screen.kind !== 'ready') return;
    return registerBackgroundingHooks(webAppRef.current, {
      onBackground: () => {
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

  useEffect(() => {
    if (screen.kind === 'ready') void refreshStorage();
  }, [screen.kind]);

  async function ensureModels(targetPair: LangPair): Promise<boolean> {
    // AC-14: cache-first. A fully cached pair starts with zero network
    // calls; only genuinely missing packs hit the manifest/download path,
    // and any failure there degrades to the dismissible offline banner
    // instead of blocking the session (AC-14/AC-15).
    const store = new ModelStore(new CacheStoragePackCache(), new Downloader());
    const installed = await store.listInstalled();
    const have = new Set(installed.map((m) => m.id));
    const missing = requiredPackIds(targetPair).filter((id) => !have.has(id));
    if (missing.length === 0) {
      setOffline(false);
      await refreshStorage();
      return true;
    }
    try {
      const manifest = await fetchManifest(fetch);
      const toInstall = manifest.filter((p) => missing.includes(p.id));
      for (const pack of toInstall) {
        setDownload({ id: pack.id, fraction: 0 });
        await store.install(pack, (p) =>
          setDownload({ id: pack.id, fraction: p.fraction }),
        );
      }
      setDownload(null);
      await refreshStorage();
      return true;
    } catch (err) {
      const appErr = toAppError(err);
      setDownload(null);
      // AC-14: cached packs keep the session usable without the network.
      if (appErr.code === ErrorCode.NetworkOffline) {
        setOffline(true); // dismissible, non-blocking banner (AC-14)
        return true;
      }
      // AC-15: actionable error (quota guidance / retry later).
      setDownloadError(appErrorMessage(appErr));
      return false;
    }
  }

  function appErrorMessage(err: AppError): string {
    if (err.code === ErrorCode.StorageQuotaExceeded) {
      return 'Not enough storage for models. Free up space (or clear cached models below) and retry.';
    }
    if (err.code === ErrorCode.ChecksumMismatch) {
      return 'Model download was corrupted. Tap Start again to retry.';
    }
    return `${err.message} You can retry later.`;
  }

  async function startSession() {
    setMicError(null);
    setDownloadError(null);
    if (!(await ensureModels(pair))) return;
    // Real TinyASR/Bergamot WASM engines are constructed from the cached
    // packs here once artifacts ship; the mock pipeline keeps the shell
    // fully exercisable meanwhile (AC-9/AC-10).
    const pipeline = new AsrPipeline({
      getAsrEngine: (p, _generation, cb) =>
        new MockAsrEngine(p.split('->')[0] as 'de' | 'en' | 'vi', cb),
      getMtEngine: async () => new PivotTranslator(new FakeMt()),
      latency,
      onState: (s) => {
        setCaptions(s.captions);
        setPhase(s.phase);
      },
    });
    pipelineRef.current = pipeline;
    const capture = new MicCapture({
      getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
      createAudioContext: () => new AudioContext({ sampleRate: 16000 }),
      workletUrl: '/worklets/pcm-capture.js',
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
    await captureRef.current?.stop(); // AC-4: OS mic released, worklet disconnected
    captureRef.current = null;
    await pipelineRef.current?.stop();
    setPhase('stopped');
  }

  async function switchPair(next: LangPair) {
    if (next === pair) return;
    setPair(next);
    await pipelineRef.current?.switchPair(next); // AC-8 hot switch, no reload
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
      <h1>Live Translator</h1>
      {demoMode && (
        <div class="banner" style="background:#1e3a5f; color:#93c5fd; padding:8px; margin-bottom:8px; border-radius:4px;">
          🎭 Demo mode — running outside Telegram with mock engines
        </div>
      )}
      {offline && (
        <div class="banner offline">
          Offline — running with cached models. Captions keep working; no cloud calls.
        </div>
      )}
      {resumedBanner && (
        <div class="banner offline">
          Session resumed after backgrounding. Transcript preserved.
          <button class="link" onClick={() => setResumedBanner(false)}>Dismiss</button>
        </div>
      )}
      {micError && <div class="banner warn">{micError}</div>}
      {downloadError && <div class="banner warn">{downloadError}</div>}
      {download && (
        <div class="banner">Downloading {download.id}: {Math.round(download.fraction * 100)}%</div>
      )}
      <LanguageSelector pair={pair} enabled onSelect={(p) => void switchPair(p)} />
      <CaptionsView captions={captions} />
      <div class="controls">
        {recording && <span class="record-dot" aria-label="recording" />}
        {!recording ? (
          <button onClick={() => void startSession()}>Start</button>
        ) : (
          <button onClick={() => void stopSession()}>Stop</button>
        )}
        {phase === 'paused' && <span>Paused (backgrounded) — tap Start to resume</span>}
      </div>
      <StoragePanel bytes={storageBytes} onClear={() => void clearModels()} />
    </div>
  );
}

/** Dev/test MT stub used until the Bergamot artifacts ship (see README). */
class FakeMt implements MtEngine {
  async loadPair(): Promise<void> {}
  async translate(text: string, _from: Lang, to: Lang): Promise<string> {
    return `[${to}] ${text}`;
  }
}
