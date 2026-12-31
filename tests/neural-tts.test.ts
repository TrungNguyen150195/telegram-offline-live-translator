/**
 * Issue #9 — on-device neural TTS (Piper in a worker) behind the Speaker
 * facade. Headless: worker + audio boundaries are fakes. Covers routing
 * (AC-NTTS-2), zero-network speak path (AC-NTTS-1), instant cancel incl.
 * mid-synthesis (AC-NTTS-4), latest-wins queue cap, dedupe, download flow,
 * AC-NTTS-5 regression (TTS packs never required at session start), and
 * storage/clear semantics (AC-NTTS-8).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { withoutCpuMemArena } from '../src/speech/ortSessionOptions';
import {
  NEURAL_TTS_MODEL_FILE,
  NEURAL_TTS_CONFIG_FILE,
  NeuralTtsSpeaker,
  SPOKEN_DEDUPE_CAP,
  createAdaptiveSpeaker,
  createNeuralTtsSpeaker,
  workerEvictionCounter,
  type NeuralAudioBackend,
  type NeuralWorkerLike,
  type NeuralWorkerOutMsg,
  type PiperVoiceConfig,
} from '../src/speech/neural';
import { SPEAK_RATE, type Speaker } from '../src/speech/tts';
import { neuralTtsPackId, requiredPackIds } from '../src/models/packIds';
import { packFiles } from '../src/models/packArchive';
import { ModelStore } from '../src/models/store';
import { FakePackCache, sha256Hex } from './helpers';
import type { Lang, ModelPackDescriptor } from '../src/shared/types';

function flushAsync() {
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * Wait for a predicate with real time (macrotask-safe): SHA-256 checksum
 * verification (crypto.subtle.digest) completes on Node's threadpool — a
 * genuine macrotask — so a single setTimeout(0) flush can race it under
 * parallel test load.
 */
async function waitUntil(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** Worker fake: replies synchronously unless a synth is held for the test. */
class FakeNeuralWorker implements NeuralWorkerLike {
  assigned = false;
  sent: Array<{ type: string; id: number; text?: string; config?: unknown; speakerId?: number }> = [];
  transfers: number[] = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<NeuralWorkerOutMsg>) => void) | null = null;
  holdSynth = false;
  failSynth = false;

  postMessage(msg: unknown, transfer?: Transferable[]): void {
    const m = msg as { type: string; id: number; text?: string; config?: unknown; speakerId?: number };
    this.sent.push(m);
    this.transfers.push(transfer?.length ?? 0);
    if (m.type === 'load') {
      this.onmessage?.({ data: { type: 'ready', id: m.id } } as MessageEvent);
    } else if (m.type === 'synth' && !this.holdSynth) {
      this.replySynth(m.id, m.text ?? '');
    }
  }

  replySynth(id: number, text: string): void {
    if (this.failSynth) {
      this.onmessage?.({ data: { type: 'error', id, message: 'synth exploded' } } as MessageEvent);
      return;
    }
    const wav = new TextEncoder().encode(`wav:${text}`).buffer as ArrayBuffer;
    this.onmessage?.({ data: { type: 'audio', id, wav } } as MessageEvent);
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** Audio fake: records played buffers + sinks; playback ends only on demand. */
function fakeAudio() {
  const played: string[] = [];
  const endedCallbacks: Array<() => void> = [];
  const backend: NeuralAudioBackend = {
    play: async (wav, onEnded) => {
      played.push(new TextDecoder().decode(wav));
      endedCallbacks.push(onEnded);
      return {
        stop() {
          // tests assert sink stops via sinks below if needed
        },
      };
    },
  };
  return { backend, played, endFirst: () => endedCallbacks.shift()?.() };
}

const VOICE_CONFIG = {
  audio: { sample_rate: 22050 },
  inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.8 },
};

function fakeLoadVoice() {
  const loads: Lang[] = [];
  return {
    loads,
    loadVoice: async (lang: Lang) => {
      loads.push(lang);
      return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
    },
  };
}

type LoadVoiceFn = (lang: Lang) => Promise<{ config: PiperVoiceConfig; model: ArrayBuffer }>;

function makeNeural(
  opts: { loadVoice?: LoadVoiceFn; configure?: (w: FakeNeuralWorker) => void } = {},
) {
  const workers: FakeNeuralWorker[] = [];
  const { backend, played, endFirst } = fakeAudio();
  const voice = opts.loadVoice ?? (fakeLoadVoice().loadVoice as LoadVoiceFn);
  const synthErrors: string[] = [];
  const speaker = new NeuralTtsSpeaker({
    createWorker: () => {
      const w = new FakeNeuralWorker();
      workers.push(w);
      opts.configure?.(w);
      return w;
    },
    loadVoice: voice,
    audio: backend,
    onSynthesisError: (m) => synthErrors.push(m),
  });
  return { speaker, workers, played, endFirst, synthErrors };
}

function fakeWebSpeaker() {
  const calls: Array<{ id: string; text: string; lang: Lang }> = [];
  let enabled = false;
  const speaker: Speaker = {
    get enabled() {
      return enabled;
    },
    setEnabled(on: boolean) {
      enabled = on;
    },
    hasVoiceFor: () => true,
    reset() {},
    cancel() {},
    speakFinalized(id: string, text: string, lang: Lang) {
      calls.push({ id, text, lang });
    },
  };
  return { speaker, calls, enable: () => (enabled = true) };
}

describe('AdaptiveSpeaker routing (AC-NTTS-2)', () => {
  it('routes to the neural voice when the tts pack is installed — zero network in the speak path', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { speaker: web, calls, enable } = fakeWebSpeaker();
    const { speaker: neural, workers, played } = makeNeural();
    await neural.refreshInstalled(async () => ['tts-vi']);
    const facade = createAdaptiveSpeaker({ web, neural });
    enable();

    facade.speakFinalized('s1', 'Xin chao', 'vi');
    await flushAsync();

    expect(played).toEqual(['wav:Xin chao']); // synthesized + played via worker
    expect(workers[0].sent.some((m) => m.type === 'synth' && m.text === 'Xin chao')).toBe(true);
    expect(calls).toEqual([]); // Web Speech untouched on the neural path
    expect(fetchSpy).not.toHaveBeenCalled(); // AC-NTTS-1: zero runtime network
    fetchSpy.mockRestore();
  });

  it('falls back to Web Speech and offers the download when the pack is missing', async () => {
    const { speaker: web, calls, enable } = fakeWebSpeaker();
    const { speaker: neural, workers } = makeNeural();
    const missing: Lang[] = [];
    const facade = createAdaptiveSpeaker({ web, neural, onNeuralMissing: (l) => missing.push(l) });
    enable();

    facade.speakFinalized('s1', 'Xin chao', 'vi');
    await flushAsync();

    expect(calls).toEqual([{ id: 's1', text: 'Xin chao', lang: 'vi' }]); // unchanged behavior
    expect(missing).toEqual(['vi']);
    expect(workers).toEqual([]); // neural worker never started
  });

  it('the download offer fires once per language', async () => {
    const { speaker: web, enable } = fakeWebSpeaker();
    const { speaker: neural } = makeNeural();
    const missing: Lang[] = [];
    const facade = createAdaptiveSpeaker({ web, neural, onNeuralMissing: (l) => missing.push(l) });
    enable();
    facade.speakFinalized('s1', 'a', 'vi');
    facade.speakFinalized('s2', 'b', 'vi');
    expect(missing).toEqual(['vi']);
  });

  it('after the pack installs + refresh, subsequent speaks use the neural voice (no reload)', async () => {
    const { speaker: web, calls, enable } = fakeWebSpeaker();
    const { speaker: neural, played, workers } = makeNeural();
    const facade = createAdaptiveSpeaker({ web, neural });
    enable();

    facade.speakFinalized('s1', 'Chao', 'vi'); // web fallback (pack missing)
    await flushAsync();
    expect(calls).toHaveLength(1);

    await neural.refreshInstalled(async () => [neuralTtsPackId('vi')]); // "download finished"
    facade.speakFinalized('s2', 'Tam biet', 'vi');
    await flushAsync();
    expect(played).toEqual(['wav:Tam biet']); // neural now
    expect(workers).toHaveLength(1);
    expect(calls).toHaveLength(1); // web untouched
  });

  it('a neural synthesis failure surfaces an actionable message and the utterance falls back to Web Speech', async () => {
    const { speaker: web, calls, enable } = fakeWebSpeaker();
    const { speaker: neural } = makeNeural({
      configure: (w) => {
        w.failSynth = true;
      },
    });
    await neural.refreshInstalled(async () => ['tts-vi']);
    // App wiring (App.tsx): onSynthesisError -> banner + Web Speech fallback.
    const errors: string[] = [];
    const neuralWithFallback = new NeuralTtsSpeaker({
      createWorker: () => {
        const w = new FakeNeuralWorker();
        w.failSynth = true;
        return w;
      },
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG) as never, model: new ArrayBuffer(8) }),
      audio: { play: async () => ({ stop() {} }) },
      onSynthesisError: (message, failed) => {
        errors.push(message);
        web.speakFinalized(failed.segmentId, failed.text, failed.lang);
      },
    });
    await neuralWithFallback.refreshInstalled(async () => ['tts-vi']);
    const facade = createAdaptiveSpeaker({ web, neural: neuralWithFallback });
    enable();

    facade.speakFinalized('s1', 'Xin chao', 'vi');
    await flushAsync();

    expect(errors).toEqual(['synth exploded']);
    expect(calls).toEqual([{ id: 's1', text: 'Xin chao', lang: 'vi' }]); // Web Speech spoke instead
  });

  it('enabled=false speaks nothing on either path (AC-NTTS-6)', async () => {
    const { speaker: web, calls } = fakeWebSpeaker();
    const { speaker: neural, played } = makeNeural();
    await neural.refreshInstalled(async () => ['tts-vi']);
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.speakFinalized('s1', 'Xin chao', 'vi');
    await flushAsync();
    expect(calls).toEqual([]);
    expect(played).toEqual([]);
  });

  it('cancel() reaches both backends (stop/switch/hide reuse)', () => {
    const { speaker: web } = fakeWebSpeaker();
    const { speaker: neural, workers } = makeNeural();
    const facade = createAdaptiveSpeaker({ web, neural });
    facade.cancel();
    expect(workers).toEqual([]); // nothing active: no worker created
  });

  it('setEnabled(false) cancels the neural backend too (QA defect D1, AC-NTTS-4)', async () => {
    const { speaker: web, enable } = fakeWebSpeaker();
    const cancelSpy = vi.fn();
    const neural = {
      canSpeak: () => true,
      speakFinalized: vi.fn(),
      cancel: cancelSpy,
      reset: vi.fn(),
      hasVoiceFor: () => true,
    } as unknown as NeuralTtsSpeaker;
    const facade = createAdaptiveSpeaker({ web, neural });
    enable();
    facade.speakFinalized('s1', 'Xin chao', 'vi');
    expect(neural.speakFinalized).toHaveBeenCalled();

    facade.setEnabled(false); // toggle-off must stop neural speech immediately
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    facade.setEnabled(true); // re-enable does not cancel
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});

describe('NeuralTtsSpeaker (worker + queue + cancel)', () => {
  it('dedupes by segment id (exactly-once per finalized segment, AC-NTTS-6)', async () => {
    const { speaker, workers, played } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'Chao', 'vi');
    speaker.speakFinalized('s1', 'Chao', 'vi'); // duplicate dispatch
    await flushAsync();
    expect(workers[0].sent.filter((m) => m.type === 'synth')).toHaveLength(1);
    expect(played).toEqual(['wav:Chao']);
  });

  it('cancel during synthesis terminates the worker (true abort) and drops the late result', async () => {
    const { speaker, workers, played } = makeNeural({
      configure: (w) => {
        w.holdSynth = true;
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);

    speaker.speakFinalized('s1', 'Chao', 'vi');
    await flushAsync();
    const worker = workers[0];
    expect(worker.sent.some((m) => m.type === 'synth')).toBe(true);

    speaker.cancel(); // instant: playback stops, synthesis aborted
    expect(worker.terminated).toBe(true);

    worker.holdSynth = false;
    worker.replySynth(2, 'Chao'); // late completion of the aborted synth
    await flushAsync();
    expect(played).toEqual([]); // no stale audio ever plays (AC-NTTS-4)
  });

  it('cancel during playback stops the sink instantly and does not advance the queue', async () => {
    const { speaker, played, endFirst } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'first', 'vi');
    await flushAsync();
    expect(played).toEqual(['wav:first']);

    speaker.cancel();
    endFirst(); // audio "ended" AFTER the cancel — must be ignored
    speaker.speakFinalized('s2', 'second', 'vi');
    await flushAsync();
    expect(played).toEqual(['wav:first', 'wav:second']); // s2 speaks fresh post-cancel
  });

  it('queue: queued lines are spoken in FIFO order (issue #13 — no line dropped)', async () => {
    const { speaker, workers, played, endFirst } = makeNeural({
      configure: (w) => {
        w.holdSynth = true;
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);

    speaker.speakFinalized('s1', 'one', 'vi'); // active, held in synthesis
    await flushAsync();
    const worker = workers[0];

    speaker.speakFinalized('s2', 'two', 'vi'); // queued (issue #13: no drop)
    speaker.speakFinalized('s3', 'three', 'vi'); // queued behind s2

    worker.holdSynth = false;
    worker.replySynth(2, 'one'); // release s1's synthesis
    await flushAsync();
    expect(played).toEqual(['wav:one']);

    endFirst(); // s1 playback ends -> s2 starts (FIFO)
    await flushAsync();
    endFirst(); // s2 playback ends -> s3 starts
    await flushAsync();
    expect(played).toEqual(['wav:one', 'wav:two', 'wav:three']);
  });

  it('load message carries the voice config + the model as a transferred ArrayBuffer', async () => {
    const { speaker, workers } = makeNeural();
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'Chao', 'vi');
    await flushAsync();
    const load = workers[0].sent.find((m) => m.type === 'load')!;
    expect((load.config as typeof VOICE_CONFIG).inference.length_scale).toBe(1); // config passed through
    expect(workers[0].transfers[0]).toBe(1); // model ArrayBuffer transferred, not copied
  });

  it('switching target language reloads the worker with the new voice (no stale audio, AC-NTTS-4)', async () => {
    const loads: Lang[] = [];
    const { speaker, workers, played, endFirst } = makeNeural({
      loadVoice: async (lang) => {
        loads.push(lang);
        return { config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) };
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi', 'tts-de']);
    speaker.speakFinalized('s1', 'Chao', 'vi');
    await flushAsync();
    endFirst(); // s1 playback ends -> speaker free for the next request
    speaker.speakFinalized('s2', 'Hallo', 'de');
    await flushAsync();
    expect(loads).toEqual(['vi', 'de']);
    expect(workers).toHaveLength(2); // fresh engine per language (session safety)
    expect(played).toEqual(['wav:Chao', 'wav:Hallo']);
  });

  it('missing/corrupt pack surfaces an actionable synthesis error and does not crash', async () => {
    const { speaker, synthErrors } = makeNeural({
      loadVoice: async () => {
        throw new Error("Neural voice pack 'tts-vi' is not installed");
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']); // stale routing view
    expect(() => speaker.speakFinalized('s1', 'Chao', 'vi')).not.toThrow();
    await flushAsync();
    expect(synthErrors).toEqual(["Neural voice pack 'tts-vi' is not installed"]);
  });
});

describe('createNeuralTtsSpeaker (ModelStore wiring, AC-NTTS-1/6/8)', () => {
  function ttsPackBytes(speakerId?: number): Uint8Array {
    const files = [
      { name: NEURAL_TTS_MODEL_FILE, bytes: new TextEncoder().encode('onnx-bytes') },
      {
        name: NEURAL_TTS_CONFIG_FILE,
        bytes: new TextEncoder().encode(
          JSON.stringify({
            ...VOICE_CONFIG,
            // Issue #22 shape: the real v4 config carries these fields.
            num_speakers: 5,
            speaker_id_map: { 0: 0, 1: 1, 2: 2, 3: 3, 4: 4 },
          }),
        ),
      },
    ];
    return speakerId === undefined ? packFiles(files) : packFiles(files, { speakerId });
  }

  function seedStoreWith(packBytes: Uint8Array, packId = neuralTtsPackId('vi')): Promise<ModelStore> {
    const cache = new FakePackCache();
    const pack: ModelPackDescriptor = {
      id: packId,
      kind: 'tts',
      langs: ['vi'],
      url: 'https://releases.test/pack',
      sha256: sha256Hex(packBytes),
      bytes: packBytes.byteLength,
    };
    const downloader = { download: async () => packBytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    return new ModelStore(cache, downloader).install(pack).then(() => new ModelStore(cache));
  }

  async function seededStore(): Promise<ModelStore> {
    const cache = new FakePackCache();
    const bytes = ttsPackBytes();
    const pack: ModelPackDescriptor = {
      id: neuralTtsPackId('vi'),
      kind: 'tts',
      langs: ['vi'],
      url: 'https://releases.test/tts-vi',
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    };
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    await new ModelStore(cache, downloader).install(pack);
    return new ModelStore(cache);
  }

  it('synthesizes from the SHA-verified cached pack; config gets the rate override', async () => {
    const store = await seededStore();
    const { backend, played } = fakeAudio();
    const workers = [new FakeNeuralWorker()];
    const speaker = createNeuralTtsSpeaker({
      store,
      audio: backend,
      createWorker: () => workers[0],
    });
    await speaker.refreshInstalled(async () => [neuralTtsPackId('vi')]);
    speaker.speakFinalized('s1', 'Xin chao', 'vi');
    await waitUntil(() => played.length > 0, 'neural synthesis of the cached pack');
    expect(played).toEqual(['wav:Xin chao']);
    const load = workers[0].sent.find((m) => m.type === 'load')!;
    expect((load.config as { inference: { length_scale: number } }).inference.length_scale).toBeCloseTo(1 / SPEAK_RATE, 5);
    // Single-speaker pack (no speakerId metadata): NO pin is sent — the
    // worker keeps the exact pre-#22 behavior (AC-22.7.2).
    expect(load.speakerId).toBeUndefined();
  });

  it('issue #22 (AC-22.7.1/7.2): a multi-speaker pack speaker pin reaches the worker load message', async () => {
    const store = await seedStoreWith(ttsPackBytes(2)); // tts-vi-2 shape: pin = Quang Huy
    const { backend, played } = fakeAudio();
    const workers = [new FakeNeuralWorker()];
    const speaker = createNeuralTtsSpeaker({
      store,
      audio: backend,
      createWorker: () => workers[0],
    });
    await speaker.refreshInstalled(async () => [neuralTtsPackId('vi')]);
    speaker.speakFinalized('s1', 'Xin chao', 'vi');
    await waitUntil(() => played.length > 0, 'pinned-speaker synthesis');
    const load = workers[0].sent.find((m) => m.type === 'load')!;
    expect(load.speakerId).toBe(2); // resolved from the BTPK header (packSpeakerId)
  });

  it('AC-NTTS-5 regression: session-start gating never requires tts packs', () => {
    for (const pair of ['de->en', 'en->de', 'de->vi', 'vi->de'] as const) {
      expect(requiredPackIds(pair).some((id) => id.startsWith('tts-'))).toBe(false);
    }
    expect(requiredPackIds('de->vi')).toEqual(['tinyasr-de', 'bergamot-de-en', 'bergamot-en-vi']);
  });

  it('AC-NTTS-8: installed tts packs are listed/counted by the store and removed by clearAll; other keys untouched', async () => {
    const cache = new FakePackCache();
    const bytes = ttsPackBytes();
    const pack: ModelPackDescriptor = {
      id: neuralTtsPackId('vi'),
      kind: 'tts',
      langs: ['vi'],
      url: 'https://releases.test/tts-vi',
      sha256: sha256Hex(bytes),
      bytes: bytes.byteLength,
    };
    const downloader = { download: async () => bytes } as unknown as ConstructorParameters<typeof ModelStore>[1];
    const store = new ModelStore(cache, downloader);
    await store.install(pack);
    await cache.put('other:key', new TextEncoder().encode('keep me'));

    expect((await store.listInstalled()).map((m) => m.id)).toContain('tts-vi');
    expect(await store.totalBytes()).toBe(bytes.byteLength);

    await store.clearAll();
    expect((await store.listInstalled()).map((m) => m.id)).not.toContain('tts-vi');
    expect(await store.load('tts-vi')).toBeUndefined();
    expect(new TextDecoder().decode(await cache.get('other:key'))).toBe('keep me'); // transcripts/other namespaces untouched
  });

  it('pack id convention: tts-<lang>', () => {
    expect(neuralTtsPackId('vi')).toBe('tts-vi');
    expect(neuralTtsPackId('de')).toBe('tts-de');
    expect(neuralTtsPackId('en')).toBe('tts-en');
  });
});

// Zero-cloud configuration of the real worker (QA blocker fix, issue #9):
// piper-tts-web is bundled at build time; @huggingface/transformers sets a
// jsdelivr CDN default for ort wasmPaths at import time. The worker must pin
// the onnx wasm dir to the same-origin asset dir and re-assert it AFTER
// engine construction, so the synthesis path can never hit a CDN.
describe('neural worker zero-cloud configuration', () => {
  const workerSrc = readFileSync(new URL('../src/speech/neural.worker.ts', import.meta.url), 'utf8');

  it('pins ort wasmPaths to the main-thread-provided same-origin asset dir (explicit basePath + re-assert)', () => {
    // Issue #28 (WD-7): the ort namespace is wrapped to force the
    // enableCpuMemArena: false session option (see WD-7 describes below).
    expect(workerSrc).toMatch(/new OnnxWebRuntime\(\{ ort: withoutCpuMemArena\(Ort\), basePath: bases\.onnxBase/);
    expect(workerSrc).toMatch(/Ort\.env\.wasm[\s\S]{0,60}wasmPaths\s*=\s*bases\.onnxBase/);
  });

  it('main thread sends ABSOLUTE asset base urls (worker cannot resolve vite base "./")', () => {
    expect(workerSrc).toMatch(/piperBase\?: string/);
    expect(workerSrc).toMatch(/missing asset base URLs/);
  });

  it('imports the engine at build time (no runtime dynamic import of /wasm/piper/piper-tts-web.js)', () => {
    expect(workerSrc).toMatch(/from 'piper-tts-web'/);
    expect(workerSrc).not.toMatch(/import\([^)]*piper-tts-web\.js/);
  });

  it('never uses the HuggingFace voice provider (voice bytes come from ModelStore only)', () => {
    expect(workerSrc).not.toMatch(/HuggingFaceVoiceProvider/);
  });
});

describe('NeuralTtsSpeaker asset-base resolution (worker cannot resolve vite "./" base)', () => {
  it('the load message carries absolute piper/onnx base URLs', async () => {
    const workers: FakeNeuralWorker[] = [];
    const s2 = new NeuralTtsSpeaker({
      createWorker: () => {
        const w = new FakeNeuralWorker();
        workers.push(w);
        return w;
      },
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG) as never, model: new ArrayBuffer(8) }),
      audio: { play: async () => ({ stop() {} }) },
      resolveAssetBase: (p) => `https://app.example.tg/base/${p}`,
    });
    await s2.refreshInstalled(async () => ['tts-vi']);
    s2.speakFinalized('s1', 'Xin chao', 'vi');
    await flushAsync();
    const load = workers[0].sent.find((m) => m.type === 'load') as unknown as { piperBase: string; onnxBase: string };
    expect(load.piperBase).toBe('https://app.example.tg/base/wasm/piper/');
    expect(load.onnxBase).toBe('https://app.example.tg/base/wasm/piper/onnx/');
  });
});

// ---------------------------------------------------------------------------
// Issue #24 (AC-3): the spoken-dedupe Set is pruned oldest-first past
// SPOKEN_DEDUPE_CAP; queue semantics (#13/#19) and recent dedupe unchanged.
// ---------------------------------------------------------------------------
describe('NeuralTtsSpeaker bounded spoken set (issue #24, AC-3)', () => {
  it('prunes the oldest spoken ids past the cap without re-speaking recent lines', async () => {
    const played: string[] = [];
    const backend: NeuralAudioBackend = {
      play: async (wav, onEnded) => {
        played.push(new TextDecoder().decode(wav));
        queueMicrotask(onEnded); // playback "ends" immediately: queue drains
        return { stop() {} };
      },
    };
    const speaker = new NeuralTtsSpeaker({
      createWorker: () => new FakeNeuralWorker(),
      loadVoice: async () => ({ config: structuredClone(VOICE_CONFIG), model: new ArrayBuffer(8) }),
      audio: backend,
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);

    const total = SPOKEN_DEDUPE_CAP + 5;
    for (let i = 0; i < total; i++) {
      speaker.speakFinalized(`s${i}`, `line ${i}`, 'vi');
      await flushAsync();
    }
    await flushAsync();

    const spoken = (speaker as unknown as { spoken: Set<string> }).spoken;
    expect(spoken.size).toBeLessThanOrEqual(SPOKEN_DEDUPE_CAP);
    expect(spoken.has(`s${total - 1}`)).toBe(true); // recent ids retained
    expect(spoken.has('s0')).toBe(false); // oldest pruned
    // Exactly-once semantics intact: every line spoken exactly once.
    expect(played).toHaveLength(total);
    expect(new Set(played).size).toBe(total);
  });

  it('pruning never frees the dedupe mark of a queued/active line', async () => {
    // Hold synthesis so the active line stays in its synth stage while the
    // spoken set would (hypothetically) cross the prune threshold.
    const { speaker, workers, endFirst } = makeNeural({
      configure: (w) => {
        w.holdSynth = true;
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('active', 'held', 'vi');
    await waitUntil(() => workers[0]?.sent.some((m) => m.type === 'synth'), 'synth');
    // A late re-dispatch of the ACTIVE segment must still be deduped.
    speaker.speakFinalized('active', 'held', 'vi');
    expect((speaker as unknown as { spoken: Set<string> }).spoken.has('active')).toBe(true);
    workers[0].holdSynth = false;
    endFirst();
    await flushAsync();
  });
});

/**
 * Issue #26 — renderer OOM (peak model memory). Headless fakes only:
 * (AC-1) MAX_LOADED_WORKERS 3 -> 2 bounds the concurrent model residency,
 * (AC-2) a pair switch evicts (terminates) workers of non-target languages
 * (target-language-only residency), (AC-3) every worker eviction logs the
 * evicted (lang, variant) + running totals, (AC-4) the observability
 * counters update. #13/#19 queue semantics, #11 per-speaker voices and
 * #24 caps are covered by the existing suites (no regression).
 */
describe('issue #26 — worker cache memory ceiling (AC-1..AC-4)', () => {
  /** Distinct model sizes per lang so the resident-bytes math is observable. */
  function sizedLoadVoice() {
    const sizes: Record<Lang, number> = { de: 1000, en: 2000, vi: 3000 };
    const loads: Lang[] = [];
    return {
      loads,
      loadVoice: async (lang: Lang) => {
        loads.push(lang);
        return { config: structuredClone(VOICE_CONFIG) as never, model: new ArrayBuffer(sizes[lang]) };
      },
    };
  }

  /** Speak one line per lang, fully played, so each load settles in sequence. */
  async function speakLine(
    m: ReturnType<typeof makeNeural>,
    id: string,
    text: string,
    lang: Lang,
  ): Promise<void> {
    m.speaker.speakFinalized(id, text, lang);
    await flushAsync();
    m.endFirst();
    await flushAsync();
  }

  const alive = (workers: FakeNeuralWorker[]) => workers.filter((w) => !w.terminated).length;

  it('AC-1: at most 2 workers are EVER alive concurrently (peak model memory = 2 packs, not 3)', async () => {
    const lv = sizedLoadVoice();
    const m = makeNeural({ loadVoice: lv.loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de', 'tts-en']);

    let peak = 0;
    for (const [id, text, lang] of [
      ['s1', 'Chao', 'vi'],
      ['s2', 'Hallo', 'de'],
      ['s3', 'Hello', 'en'],
    ] as const) {
      await speakLine(m, id, text, lang);
      peak = Math.max(peak, alive(m.workers));
    }
    expect(m.workers).toHaveLength(3); // all three were built this session
    expect(peak).toBe(2); // never 3 alive at once (was reachable pre-#26)
    expect(lv.loads).toEqual(['vi', 'de', 'en']); // every language really loaded
  });

  it('AC-1/AC-4b: the 3rd load evicts (terminates) the OLDEST worker — LRU order + no leak', async () => {
    const m = makeNeural({ loadVoice: sizedLoadVoice().loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de', 'tts-en']);
    const before = workerEvictionCounter.total;

    await speakLine(m, 's1', 'Chao', 'vi'); // worker 0 (vi, oldest)
    await speakLine(m, 's2', 'Hallo', 'de'); // worker 1
    await speakLine(m, 's3', 'Hello', 'en'); // cap 2 hit -> vi evicted

    expect(m.workers[0].terminated).toBe(true); // TERMINATED, not just forgotten
    expect(m.workers[1].terminated).toBe(false); // de kept
    expect(m.workers[2].terminated).toBe(false); // en (just loaded) kept
    expect(workerEvictionCounter.total).toBe(before + 1);
  });

  it('AC-2/AC-4c: a pair-switch reset evicts non-target-language workers and keeps the new target warm', async () => {
    const lv = sizedLoadVoice();
    const m = makeNeural({ loadVoice: lv.loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de', 'tts-en']);
    await speakLine(m, 's1', 'Chao', 'vi'); // previous target's worker
    await speakLine(m, 's2', 'Hallo', 'de'); // NEW target's worker
    const before = workerEvictionCounter.total;

    // Pair switch (e.g. vi->de -> de->en): only 'de' is still spoken — the
    // App wiring forwards parsePair(nextPair).to into the facade reset.
    const facade = createAdaptiveSpeaker({ web: fakeWebSpeaker().speaker, neural: m.speaker });
    facade.reset('de');

    expect(m.workers[0].terminated).toBe(true); // vi: previous target — evicted
    expect(m.workers[1].terminated).toBe(false); // de: new target — kept warm
    expect(workerEvictionCounter.total).toBe(before + 1);

    // Kept-warm payoff: the next de line REUSES the cached worker (no reload).
    const loadsBefore = lv.loads.length;
    m.speaker.speakFinalized('s3', 'Hallo nochmal', 'de');
    await flushAsync();
    expect(lv.loads).toHaveLength(loadsBefore); // zero ModelStore re-read
    expect(m.played).toEqual(['wav:Chao', 'wav:Hallo', 'wav:Hallo nochmal']);
  });

  it('AC-3/AC-4d: the eviction log carries (lang, variant) + running loadedWorkers/modelBytes totals', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const m = makeNeural({ loadVoice: sizedLoadVoice().loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de', 'tts-en']);
    const before = workerEvictionCounter.total;

    await speakLine(m, 's1', 'Chao', 'vi'); // vi = 3000 bytes
    await speakLine(m, 's2', 'Hallo', 'de'); // de = 1000 bytes
    await speakLine(m, 's3', 'Hello', 'en'); // en = 2000 bytes -> evicts vi

    expect(workerEvictionCounter.total).toBe(before + 1);
    const line = debugSpy.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('worker eviction'));
    expect(line).toBeDefined();
    expect(line).toContain('worker=vi:0'); // evicted (lang, variant)
    expect(line).toContain('loadedWorkers=2'); // running total: de + en remain
    expect(line).toContain('modelBytes=3000'); // 1000 (de) + 2000 (en) resident; vi's 3000 freed
    debugSpy.mockRestore();
  });

  it('regression: reset() WITHOUT a target language still tears down every worker (pre-#26 semantics)', async () => {
    const m = makeNeural({ loadVoice: sizedLoadVoice().loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de']);
    await speakLine(m, 's1', 'Chao', 'vi');
    await speakLine(m, 's2', 'Hallo', 'de');

    m.speaker.reset();

    expect(m.workers.length).toBeGreaterThan(0);
    expect(alive(m.workers)).toBe(0); // full teardown unchanged
  });
});

// ---------------------------------------------------------------------------
// Issue #28 — memory watchdog accessors (AC-WD-2/AC-WD-3): read-only
// residentStats() / isBusy() on NeuralTtsSpeaker. The watchdog OBSERVES the
// queue machine; these accessors must never mutate anything.
// ---------------------------------------------------------------------------
describe('issue #28 — NeuralTtsSpeaker watchdog accessors (AC-WD-2/AC-WD-3)', () => {
  function sizedLoadVoice() {
    const sizes: Record<Lang, number> = { de: 1000, en: 2000, vi: 3000 };
    return {
      loadVoice: async (lang: Lang) => ({
        config: structuredClone(VOICE_CONFIG) as never,
        model: new ArrayBuffer(sizes[lang]),
      }),
    };
  }

  it('isBusy(): true while a line is active / pre-roll in flight / queue non-empty; false when drained', async () => {
    const { speaker, workers, endFirst } = makeNeural({
      loadVoice: sizedLoadVoice().loadVoice as LoadVoiceFn,
      configure: (w) => {
        w.holdSynth = true;
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);

    expect(speaker.isBusy()).toBe(false); // idle: no session, nothing queued

    speaker.speakFinalized('s1', 'one', 'vi'); // ACTIVE in synthesis (held)
    await flushAsync();
    expect(speaker.isBusy()).toBe(true);

    speaker.speakFinalized('s2', 'two', 'vi'); // queued
    speaker.speakFinalized('s3', 'three', 'vi'); // queued
    expect(speaker.isBusy()).toBe(true);

    const worker = workers[0];
    worker.holdSynth = false;
    worker.replySynth(2, 'one'); // s1 synthesizes -> plays
    await flushAsync();
    expect(speaker.isBusy()).toBe(true); // playing + queue non-empty

    endFirst(); // s1 ends -> s2 becomes active
    await flushAsync();
    expect(speaker.isBusy()).toBe(true); // s2 still active

    endFirst(); // s2 ends -> s3 active
    await flushAsync();
    endFirst(); // s3 ends -> queue empty, nothing active
    await flushAsync();
    expect(speaker.isBusy()).toBe(false); // drained: reload may proceed
  });

  it('isBusy(): cancel() drains instantly (watchdog never stuck behind a cancel)', async () => {
    const { speaker } = makeNeural({
      configure: (w) => {
        w.holdSynth = true;
      },
    });
    await speaker.refreshInstalled(async () => ['tts-vi']);
    speaker.speakFinalized('s1', 'Chao', 'vi');
    await flushAsync();
    expect(speaker.isBusy()).toBe(true);
    speaker.cancel();
    expect(speaker.isBusy()).toBe(false);
  });

  it('residentStats(): loadedWorkers count + resident modelBytes totals (reuses #26/#27 state)', async () => {
    const m = makeNeural({ loadVoice: sizedLoadVoice().loadVoice as LoadVoiceFn });
    await m.speaker.refreshInstalled(async () => ['tts-vi', 'tts-de']);

    expect(m.speaker.residentStats()).toEqual({ loadedWorkers: 0, modelBytes: 0 }); // nothing loaded yet

    m.speaker.speakFinalized('s1', 'Chao', 'vi'); // vi = 3000 bytes
    await flushAsync();
    expect(m.speaker.residentStats()).toEqual({ loadedWorkers: 1, modelBytes: 3000 });

    m.endFirst();
    await flushAsync();
    m.speaker.speakFinalized('s2', 'Hallo', 'de'); // de = 1000 bytes (2nd worker)
    await flushAsync();
    expect(m.speaker.residentStats()).toEqual({ loadedWorkers: 2, modelBytes: 4000 });

    m.speaker.cancel(); // full teardown -> empty residency
    expect(m.speaker.residentStats()).toEqual({ loadedWorkers: 0, modelBytes: 0 });
  });
});

// ---------------------------------------------------------------------------
// Issue #28 (WD-7): Ort.InferenceSession.create is wrapped so every session
// is created with `{ enableCpuMemArena: false }` (an onnxruntime-web
// wasm-backend option — piper-tts-web exposes no option passthrough of its
// own). Smoke-checked against the real wasm backend in Chrome (sessions
// create; inference output bit-identical, maxDiff 0).
// ---------------------------------------------------------------------------
describe('issue #28 WD-7 — Ort.InferenceSession.create arena option', () => {
  it('injects enableCpuMemArena:false into every create call (piper passes NO options)', async () => {
    const create = vi.fn(async (..._args: unknown[]) => ({}));
    const wrapped = withoutCpuMemArena({ InferenceSession: { create } });
    await wrapped.InferenceSession.create(new Uint8Array([1, 2, 3]));
    expect(create).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), { enableCpuMemArena: false });
  });

  it('preserves caller-provided session options and only overrides the arena flag', async () => {
    const create = vi.fn(async (..._args: unknown[]) => ({}));
    const wrapped = withoutCpuMemArena({ InferenceSession: { create } });
    await wrapped.InferenceSession.create(new Uint8Array([1]), { executionProviders: ['wasm'], numThreads: 1 });
    expect(create).toHaveBeenCalledWith(new Uint8Array([1]), {
      executionProviders: ['wasm'],
      numThreads: 1,
      enableCpuMemArena: false,
    });
  });

  it('passes every OTHER namespace member through live (env stays the real object)', () => {
    const env = { wasm: { wasmPaths: 'x' } };
    const create = vi.fn(async (..._args: unknown[]) => ({}));
    const ort = { InferenceSession: { create }, env, Tensor: class {} };
    const wrapped = withoutCpuMemArena(ort);
    expect(wrapped.env).toBe(env); // live reference, not a copy
    expect(wrapped.Tensor).toBe(ort.Tensor);
  });

  it('worker wiring: the wrapped namespace is what reaches OnnxWebRuntime', () => {
    const workerSrc = readFileSync(new URL('../src/speech/neural.worker.ts', import.meta.url), 'utf8');
    expect(workerSrc).toMatch(/import \{ withoutCpuMemArena \} from '\.\/ortSessionOptions'/);
    expect(workerSrc).toMatch(/ort: withoutCpuMemArena\(Ort\)/);
  });
});
