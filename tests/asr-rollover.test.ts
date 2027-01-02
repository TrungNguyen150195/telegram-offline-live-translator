/**
 * Issue #69 Part 2 — silent ASR rollover (AC-RO-1..8), headless.
 *
 * Driven through the SAME fake-engine seams as the AC-CX/AC-FRAG suites:
 * ScriptedAsrEngine (+ a controllable flush()), ScriptedMt, vi fake timers.
 * The CI env pins the rollover flag default OFF (vitest.config.ts), so the
 * rollover behavior is exercised explicitly through the pipeline's
 * `rollover` dep and the kill-switch through the flag module directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsrPipeline, ROLLOVER_FLUSH_TIMEOUT_MS, ROLLOVER_INTERVAL_MS } from '../src/asr/pipeline';
import type { PcmChunk } from '../src/audio/capture';
import type { AsrCallbacks, AsrEngine } from '../src/asr/engine';
import type { MtEngine } from '../src/mt/translator';
import type { Caption, Lang, LangPair } from '../src/shared/types';
import { LatencyRecorder } from '../src/shared/latency';
import {
  ASR_ROLLOVER_FLAG_KEY,
  ASR_ROLLOVER_ENABLED_DEFAULT,
  isAsrRolloverEnabled,
  setAsrRolloverEnabled,
  type FlagStorage,
} from '../src/asr/rolloverFlag';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
type FlushBehavior = 'immediate' | 'hang' | 'deliver-final';

class ScriptedAsrEngine implements AsrEngine {
  cb!: AsrCallbacks;
  resetCount = 0;
  disposeCount = 0;
  flushCount = 0;
  flushBehavior: FlushBehavior = 'immediate';
  /**
   * #75 rework 1: persistent-worker takeover flag (mirrors RealAsrEngine) —
   * the pipeline re-feeds only the undelivered tail for takeover engines.
   */
  takesOverUpstreamAudio = false;
  /** When true, reset() hangs until releaseReset() — a mid-transition switch. */
  hangReset = false;
  /** AC-RO-16: timestamps of every feed() — re-feed assertions (zero loss). */
  readonly fedTimestamps: number[] = [];
  /**
   * AC-RO-11b: when set, the engine emits this text as ONE covering FINAL on
   * its first feed — models "the replacement engine finalizes the re-fed
   * window exactly once". `fromEngine` gates which factory index does it.
   */
  finalOnFirstFeed: string | null = null;
  private finalOnFirstFeedUsed = false;
  private resetResolvers: Array<() => void> = [];
  private flushDone: (() => void) | null = null;
  constructor(
    public readonly language: Lang,
    public readonly label: string,
  ) {}
  feed(_samples: Float32Array, timestampMs: number): void {
    this.fedTimestamps.push(timestampMs);
    if (this.finalOnFirstFeed !== null && !this.finalOnFirstFeedUsed) {
      this.finalOnFirstFeedUsed = true;
      this.cb.onFinal(`refed-${this.label}`, this.finalOnFirstFeed, timestampMs, timestampMs + 10);
    }
  }
  async reset(): Promise<void> {
    this.resetCount += 1;
    if (this.hangReset) await new Promise<void>((r) => this.resetResolvers.push(r));
  }
  releaseReset(): void {
    this.resetResolvers.forEach((r) => r());
    this.resetResolvers = [];
  }
  dispose(): void {
    this.disposeCount += 1;
    // RealAsrEngine parity: dispose resolves (never hangs) a pending flush.
    if (this.flushDone) {
      const r = this.flushDone;
      this.flushDone = null;
      r();
    }
  }
  /** AC-RO-4: the flush posts `finish` and resolves after the flushed FINAL. */
  async flush(): Promise<void> {
    this.flushCount += 1;
    if (this.flushBehavior === 'deliver-final') {
      // The flushed FINAL flows through the still-wired callbacks BEFORE the
      // flush resolves (worker 'final' message ordering).
      this.cb.onFinal(`flushed-${this.label}`, 'Der offene Teil wurde hier beendet.', 0, 10);
      return;
    }
    if (this.flushBehavior === 'hang') {
      await new Promise<void>((r) => {
        this.flushDone = r;
      });
    }
  }
  emitPartial(id: string, text: string): void {
    this.cb.onPartial(id, text, 0);
  }
  emitFinal(id: string, text: string, startMs: number | null = 0, endMs: number | null = 10): void {
    this.cb.onFinal(id, text, startMs, endMs);
  }
}

class ScriptedMt implements MtEngine {
  calls: Array<{ text: string; from: Lang; to: Lang }> = [];
  behavior: 'ok' | 'fail' = 'ok';
  /** When set, every translate() waits on it (an in-flight MT pass). */
  gate: Promise<void> | null = null;
  async loadPair(): Promise<void> {}
  async translate(text: string, from: Lang, to: Lang): Promise<string> {
    this.calls.push({ text, from, to }); // the pass IS in flight from here on
    if (this.gate) await this.gate;
    if (this.behavior === 'fail') throw new Error('model exploded');
    return text
      .split('\n')
      .map((line) => `${from}>${to}:${line}`)
      .join('\n');
  }
}

interface Setup {
  pair?: LangPair;
  rollover?: boolean;
  rolloverIntervalMs?: number;
  rolloverFlushTimeoutMs?: number;
  /** AC-RO-12a: health-check window; tests that never want recovery set it huge. */
  rolloverHealthWindowMs?: number;
  /** AC-RO-12b: recovery retries (default 2). */
  rolloverRecoveryRetries?: number;
  /** #75 rework 1: delay between recovery attempts (default 2 000 ms). */
  rolloverRecoveryBackoffMs?: number;
  /** AC-RO-14: watchdog threshold (flag ON only). */
  finalWatchdogSilenceMs?: number;
  /**
   * AC-RO-11b: engines created at factory index >= `fromEngine` emit `text`
   * as ONE covering FINAL on their first feed (models the replacement
   * engine finalizing the re-fed window exactly once).
   */
  finalOnFirstFeed?: { fromEngine: number; text: string };
  /**
   * #75 rework 1: engines report `takesOverUpstreamAudio` (persistent shared
   * worker) — the pipeline re-feeds only the undelivered tail.
   */
  takesOver?: boolean;
  fragmentPolicy?: boolean;
  mt?: ScriptedMt;
  provisionalThrottleMs?: number;
}

function makePipeline(opts: Setup = {}) {
  let hangNextReset = false;
  const mt = opts.mt ?? new ScriptedMt();
  const engines: ScriptedAsrEngine[] = [];
  const latency = new LatencyRecorder(() => 0);
  const spoken: Array<{ id: string; text: string; pair?: LangPair; sourceText?: string }> = [];
  const translationErrors: string[] = [];
  const pipeline = new AsrPipeline({
    getAsrEngine: (pair, _generation, cb) => {
      const engine = new ScriptedAsrEngine(pair.split('->')[0] as Lang, `engine-${engines.length}`);
      engine.cb = cb;
      if (hangNextReset) {
        engine.hangReset = true;
        hangNextReset = false;
      }
      if (opts.finalOnFirstFeed && engines.length >= opts.finalOnFirstFeed.fromEngine) {
        engine.finalOnFirstFeed = opts.finalOnFirstFeed.text;
      }
      if (opts.takesOver) engine.takesOverUpstreamAudio = true;
      engines.push(engine);
      return engine;
    },
    getMtEngine: async () => mt,
    latency,
    onState: () => undefined,
    initialPair: opts.pair ?? 'de->vi',
    rollover: opts.rollover,
    rolloverIntervalMs: opts.rolloverIntervalMs,
    rolloverFlushTimeoutMs: opts.rolloverFlushTimeoutMs,
    rolloverHealthWindowMs: opts.rolloverHealthWindowMs,
    rolloverRecoveryRetries: opts.rolloverRecoveryRetries,
    rolloverRecoveryBackoffMs: opts.rolloverRecoveryBackoffMs,
    finalWatchdogSilenceMs: opts.finalWatchdogSilenceMs,
    fragmentPolicy: opts.fragmentPolicy,
    provisionalThrottleMs: opts.provisionalThrottleMs,
    onTranslated: (id, text, pair, sourceText) => spoken.push({ id, text, pair, sourceText }),
    onTranslationError: (m) => translationErrors.push(m),
  });
  const caption = (id: string): Caption | undefined =>
    pipeline.getState().captions.find((c) => c.id === id);
  return { pipeline, engines, spoken, translationErrors, caption, mt, hangNext: () => (hangNextReset = true) };
}

const flushAsync = () => vi.advanceTimersByTimeAsync(0);
const pivoted = (t: string) => `en>vi:de>en:${t}`;
const SENTENCE = 'Ich habe gestern mit Anna gesprochen.';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Kill-switch flag (house pattern, AC-RO-1)
// ---------------------------------------------------------------------------
describe('rollover kill-switch flag (AC-RO-1)', () => {
  it('CI pins the build default OFF (VITE_ASR_ROLLOVER=off in vitest env)', () => {
    expect(ASR_ROLLOVER_ENABLED_DEFAULT).toBe(false);
    expect(isAsrRolloverEnabled()).toBe(false);
  });

  it('storage override matrix: stored on/off wins; other values fall to the default', () => {
    const store = (v: string | null): FlagStorage => ({ getItem: () => v, setItem: () => undefined });
    expect(isAsrRolloverEnabled(store('on'))).toBe(true);
    expect(isAsrRolloverEnabled(store('off'))).toBe(false);
    expect(isAsrRolloverEnabled(store('garbage'))).toBe(false);
    expect(isAsrRolloverEnabled(store(null))).toBe(false);
    expect(isAsrRolloverEnabled(null)).toBe(false); // no storage (node env)
    expect(ASR_ROLLOVER_FLAG_KEY).toBe('asr-rollover.v1');
  });

  it('setAsrRolloverEnabled round-trips; a throwing storage never breaks the caller', () => {
    const backing = new Map<string, string>();
    const store: FlagStorage = { getItem: (k) => backing.get(k) ?? null, setItem: (k, v) => backing.set(k, v) };
    setAsrRolloverEnabled(true, store);
    expect(isAsrRolloverEnabled(store)).toBe(true);
    setAsrRolloverEnabled(false, store);
    expect(isAsrRolloverEnabled(store)).toBe(false);
    const throwing: FlagStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(() => isAsrRolloverEnabled(throwing)).not.toThrow();
    expect(() => setAsrRolloverEnabled(true, throwing)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AC-RO-1 — flag OFF: no timer, byte-identical behavior
// ---------------------------------------------------------------------------
describe('flag OFF = byte-identical (AC-RO-1)', () => {
  function runScriptedSession(pipeline: AsrPipeline, engines: ScriptedAsrEngine[], mt: ScriptedMt) {
    const snapshots: unknown[] = [];
    const snap = () => snapshots.push(JSON.stringify({ captions: pipeline.getState().captions, gen: pipeline.getState().generation }));
    return pipeline.start().then(async () => {
      snap();
      engines[0].emitPartial('s1', 'hallo');
      await flushAsync();
      snap();
      engines[0].emitFinal('s1', SENTENCE);
      await flushAsync();
      snap();
      await vi.advanceTimersByTimeAsync(ROLLOVER_INTERVAL_MS * 3); // 3 timer periods
      snap();
      engines[0].emitFinal('s2', 'Noch ein Satz.');
      await flushAsync();
      snap();
      return { snapshots, mtCalls: mt.calls, engines: engines.length, spokenLen: 0 };
    });
  }

  it('no dep (ambient flag OFF) and rollover:false behave IDENTICALLY — no engine swap ever', async () => {
    const a = makePipeline({ rollover: false });
    const b = makePipeline(); // no dep: the CI-pinned ambient default (off)
    const [ra, rb] = await Promise.all([
      runScriptedSession(a.pipeline, a.engines, a.mt),
      runScriptedSession(b.pipeline, b.engines, b.mt),
    ]);
    expect(a.engines.length).toBe(1); // NO timer fired a rollover
    expect(b.engines.length).toBe(1);
    expect(ra.snapshots).toEqual(rb.snapshots); // byte-identical event stream
    expect(a.mt.calls).toEqual(b.mt.calls);
  });
});

// ---------------------------------------------------------------------------
// AC-RO-2/3 — the timer + seamless continuation
// ---------------------------------------------------------------------------
describe('timer + seamless continuation (AC-RO-2/3)', () => {
  it('timer fires => the engine is recreated for the SAME pair, generation UNCHANGED', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true, rolloverIntervalMs: 1_000 });
    await pipeline.start();
    expect(engines.length).toBe(1);
    const genBefore = pipeline.getState().generation;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engines.length).toBe(2);
    expect(engines[1].language).toBe(engines[0].language); // SAME pair
    expect(pipeline.getState().pair).toBe('de->vi');
    expect(pipeline.getState().generation).toBe(genBefore); // NO bump (AC-RO-3)
    expect(pipeline.getState().phase).toBe('recording');
  });

  it('rollover does NOT clear captions, context or the fragment buffer (no SWITCH_PAIR semantics)', async () => {
    const { pipeline, engines, caption } = makePipeline({ rollover: true, rolloverIntervalMs: 1_000, fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('s1', SENTENCE);
    await flushAsync();
    engines[0].emitFinal('f1', 'Noch ein paar.'); // buffered fragment
    await flushAsync();
    expect(pipeline.contextSentences()).toEqual([SENTENCE]);
    expect(pipeline.fragmentBufferSize()).toBe(1);
    expect(caption('s1')?.translatedText).toBe(pivoted(SENTENCE));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(engines.length).toBe(2);
    // captions retained, context retained, fragment buffer retained
    expect(caption('s1')?.translatedText).toBe(pivoted(SENTENCE));
    expect(pipeline.getState().captions).toHaveLength(2);
    expect(pipeline.contextSentences()).toEqual([SENTENCE]);
    expect(pipeline.fragmentBufferSize()).toBe(1);
  });

  it('the timer is SINGLE: pause suspends, resume re-arms, stop clears (no fire after)', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true, rolloverIntervalMs: 1_000 });
    await pipeline.start();
    pipeline.pause();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engines.length).toBe(1); // suspended while paused
    pipeline.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engines.length).toBe(2); // re-armed after resume
    await pipeline.stop();
    const after = engines.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engines.length).toBe(after); // no orphan timer after stop (AC-RO-7)
  });

  it('the interval is injectable; the default constant is 600 000 ms', async () => {
    expect(ROLLOVER_INTERVAL_MS).toBe(600_000);
    const { pipeline, engines } = makePipeline({ rollover: true, rolloverIntervalMs: 50 });
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(engines.length).toBe(2);
  });

  it('re-entrancy: a timer refire while a rollover is in flight is suppressed (no stacking)', async () => {
    const { pipeline, engines } = makePipeline({
      rollover: true,
      rolloverIntervalMs: 1_000,
      rolloverFlushTimeoutMs: 60_000, // the HANG holds the rollover, not the bounded wait
    });
    await pipeline.start();
    engines[0].flushBehavior = 'hang'; // the first rollover stalls in the flush wait
    await vi.advanceTimersByTimeAsync(1_000); // fire #1 -> in flight
    expect(pipeline.isRolloverInFlight()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000); // fire #2 (and #3...) while in flight
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engines.length).toBe(1); // nothing stacked
    engines[0].dispose(); // release the flush (dispose-parity: resolves it)
    await flushAsync();
    expect(engines.length).toBe(2); // exactly ONE swap completed
    expect(pipeline.isRolloverInFlight()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AC-RO-4 — flush-then-swap
// ---------------------------------------------------------------------------
describe('flush-then-swap (AC-RO-4)', () => {
  it('flush-before-swap: the flushed FINAL translates/persists/speaks EXACTLY ONCE; swap after', async () => {
    const { pipeline, engines, spoken, caption } = makePipeline({ rollover: true });
    await pipeline.start();
    engines[0].emitPartial('s1', 'Der offene Teil...');
    await flushAsync();
    engines[0].flushBehavior = 'deliver-final';
    const swapped = await pipeline.requestRollover('test');
    expect(swapped).toBe(true);
    expect(engines.length).toBe(2);
    await flushAsync();
    // the flushed final was processed through the OLD engine's callbacks
    expect(caption('flushed-engine-0')?.isPartial).toBe(false);
    expect(spoken).toEqual([
      {
        id: 'flushed-engine-0',
        text: pivoted('Der offene Teil wurde hier beendet.'),
        pair: 'de->vi',
        sourceText: 'Der offene Teil wurde hier beendet.',
      },
    ]);
    expect(engines[0].disposeCount).toBe(1);
    expect(engines[0].flushCount).toBe(1);
  });

  it('flush timeout => the open partial is ABANDONED, the swap still happens', async () => {
    const { pipeline, engines, spoken, caption } = makePipeline({
      rollover: true,
      rolloverFlushTimeoutMs: 500,
    });
    await pipeline.start();
    engines[0].emitPartial('s1', 'nicht beendet');
    await flushAsync();
    engines[0].flushBehavior = 'hang';
    // The bounded wait is a TIMER: advance fake time while the rollover runs.
    const rolling = pipeline.requestRollover('test');
    await vi.advanceTimersByTimeAsync(500); // flush wait elapses -> timeout path
    const swapped = await rolling;
    expect(swapped).toBe(true);
    expect(engines.length).toBe(2);
    // the abandoned partial: a final-less caption, never re-finalized
    expect(caption('s1')?.isPartial).toBe(true);
    expect(spoken).toHaveLength(0);
    // the new engine's stream continues under fresh ids
    engines[1].emitFinal('s2', SENTENCE);
    await flushAsync();
    expect(caption('s2')?.translatedText).toBe(pivoted(SENTENCE));
    expect(spoken).toHaveLength(1);
  });

  it('flush timeout default is the pinned 2 000 ms constant', () => {
    expect(ROLLOVER_FLUSH_TIMEOUT_MS).toBe(2_000);
  });

  it('an engine without flush() degrades to an immediate swap', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true });
    await pipeline.start();
    // strip the optional flush: engines may omit it (interface is optional)
    const legacy = engines[0] as unknown as { flush?: () => Promise<void> };
    legacy.flush = undefined; // shadows the prototype method: oldEngine.flush?.() -> undefined
    const swapped = await pipeline.requestRollover('test');
    expect(swapped).toBe(true);
    expect(engines.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// AC-RO-5 — exactly-once across the boundary
// ---------------------------------------------------------------------------
describe('exactly-once across the boundary (AC-RO-5)', () => {
  it('an MT pass IN FLIGHT during the rollover completes and dispatches (generation unchanged)', async () => {
    const mt = new ScriptedMt();
    let release!: () => void;
    mt.gate = new Promise<void>((r) => {
      release = r;
    });
    const { pipeline, engines, spoken, caption } = makePipeline({ rollover: true, mt });
    await pipeline.start();
    engines[0].emitFinal('s1', SENTENCE);
    await flushAsync();
    expect(mt.calls).toHaveLength(1); // pivot leg 1 started, waiting on the gate
    // rollover happens WHILE the translation is in flight
    const swapped = await pipeline.requestRollover('test');
    expect(swapped).toBe(true);
    expect(engines.length).toBe(2);
    release();
    await flushAsync();
    // the in-flight translation completed exactly once and dispatched
    expect(spoken).toEqual([{ id: 's1', text: pivoted(SENTENCE), pair: 'de->vi', sourceText: SENTENCE }]);
    expect(caption('s1')?.translatedText).toBe(pivoted(SENTENCE));
    expect(spoken).toHaveLength(1);
  });

  it('segment ids stay GLOBALLY unique across the boundary — the new engine never re-emits an old id', async () => {
    // Grounding (BA spec): nextSegmentId() is a module-global counter, so a
    // same-generation engine swap can never collide ids; the id-keyed
    // bookkeeping (finalized set, provisional map) therefore stays coherent
    // across a rollover by construction.
    const { pipeline, engines, spoken } = makePipeline({ rollover: true });
    await pipeline.start();
    engines[0].emitPartial('seg-1', 'hallo'); // old-engine id space
    engines[0].emitFinal('seg-2', SENTENCE);
    await flushAsync();
    await pipeline.requestRollover('test');
    engines[1].emitPartial('seg-3', 'weiter');
    engines[1].emitFinal('seg-4', 'Ein ganz neuer Satz.');
    await flushAsync();
    const ids = spoken.map((s) => s.id);
    expect(ids).toEqual(['seg-2', 'seg-4']); // exactly-once per id, old and new
    expect(new Set(ids).size).toBe(ids.length);
    expect(pipeline.bookkeepingSizes().finalizedSegments).toBeGreaterThanOrEqual(2);
  });

  it('a provisional MT in flight during the rollover completes against the UNCHANGED generation', async () => {
    const mt = new ScriptedMt();
    let release!: () => void;
    mt.gate = new Promise<void>((r) => {
      release = r;
    });
    const { pipeline, engines, caption } = makePipeline({ rollover: true, mt, provisionalThrottleMs: 0 });
    await pipeline.start();
    engines[0].emitPartial('s1', 'hallo welt');
    await flushAsync();
    expect(mt.calls).toHaveLength(1); // provisional pivot leg 1 started, gated
    await pipeline.requestRollover('test');
    expect(engines.length).toBe(2);
    release();
    await flushAsync();
    // the provisional landed against the unchanged generation/pair
    expect(caption('s1')?.provisionalTranslation).toBe(pivoted('hallo welt'));
  });
});

// ---------------------------------------------------------------------------
// AC-RO-3 — fragment chain straddles the rollover
// ---------------------------------------------------------------------------
describe('fragment chain straddling the rollover (AC-RO-3)', () => {
  it('a buffered fragment pre-rollover merges with the NEW engine\'s next final', async () => {
    const { pipeline, engines, spoken, caption } = makePipeline({ rollover: true, fragmentPolicy: true });
    await pipeline.start();
    engines[0].emitFinal('f1', 'Noch ein paar.');
    await flushAsync();
    expect(pipeline.fragmentBufferSize()).toBe(1);
    await pipeline.requestRollover('test');
    expect(engines.length).toBe(2);
    expect(pipeline.fragmentBufferSize()).toBe(1); // NOT discarded (a bump would have)
    engines[1].emitFinal('s2', SENTENCE);
    await flushAsync();
    const merged = `Noch ein paar. ${SENTENCE}`;
    expect(spoken).toEqual([{ id: 's2', text: pivoted(merged), pair: 'de->vi', sourceText: merged }]);
    expect(pipeline.contextSentences()).toEqual([merged]);
    expect(caption('f1')?.translatedText).toBeNull(); // fragment stays source-only (AC-FRAG-8)
  });
});

// ---------------------------------------------------------------------------
// AC-RO-6 — old worker disposed, exactly one engine
// ---------------------------------------------------------------------------
describe('worker disposal (AC-RO-6)', () => {
  it('the OLD engine is disposed exactly once; the NEW engine is never touched', async () => {
    const { pipeline, engines } = makePipeline({
      rollover: true,
      // This suite pins AC-RO-6 disposal semantics only: keep the (new,
      // AC-RO-12) health check from recovering the silent engines mid-assert.
      rolloverHealthWindowMs: 1_000_000_000, // (fake-timer-safe: < 2^31)
    });
    await pipeline.start();
    engines[0].emitFinal('s1', SENTENCE);
    await flushAsync();
    await pipeline.requestRollover('test');
    expect(engines[0].disposeCount).toBe(1);
    expect(engines[1].disposeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(ROLLOVER_INTERVAL_MS * 2); // more rollovers
    await flushAsync();
    expect(engines.length).toBe(4);
    expect(engines.map((e) => e.disposeCount)).toEqual([1, 1, 1, 0]); // each old engine exactly once
  });

  it('dispose() on the pipeline still tears the engine down after a rollover', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true });
    await pipeline.start();
    await pipeline.requestRollover('test');
    pipeline.dispose();
    expect(engines[1].disposeCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// AC-RO-7 — lifecycle interplay matrix
// ---------------------------------------------------------------------------
describe('lifecycle interplay (AC-RO-7)', () => {
  it('requestRollover is a NO-OP when stopped or not recording', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true });
    expect(await pipeline.requestRollover('test')).toBe(false); // idle
    await pipeline.start();
    await pipeline.stop();
    expect(await pipeline.requestRollover('test')).toBe(false); // stopped
    await pipeline.start();
    pipeline.pause();
    expect(await pipeline.requestRollover('test')).toBe(false); // paused
    expect(engines.length).toBe(2); // only start() engines, no rollover engine
  });

  it('a pair switch DURING the rollover flush wait wins; the flushed final drops via stale rules', async () => {
    const { pipeline, engines, spoken, caption } = makePipeline({ rollover: true });
    await pipeline.start();
    engines[0].flushBehavior = 'hang';
    const rollover = pipeline.requestRollover('test'); // in flight (not awaited)
    await flushAsync();
    await pipeline.switchPair('de->en'); // generation bump + new engine
    engines[0].emitFinal('late', SENTENCE); // old engine's late final, post-switch
    engines[0].dispose(); // release the flush wait
    await flushAsync();
    expect(await rollover).toBe(false); // rollover was a NO-OP
    expect(engines.length).toBe(2); // switch engine + rollover created NOTHING
    expect(spoken).toHaveLength(0); // the stale flushed final never landed
    expect(caption('late')).toBeUndefined();
    expect(pipeline.getState().pair).toBe('de->en');
    expect(pipeline.getState().captions).toEqual([]); // switch semantics intact (AC-8)
  });

  it('a rollover firing while a pair switch is MID-TRANSITION is a NO-OP (arm-time stale guard)', async () => {
    const harness = makePipeline({ rollover: true, rolloverIntervalMs: 1_000 });
    const { pipeline, engines } = harness;
    await pipeline.start();
    // Make the SWITCH engine's reset() hang so the switch is genuinely
    // mid-transition (engine already replaced, generation already bumped,
    // the rollover timer already cleared + not yet re-armed).
    harness.hangNext(); // the factory hangs the NEXT engine's reset
    const switching = pipeline.switchPair('de->en');
    await flushAsync();
    expect(engines).toHaveLength(2);
    const count = engines.length;
    await vi.advanceTimersByTimeAsync(1_000); // no timer is live mid-transition
    expect(engines.length).toBe(count); // no rollover engine created
    engines[1].releaseReset();
    await switching;
    expect(engines.length).toBe(count); // still exactly the switch's engine
  });

  it('stop DURING the rollover flush wait: no engine is created for the stopped phase', async () => {
    const { pipeline, engines } = makePipeline({ rollover: true });
    await pipeline.start();
    engines[0].flushBehavior = 'hang';
    const rollover = pipeline.requestRollover('test');
    await flushAsync();
    await pipeline.stop();
    engines[0].dispose(); // release the flush
    expect(await rollover).toBe(false);
    expect(engines.length).toBe(1); // no engine half-swapped
    expect(engines[0].disposeCount).toBe(1); // disposed by stop-parity path... exactly once
  });
});

// ---------------------------------------------------------------------------
// Issue #75 — lossless rollover: health check, recovery, re-feed (AC-RO-11..17)
// ---------------------------------------------------------------------------
const chunk = (timestampMs: number): PcmChunk => ({ samples: new Float32Array(128), timestampMs });

/** Capture the diag console mirror (diagLog mirrors every line to console). */
function captureDiagConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
  });
  return { lines, restore: () => spy.mockRestore() };
}

describe('lossless rollover: re-feed + health check + recovery (AC-RO-11/12, issue #75)', () => {
  it('AC-RO-16c flush timeout: the un-finalized window is re-fed and covered by exactly ONE FINAL (AC-RO-11b)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines, spoken, caption } = makePipeline({
        rollover: true,
        rolloverFlushTimeoutMs: 500,
        rolloverHealthWindowMs: 1_000_000_000, // health not under test here
        finalOnFirstFeed: { fromEngine: 1, text: 'Das offene Fenster ist jetzt final.' },
      });
      await pipeline.start();
      pipeline.handleAudioChunk(chunk(0));
      pipeline.handleAudioChunk(chunk(127));
      engines[0].flushBehavior = 'hang';
      const rolling = pipeline.requestRollover('test');
      await vi.advanceTimersByTimeAsync(500); // flush wait elapses -> timeout
      expect(await rolling).toBe(true);
      expect(engines.length).toBe(2);
      // the replacement received the retained window in order (zero loss)
      expect(engines[1].fedTimestamps).toEqual([0, 127]);
      await flushAsync();
      // exactly ONE FINAL covers the window (finalized/translated exactly once)
      expect(spoken).toHaveLength(1);
      expect(spoken[0].id).toBe('refed-engine-1');
      expect(spoken[0].sourceText).toBe('Das offene Fenster ist jetzt final.');
      expect(caption('refed-engine-1')?.isPartial).toBe(false);
      // old engine disposed exactly once (never re-finalizes the window)
      expect(engines[0].disposeCount).toBe(1);
      // AC-RO-13 diag lines: start + flush timeout + swapped end
      const diag = lines.join('\n');
      expect(diag).toContain('pipeline: rollover start reason=test pair=de->vi');
      expect(diag).toContain('pipeline: rollover flush outcome=timed-out elapsedMs=500');
      expect(diag).toContain('pipeline: rollover end status=swapped');
      expect(diag).toContain('pipeline: rollover first-final latencyMs=');
    } finally {
      restore();
    }
  });

  it('AC-RO-16a hung engine: retries then old-type fallback; every chunk yields exactly one FINAL', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines, spoken } = makePipeline({
        rollover: true,
        // Manual rollovers only: a live timer would re-fire DURING the
        // recovery windows and muddy the recovery-count assertions.
        rolloverIntervalMs: 1_000_000_000,
        rolloverHealthWindowMs: 500,
        rolloverRecoveryRetries: 1,
        // only the fallback-old-type engine (factory index 3) produces output
        finalOnFirstFeed: { fromEngine: 3, text: 'Wiederhergestellt.' },
      });
      await pipeline.start();
      pipeline.handleAudioChunk(chunk(0)); // pre-rollover window
      await pipeline.requestRollover('test'); // -> hung engine1 (attempt 1)
      expect(engines.length).toBe(2);
      pipeline.handleAudioChunk(chunk(1_100)); // arrives while engine1 is hung
      await vi.advanceTimersByTimeAsync(500); // health deadline -> hung disposed, backoff armed
      expect(engines.length).toBe(2); // no immediate re-init (#75 rework 1: backoff)
      await vi.advanceTimersByTimeAsync(2_000); // backoff elapses -> retry (engine2)
      expect(engines.length).toBe(3);
      expect(engines[1].disposeCount).toBe(1); // hung engine disposed exactly once
      pipeline.handleAudioChunk(chunk(1_700));
      await vi.advanceTimersByTimeAsync(2_500); // deadline + backoff -> fallback-old-type (engine3)
      expect(engines.length).toBe(4);
      expect(engines[2].disposeCount).toBe(1);
      expect(engines[3].disposeCount).toBe(0);
      // the fallback received EVERY chunk of the episode, in order (zero loss)
      expect(engines[3].fedTimestamps).toEqual([0, 1_100, 1_700]);
      await flushAsync();
      // exactly ONE FINAL covers the whole window (zero loss, zero duplicates)
      expect(spoken).toHaveLength(1);
      expect(spoken[0].id).toBe('refed-engine-3');
      const diag = lines.join('\n');
      expect(diag).toContain('pipeline: rollover recovery attempt=1/1 outcome=dispose-hung kind=retry');
      expect(diag).toContain('pipeline: rollover recovery attempt=1/1 outcome=created-replacement kind=retry');
      expect(diag).toContain('kind=fallback-old-type');
      expect(diag).toContain('pipeline: rollover first-final latencyMs=');
      expect(diag).not.toContain('status=recovery-exhausted');
    } finally {
      restore();
    }
  });

  it('AC-RO-16b init-OK but never emits: recovery replaces it; a productive replacement stops recovery', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines, spoken } = makePipeline({
        rollover: true,
        rolloverIntervalMs: 1_000_000_000, // manual rollovers only (see 16a)
        rolloverHealthWindowMs: 500,
        rolloverRecoveryRetries: 2,
      });
      await pipeline.start();
      await pipeline.requestRollover('test'); // -> engine1 never emits
      expect(engines.length).toBe(2);
      await vi.advanceTimersByTimeAsync(500); // deadline -> hung disposed, backoff armed
      expect(engines.length).toBe(2); // no immediate re-init (backoff)
      await vi.advanceTimersByTimeAsync(2_000); // backoff elapses -> retry engine2
      expect(engines.length).toBe(3);
      expect(engines[1].disposeCount).toBe(1);
      engines[2].emitPartial('p1', 'jetzt produktiv'); // first output -> healthy
      await vi.advanceTimersByTimeAsync(2_000); // its deadline fires: NO further recovery
      expect(engines.length).toBe(3);
      expect(engines[2].disposeCount).toBe(0);
      engines[2].emitFinal('f1', SENTENCE);
      await flushAsync();
      expect(spoken).toHaveLength(1); // zero FINAL loss through the episode
      expect(lines.join('\n')).not.toContain('status=recovery-exhausted');
    } finally {
      restore();
    }
  });

  it('AC-RO-11c the re-feed window is capped (120 s) with a fail-loud diag line on drop', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines, spoken } = makePipeline({
        rollover: true,
        rolloverFlushTimeoutMs: 500,
        rolloverHealthWindowMs: 1_000_000_000,
        finalOnFirstFeed: { fromEngine: 1, text: 'Rest wiederhergestellt.' },
      });
      await pipeline.start();
      pipeline.handleAudioChunk(chunk(0));
      pipeline.handleAudioChunk(chunk(121_000)); // span > 120 s -> oldest dropped
      engines[0].flushBehavior = 'hang';
      const rolling = pipeline.requestRollover('test');
      await vi.advanceTimersByTimeAsync(500);
      expect(await rolling).toBe(true);
      expect(engines[1].fedTimestamps).toEqual([121_000]); // capped buffer re-fed
      await flushAsync();
      expect(spoken).toHaveLength(1); // the retained remainder is finalized once
      expect(lines.join('\n')).toContain('pipeline: rollover window-cap drop');
    } finally {
      restore();
    }
  });
});

describe('lossless rollover: lifecycle + watchdog + flag OFF (AC-RO-12d/14/15)', () => {
  it('AC-RO-16d stop during the health window aborts recovery cleanly (no engine, no orphan timer)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines } = makePipeline({
        rollover: true,
        rolloverIntervalMs: 1_000,
        rolloverHealthWindowMs: 500,
      });
      await pipeline.start();
      await vi.advanceTimersByTimeAsync(1_000); // swap -> engine1
      await pipeline.stop();
      const before = engines.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(engines.length).toBe(before); // no recovery engine created after stop
      expect(engines[1].disposeCount).toBe(0); // aborted recovery never disposed it
      // no recovery diag line was emitted after the stop
      const afterStop = lines.findIndex((l) => l.includes('rollover end status=swapped'));
      expect(lines.slice(afterStop + 1).join('\n')).not.toContain('rollover recovery');
    } finally {
      restore();
    }
  });

  it('AC-RO-16d pair switch during the health window aborts recovery (stale generation)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines } = makePipeline({
        rollover: true,
        rolloverIntervalMs: 1_000_000_000, // manual rollover; timer must not re-fire
        rolloverHealthWindowMs: 500,
      });
      await pipeline.start();
      await pipeline.requestRollover('test'); // -> engine1
      await pipeline.switchPair('de->en'); // generation bump + own engine
      const before = engines.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(engines.length).toBe(before); // no recovery for the stale generation
      expect(pipeline.getState().pair).toBe('de->en');
      expect(lines.join('\n')).not.toContain('rollover recovery');
    } finally {
      restore();
    }
  });

  it('AC-RO-14 watchdog counts FINAL-less recording seconds and resets on a FINAL (flag ON)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines } = makePipeline({
        rollover: true,
        finalWatchdogSilenceMs: 5_000,
        rolloverHealthWindowMs: 1_000_000_000,
      });
      await pipeline.start();
      await vi.advanceTimersByTimeAsync(6_000); // 6 s without a FINAL
      expect(pipeline.noFinalWatchdogCount()).toBeGreaterThanOrEqual(1);
      expect(lines.join('\n')).toContain('asr: watchdog no-final for');
      const countAfterSilence = pipeline.noFinalWatchdogCount();
      engines[0].emitFinal('s1', SENTENCE); // the FINAL resets the silence clock
      await flushAsync();
      await vi.advanceTimersByTimeAsync(3_000); // < threshold: no further count
      expect(pipeline.noFinalWatchdogCount()).toBe(countAfterSilence);
    } finally {
      restore();
    }
  });

  it('AC-RO-15 flag OFF: no rollover/watchdog timers or diag lines exist while recording', async () => {
    const { lines, restore } = captureDiagConsole();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const { pipeline, engines } = makePipeline({ rollover: false });
      await pipeline.start();
      pipeline.handleAudioChunk(chunk(0));
      pipeline.handleAudioChunk(chunk(127));
      engines[0].emitFinal('s1', SENTENCE);
      await flushAsync();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(engines.length).toBe(1); // byte-identical: no swap, no recovery
      expect(pipeline.noFinalWatchdogCount()).toBe(0);
      expect(setIntervalSpy).not.toHaveBeenCalled(); // NO extra interval (AC-RO-15)
      expect(lines.join('\n')).not.toContain('pipeline: rollover');
    } finally {
      setIntervalSpy.mockRestore();
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #75 REWORK 1 — persistent-worker takeover + recovery backoff
// ---------------------------------------------------------------------------
describe('#75 rework 1 — persistent-worker takeover + recovery backoff', () => {
  it('takeover engines re-feed ONLY the undelivered tail (session-consumed audio is covered by the handoff final)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines, spoken } = makePipeline({
        rollover: true,
        rolloverFlushTimeoutMs: 500,
        rolloverHealthWindowMs: 1_000_000_000, // health not under test here
        takesOver: true, // persistent shared worker
        finalOnFirstFeed: { fromEngine: 1, text: 'Übernommen.' },
      });
      await pipeline.start();
      pipeline.handleAudioChunk(chunk(0));
      pipeline.handleAudioChunk(chunk(127)); // delivered to engine0 -> in the session
      engines[0].flushBehavior = 'hang';
      const rolling = pipeline.requestRollover('test');
      await vi.advanceTimersByTimeAsync(500); // flush timeout
      expect(await rolling).toBe(true);
      expect(engines.length).toBe(2);
      // the session-CONSUMED window is NOT re-fed (would duplicate recognition);
      // the handoff reset-final covers it exactly once through the new engine.
      expect(engines[1].fedTimestamps).toEqual([]);
      pipeline.handleAudioChunk(chunk(300)); // arrives after the swap
      expect(engines[1].fedTimestamps).toEqual([300]); // live chunk, fed directly
      await flushAsync();
      expect(spoken).toHaveLength(1); // exactly ONE covering FINAL
      const diag = lines.join('\n');
      expect(diag).toContain('takeover=true');
      expect(diag).toContain('refeedChunks=0');
    } finally {
      restore();
    }
  });

  it('recovery backoff: the replacement is created only after the delay, not immediately', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines } = makePipeline({
        rollover: true,
        rolloverIntervalMs: 1_000_000_000,
        rolloverHealthWindowMs: 500,
        rolloverRecoveryBackoffMs: 1_000,
      });
      await pipeline.start();
      await pipeline.requestRollover('test'); // engine1 never emits
      await vi.advanceTimersByTimeAsync(500); // health deadline: hung disposed, backoff armed
      expect(engines[1].disposeCount).toBe(1);
      expect(engines.length).toBe(2); // NO immediate re-init
      await vi.advanceTimersByTimeAsync(999);
      expect(engines.length).toBe(2); // still inside the backoff
      await vi.advanceTimersByTimeAsync(1);
      expect(engines.length).toBe(3); // replacement created after the backoff
      expect(engines[2].disposeCount).toBe(0);
      expect(lines.join('\n')).toContain('outcome=dispose-hung kind=retry backoffMs=1000');
    } finally {
      restore();
    }
  });

  it('stop during the recovery backoff aborts cleanly (no replacement, no orphan timer)', async () => {
    const { lines, restore } = captureDiagConsole();
    try {
      const { pipeline, engines } = makePipeline({
        rollover: true,
        rolloverIntervalMs: 1_000_000_000,
        rolloverHealthWindowMs: 500,
        rolloverRecoveryBackoffMs: 1_000,
      });
      await pipeline.start();
      await pipeline.requestRollover('test'); // engine1 never emits
      await vi.advanceTimersByTimeAsync(500); // deadline: hung disposed, backoff armed
      expect(engines[1].disposeCount).toBe(1);
      await pipeline.stop(); // lifecycle lands DURING the backoff
      await vi.advanceTimersByTimeAsync(5_000);
      expect(engines.length).toBe(2); // aborted — no replacement for a stopped session
      expect(lines.join('\n')).not.toContain('outcome=created-replacement');
    } finally {
      restore();
    }
  });
});
