// RealAsrEngine (real TinyASR integration) with the worker/WASM boundary
// mocked: protocol wiring, buffering until ready, event mapping to the
// existing AsrCallbacks, and error paths (AC-5/AC-14/AC-15).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { packFiles } from '../src/models/packArchive';
import { RealAsrEngine, type AsrWorkerLike, type AsrWorkerOutMsg } from '../src/asr/real';
import { mapTinyAsrEvents, wordsToText } from '../src/asr/tinyasr';
import type { Lang } from '../src/shared/types';

class FakeAsrWorker implements AsrWorkerLike {
  sent: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
  terminated = false;
  onmessage: ((ev: MessageEvent<AsrWorkerOutMsg>) => void) | null = null;

  postMessage(msg: unknown, transfer?: Transferable[]): void {
    this.sent.push({ msg, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: AsrWorkerOutMsg): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  get loadMsg(): { wasm: ArrayBuffer; model: ArrayBuffer; vad: ArrayBuffer; lang: string } {
    return this.sent[0].msg as { wasm: ArrayBuffer; model: ArrayBuffer; vad: ArrayBuffer; lang: string };
  }
}

const enc = (s: string) => new TextEncoder().encode(s);

const PACK_BYTES = packFiles([
  { name: 'model.tzf.gz', bytes: enc('fake-tzf-gz') },
  { name: 'vad.onnx.gz', bytes: enc('fake-vad-gz') },
]);

function stubWasmFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([1, 2, 3]).buffer, { status: 200 })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(loadPack: () => Promise<Uint8Array> = async () => PACK_BYTES, lang: Lang = 'de') {
  const worker = new FakeAsrWorker();
  stubWasmFetch();
  const partials: Array<{ id: string; text: string; at: number }> = [];
  // Issue #53: start/end are the word-timestamp bounds AS REPORTED — null when
  // the engine could not derive them (contract widened from number).
  const finals: Array<{ id: string; text: string; start: number | null; end: number | null }> = [];
  const errors: string[] = [];
  const engine = new RealAsrEngine(
    lang,
    {
      onPartial: (id, text, at) => partials.push({ id, text, at }),
      onFinal: (id, text, start, end) => finals.push({ id, text, start, end }),
    },
    {
      createWorker: () => worker,
      wasmUrl: '/wasm/tinyasr.wasm',
      loadPackBytes: loadPack,
      onError: (m) => errors.push(m),
      now: () => 1234,
    },
  );
  return { worker, engine, partials, finals, errors };
}

describe('RealAsrEngine (TinyASR integration, worker mocked)', () => {
  it('loads the pack files + wasm and posts one load message with the right lang', async () => {
    const { worker } = setup();
    await vi.waitFor(() => expect(worker.sent.length).toBe(1));
    const load = worker.loadMsg;
    expect(load.lang).toBe('de');
    expect(load.wasm.byteLength).toBe(3);
    expect(load.model.byteLength).toBe('fake-tzf-gz'.length);
    expect(load.vad.byteLength).toBe('fake-vad-gz'.length);
  });

  it('buffers feeds until ready, then flushes them in order', async () => {
    const { worker, engine } = setup();
    engine.feed(new Float32Array(16), 0);
    engine.feed(new Float32Array(16), 10);
    expect(worker.sent.filter((s) => (s.msg as { type: string }).type === 'audio')).toHaveLength(0);
    await vi.waitFor(() => expect(worker.sent.length).toBe(1));
    worker.emit({ type: 'ready' });
    const audio = worker.sent.filter((s) => (s.msg as { type: string }).type === 'audio');
    expect(audio).toHaveLength(2);
    expect(audio[0].transfer?.length).toBe(1); // pcm buffer transferred
  });

  it('maps partials to onPartial and commits to onFinal, rotating the segment id', () => {
    const { worker, partials, finals } = setup();
    worker.emit({ type: 'ready' });
    worker.emit({ type: 'events', events: [{ type: 'partial', open: [{ text: 'hallo', start: 0.1, end: 0.5 }], tail: [] }] });
    expect(partials).toHaveLength(1);
    expect(partials[0].text).toBe('hallo');
    expect(partials[0].at).toBe(1234);
    const partialId = partials[0].id;

    worker.emit({
      type: 'events',
      events: [
        {
          type: 'commit',
          words: [
            { text: 'hallo', start: 0.1, end: 0.9 },
            { text: 'welt', start: 1.0, end: 1.4 },
          ],
        },
      ],
    });
    expect(finals).toHaveLength(1);
    // Issue #42 (AC-CX-5): finals carry the minimal punctuation/casing pass —
    // 'hallo welt' -> 'Hallo welt.' (first word capitalized, terminal '.').
    expect(finals[0]).toMatchObject({ text: 'Hallo welt.', start: 100, end: 1400 });
    expect(finals[0].id).toBe(partialId); // final replaces the partial caption by id

    worker.emit({ type: 'events', events: [{ type: 'partial', open: [{ text: 'weiter' }] }] });
    expect(partials[1].id).not.toBe(partialId); // fresh segment after a final
  });

  it('surfaces worker errors via onError', () => {
    const { worker, errors } = setup();
    worker.emit({ type: 'error', message: 'model load failed: bad magic' });
    expect(errors).toEqual(['Real ASR error: model load failed: bad magic']);
  });

  it('missing pack -> actionable onError, session keeps working (feeds dropped)', async () => {
    const { worker, engine, errors } = setup(async () => {
      throw new Error('tinyasr-de is not installed');
    });
    engine.feed(new Float32Array(4), 0);
    await vi.waitFor(() => expect(errors.length).toBe(1));
    expect(errors.join(' ')).toMatch(/Real ASR unavailable.*not installed/);
    expect(worker.sent.filter((s) => (s.msg as { type: string }).type === 'load')).toHaveLength(0);
  });

  it('corrupt pack container surfaces an actionable error', async () => {
    const bad = PACK_BYTES.slice();
    bad[0] = 0x00;
    const { errors } = setup(async () => bad);
    await vi.waitFor(() => expect(errors.join(' ')).toMatch(/signature|reinstall/i));
  });

  it('dispose terminates the worker and stops delivering events', () => {
    const { worker, engine, partials } = setup();
    engine.dispose();
    expect(worker.terminated).toBe(true);
    worker.emit({ type: 'events', events: [{ type: 'partial', open: [{ text: 'x' }] }] });
    expect(partials).toHaveLength(0);
  });

  it('reset drops buffered audio and starts a fresh segment', async () => {
    const { worker, engine } = setup();
    engine.feed(new Float32Array(8), 0);
    await engine.reset();
    worker.emit({ type: 'ready' });
    expect(worker.sent.filter((s) => (s.msg as { type: string }).type === 'audio')).toHaveLength(0);
  });

  // Issue #69 Part 2 (AC-RO-4): the rollover flush reuses the EXISTING
  // `finish` worker protocol — the protocol itself is untouched.
  it('flush posts the existing `finish` message and resolves on the worker `final` reply', async () => {
    const { worker, engine, finals } = setup();
    worker.emit({ type: 'ready' });
    const flushed = engine.flush();
    const finishMsgs = worker.sent.filter((s) => (s.msg as { type: string }).type === 'finish');
    expect(finishMsgs).toHaveLength(1);
    let settled = false;
    void flushed.then(() => {
      settled = true;
    });
    worker.emit({ type: 'final', events: [{ type: 'commit', words: [{ text: 'offen' }] }] });
    await flushed;
    expect(settled).toBe(true);
    expect(finals).toHaveLength(1); // the flushed final went through the callbacks
  });

  it('flush resolves immediately when not ready or already disposed (no open segment)', async () => {
    const { worker, engine } = setup();
    await engine.flush(); // never ready: nothing posted, nothing awaited
    expect(worker.sent.filter((s) => (s.msg as { type: string }).type === 'finish')).toHaveLength(0);
    engine.dispose();
    await engine.flush(); // disposed: no-op
    expect(worker.terminated).toBe(true);
  });

  it('concurrent flush callers share ONE `finish` and all resolve on the reply', async () => {
    const { worker, engine } = setup();
    worker.emit({ type: 'ready' });
    const first = engine.flush();
    const second = engine.flush();
    expect(worker.sent.filter((s) => (s.msg as { type: string }).type === 'finish')).toHaveLength(1);
    worker.emit({ type: 'final', events: [] });
    // an empty final emits nothing; the waiters still resolve on the message
    await Promise.all([first, second]);
  });
});

describe('tinyasr mapping helpers', () => {
  it('joins words honoring the join flag', () => {
    expect(
      wordsToText([
        { text: 'hallo', start: 0 },
        { text: ',', join: true },
        { text: 'welt' },
      ]),
    ).toBe('hallo, welt');
  });

  it('ignores eou metadata and empty partials', () => {
    expect(mapTinyAsrEvents([{ type: 'eou', at: 1, p: 0.9 }, { type: 'partial', open: [], tail: [] }])).toEqual({
      partials: [],
      finals: [],
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #75 rework 1 — dispose-path hygiene + persistent-worker mode
//
// Measured device failure: every worker-create/WASM-instantiate/terminate
// cycle leaks until ~14 swaps make every new init hang. The dispose path
// must drop ALL references (worker, callbacks reachability, pending state)
// and — in persistent-worker mode — reuse ONE worker across swaps with an
// in-worker session handoff instead of recreating it.
// ---------------------------------------------------------------------------
import type { RealPendingChunk } from '../src/asr/real';

function setupMode(
  disposeMode: 'terminate' | 'detach',
  worker: FakeAsrWorker,
  inheritedPending: RealPendingChunk[] = [],
) {
  stubWasmFetch();
  const finals: Array<{ id: string; text: string }> = [];
  const partials: string[] = [];
  const engine = new RealAsrEngine(
    'de',
    {
      onPartial: (id, text) => partials.push(`${id}:${text}`),
      onFinal: (id, text) => finals.push({ id, text }),
    },
    {
      createWorker: () => worker,
      wasmUrl: '/wasm/tinyasr.wasm',
      loadPackBytes: async () => PACK_BYTES,
      disposeMode,
      inheritedPending,
      now: () => 1234,
    },
  );
  return { engine, finals, partials };
}

describe('RealAsrEngine dispose hygiene + persistent worker (#75 rework 1)', () => {
  it('terminate mode (default): dispose terminates the worker exactly once, unwires onmessage, clears pending, resolves flush waiters, idempotent', async () => {
    const { engine, worker } = setup(); // default deps = terminate mode
    await vi.waitFor(() => expect(worker.sent.length).toBe(1)); // load posted
    worker.emit({ type: 'ready' });
    const flushPromise = engine.flush(); // bounded rollover wait is in flight
    engine.dispose();
    await expect(flushPromise).resolves.toBeUndefined(); // never wedges the wait
    expect(worker.terminated).toBe(true); // thread + WASM heap reclaimable
    expect(worker.onmessage).toBeNull(); // late worker messages drop
    expect(worker.sent).toHaveLength(3); // load + finish (flush) + finish (dispose) — protocol unchanged
    engine.dispose(); // idempotent — no double terminate
    expect(worker.terminated).toBe(true);
    engine.feed(new Float32Array(4), 0); // disposed engine drops everything
    expect(worker.sent).toHaveLength(3);
  });

  it('create/dispose cycles: each engine owns its worker, terminates exactly once, and retains nothing shared', async () => {
    const workers: FakeAsrWorker[] = [];
    stubWasmFetch();
    for (let i = 0; i < 5; i += 1) {
      const w = new FakeAsrWorker();
      workers.push(w);
      const engine = new RealAsrEngine(
        'de',
        { onPartial: () => undefined, onFinal: () => undefined },
        {
          createWorker: () => w, // fresh worker per cycle (the OLD leak pattern)
          wasmUrl: '/wasm/tinyasr.wasm',
          loadPackBytes: async () => PACK_BYTES,
        },
      );
      engine.feed(new Float32Array(4), i); // buffered until ready
      engine.dispose();
      expect(w.terminated).toBe(true); // no lingering thread
      expect(w.onmessage).toBeNull(); // no lingering callback wiring
      engine.dispose(); // idempotent
      expect(w.terminated).toBe(true);
    }
    expect(workers).toHaveLength(5); // each cycle had its OWN worker (no sharing in terminate mode)
  });

  it('detach mode: dispose NEVER terminates the persistent worker, unwires onmessage, retains pending for handover', async () => {
    const worker = new FakeAsrWorker();
    const { engine } = setupMode('detach', worker);
    await vi.waitFor(() => expect(worker.sent.length).toBe(1)); // load posted
    engine.feed(new Float32Array(4), 7); // buffered (not ready) -> pending
    engine.dispose();
    expect(worker.terminated).toBe(false); // THE FIX: worker + WASM model stay alive
    expect(worker.onmessage).toBeNull(); // late messages drop
    expect(worker.sent).toHaveLength(1); // NO finish post (the handoff owns the session)
    expect(engine.takePendingQueue()).toEqual([{ samples: new Float32Array(4), timestampMs: 7 }]); // handover intact
    expect(engine.takePendingQueue()).toEqual([]); // drained exactly once
  });

  it('detach handoff: first ready resets the inherited session; the reset-final is delivered; second ready completes readiness', async () => {
    const worker = new FakeAsrWorker();
    const inherited: RealPendingChunk[] = [
      { samples: new Float32Array([0.1]), timestampMs: 0 },
      { samples: new Float32Array([0.2]), timestampMs: 127 },
    ];
    const { engine, finals } = setupMode('detach', worker, inherited);
    await vi.waitFor(() => expect(worker.sent.length).toBe(1)); // load (no-op in a loaded worker)
    worker.emit({ type: 'ready' }); // first ready
    expect(worker.sent[1]?.msg).toEqual({ type: 'reset' }); // SESSION HANDOFF posted
    // the handoff reset flushes the previous session's open segment as a
    // final — delivered through THIS engine (the inherited audio is
    // finalized exactly once, through the normal path).
    worker.emit({ type: 'final', events: [{ type: 'commit', words: [{ text: 'übernommen' }] }] });
    expect(finals.map((f) => f.text)).toEqual(['Übernommen.']);
    worker.emit({ type: 'ready' }); // second ready completes the handoff
    // the inherited pending (never delivered to the worker) flushes now
    await vi.waitFor(() => {
      const audio = worker.sent.filter((s) => (s.msg as { type: string }).type === 'audio');
      expect(audio).toHaveLength(2);
    });
    engine.feed(new Float32Array(4), 500); // live audio flows after readiness
    const audio = worker.sent.filter((s) => (s.msg as { type: string }).type === 'audio');
    expect(audio).toHaveLength(3);
  });

  it('takesOverUpstreamAudio is true only in detach mode (pipeline re-feed contract)', async () => {
    const persistent = new FakeAsrWorker();
    const { engine: detached } = setupMode('detach', persistent);
    expect(detached.takesOverUpstreamAudio).toBe(true);
    const owned = new FakeAsrWorker();
    const { engine: terminating } = setupMode('terminate', owned);
    expect(terminating.takesOverUpstreamAudio).toBe(false);
  });
});
