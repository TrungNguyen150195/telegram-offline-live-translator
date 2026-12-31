/**
 * Issue #28 — memory watchdog (sampler + auto-soft-reload): headless tests
 * with a FAKE heap source + FAKE clock + FAKE storage + stubbed reload
 * (no real timers, no setInterval, per the BA testing requirements).
 *
 * Covers AC-WD-1 (thresholds: sustained 2-sample 512 MiB / single-sample
 * 768 MiB critical / transient spike tolerated / unavailable samples),
 * AC-WD-2 (tick log fields), AC-WD-3 (busy deferral + 10 s grace expiry +
 * immediate drain), AC-WD-4 (marker/notice/reload flow + boot marker
 * consumption + sessionStorage-throw resilience), AC-WD-5 (no
 * performance.memory disable), AC-WD-6 (reload-loop suppression).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearReloadMarker,
  createMemoryWatchdog,
  CRITICAL_THRESHOLD_BYTES,
  DRAIN_POLL_MS,
  MAX_DRAIN_GRACE_MS,
  NOTICE_BEFORE_RELOAD_MS,
  RELOAD_LOOP_WINDOW_MS,
  RELOAD_THRESHOLD_BYTES,
  readReloadMarker,
  SAMPLER_INTERVAL_MS,
  WATCHDOG_MARKER_KEY,
  type MemoryWatchdog,
  type WatchdogStorage,
} from '../src/app/memoryWatchdog';

const MiB = 1024 * 1024;

/** Fake clock + scheduler: deterministic, no real timers anywhere. */
class FakeClock {
  time = 0;
  private tasks: Array<{ at: number; fn: () => void; canceled: boolean }> = [];
  readonly now = () => this.time;
  readonly schedule = (fn: () => void, delayMs: number): (() => void) => {
    const task = { at: this.time + delayMs, fn, canceled: false };
    this.tasks.push(task);
    return () => {
      task.canceled = true;
    };
  };
  /** Advance virtual time, running every due task (including re-scheduled). */
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.tasks.filter((t) => !t.canceled && t.at <= target);
      if (due.length === 0) break;
      const next = due[0];
      this.time = Math.max(this.time, next.at);
      next.canceled = true;
      next.fn();
    }
    this.time = target;
  }
}

/** In-memory sessionStorage fake with optional throwing modes (AC-WD-4/5). */
function fakeStorage(
  initial: Record<string, string> = {},
  opts: { throwOnSet?: boolean } = {},
): WatchdogStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(k) {
      return data.has(k) ? (data.get(k) as string) : null;
    },
    setItem(k, v) {
      if (opts.throwOnSet) throw new Error('storage disabled');
      data.set(k, v);
    },
    removeItem(k) {
      data.delete(k);
    },
  };
}

interface Harness {
  clock: FakeClock;
  heap: { value: number | undefined };
  busy: { value: boolean };
  stats: { loadedWorkers: number; modelBytes: number };
  reload: ReturnType<typeof vi.fn>;
  onNotice: ReturnType<typeof vi.fn>;
  onSuppressed: ReturnType<typeof vi.fn>;
  storage: WatchdogStorage & { data: Map<string, string> };
  watchdog: MemoryWatchdog;
}

function harness(opts: { bootMarkerSeen?: boolean; busy?: boolean; storage?: WatchdogStorage | null } = {}): Harness {
  const clock = new FakeClock();
  const heap = { value: 100 * MiB };
  const busy = { value: opts.busy ?? false };
  const stats = { loadedWorkers: 1, modelBytes: 154 * MiB };
  const reload = vi.fn();
  const onNotice = vi.fn();
  const onSuppressed = vi.fn();
  const storage = (opts.storage ?? fakeStorage()) as WatchdogStorage & { data: Map<string, string> };
  const watchdog = createMemoryWatchdog({
    heapBytes: () => heap.value,
    now: clock.now,
    schedule: clock.schedule,
    isBusy: () => busy.value,
    residentStats: () => stats,
    storage,
    bootMarkerSeen: opts.bootMarkerSeen ?? false,
    reload,
    onNotice,
    onSuppressed,
  });
  return { clock, heap, busy, stats, reload, onNotice, onSuppressed, storage, watchdog };
}

/** Fire a sustained 512 MiB breach via two ticks. */
function breachSustained(h: Harness): void {
  h.heap.value = 600 * MiB;
  h.watchdog.tick();
  h.watchdog.tick();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AC-WD-2: sampler debug log (issue #26-style trail)', () => {
  it('logs usedJSHeapSize + loadedWorkers + modelBytes on every tick', () => {
    const h = harness();
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.watchdog.tick();
    expect(
      debug,
    ).toHaveBeenCalledWith(
      expect.stringContaining(`[watchdog] tick: usedJSHeapSize=${100 * MiB} loadedWorkers=1 modelBytes=${154 * MiB}`),
    );
  });

  it('samples every ~30 s once started (no ticks before the interval)', () => {
    const h = harness();
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.watchdog.start();
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('[watchdog] tick:'));
    h.clock.advance(SAMPLER_INTERVAL_MS - 1);
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('[watchdog] tick:'));
    h.clock.advance(1);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('[watchdog] tick:'));
    h.clock.advance(SAMPLER_INTERVAL_MS);
    expect(debug).toHaveBeenCalledTimes(2); // keeps ticking, no drift requirement
  });
});

describe('AC-WD-5: fallback — no performance.memory', () => {
  it('disables the sampler with exactly one boot-time debug log', () => {
    const h = harness();
    h.heap.value = undefined;
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.watchdog.start();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith('[watchdog] performance.memory unavailable — sampler disabled');
    h.clock.advance(SAMPLER_INTERVAL_MS * 3);
    expect(debug).toHaveBeenCalledTimes(1); // no ticks afterwards
    expect(h.onNotice).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('treats 0 / NaN / negative samples as unavailable — skip, never reload', () => {
    const h = harness();
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    for (const bad of [0, NaN, -5]) {
      h.heap.value = bad;
      h.watchdog.tick();
    }
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('unavailable sample'));
    expect(h.onNotice).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    // Consecutive unavailable samples must NOT accumulate into a breach.
    h.heap.value = 600 * MiB;
    h.watchdog.tick(); // first valid 600 MiB sample: 1 of 2 sustained
    expect(h.onNotice).not.toHaveBeenCalled();
  });
});

describe('AC-WD-1: thresholds (sustained / critical / transient)', () => {
  it('fires after 2 consecutive samples >= 512 MiB', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.heap.value = RELOAD_THRESHOLD_BYTES; // exactly at threshold counts
    h.watchdog.tick();
    expect(h.onNotice).not.toHaveBeenCalled();
    h.watchdog.tick();
    expect(h.onNotice).toHaveBeenCalledTimes(1);
  });

  it('tolerates a transient spike (one >= 512 MiB sample, next below)', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.heap.value = 600 * MiB;
    h.watchdog.tick();
    h.heap.value = 100 * MiB; // spike freed before the next sample
    h.watchdog.tick();
    expect(h.onNotice).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('fires immediately on a single sample >= 768 MiB (critical)', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.heap.value = CRITICAL_THRESHOLD_BYTES; // exactly critical counts
    h.watchdog.tick();
    expect(h.onNotice).toHaveBeenCalledTimes(1);
  });

  it('does not fire for samples between 0 and 512 MiB', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.heap.value = RELOAD_THRESHOLD_BYTES - 1;
    h.watchdog.tick();
    h.watchdog.tick();
    h.watchdog.tick();
    expect(h.onNotice).not.toHaveBeenCalled();
  });
});

describe('AC-WD-4: reload flow (marker -> notice -> reload)', () => {
  it('writes the marker (at, heap) BEFORE the notice, reloads after 3 s', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    expect(h.storage.data.get(WATCHDOG_MARKER_KEY)).toBeDefined();
    const marker = readReloadMarker(h.storage);
    expect(marker).toEqual({ at: h.clock.time, heap: 600 * MiB });
    // Notice already fired (immediately after the marker write).
    expect(h.onNotice).toHaveBeenCalledTimes(1);
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS - 1);
    expect(h.reload).not.toHaveBeenCalled();
    h.clock.advance(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('continues the flow when sessionStorage.setItem throws (never throws)', () => {
    const h = harness({ storage: fakeStorage({}, { throwOnSet: true }) });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    expect(() => breachSustained(h)).not.toThrow();
    expect(h.onNotice).toHaveBeenCalledTimes(1);
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('works with no storage at all (null)', () => {
    const h = harness({ storage: null });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    expect(h.onNotice).toHaveBeenCalledTimes(1);
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('fires only once — later ticks never re-notice/re-reload', () => {
    const h = harness();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    h.clock.advance(SAMPLER_INTERVAL_MS * 5);
    expect(h.onNotice).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });
});

describe('AC-WD-3: never fire mid-synthesis (bounded grace)', () => {
  it('defers while busy, fires on the first drain poll after isBusy() goes false', () => {
    const h = harness({ busy: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    expect(h.onNotice).not.toHaveBeenCalled(); // deferred, not fired
    h.busy.value = false; // queue drains between polls
    h.clock.advance(DRAIN_POLL_MS);
    expect(h.onNotice).toHaveBeenCalledTimes(1); // immediate on drain
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('proceeds anyway when the 10 s grace expires while still busy', () => {
    const h = harness({ busy: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    h.clock.advance(MAX_DRAIN_GRACE_MS);
    expect(h.onNotice).toHaveBeenCalledTimes(1); // interrupted speak accepted
    expect(h.reload).not.toHaveBeenCalled();
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('reload starts within the grace when the drain completes mid-grace', () => {
    const h = harness({ busy: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    breachSustained(h);
    h.clock.advance(4_000); // still busy
    h.busy.value = false;
    h.clock.advance(DRAIN_POLL_MS); // next poll (5 s < 10 s grace)
    h.clock.advance(NOTICE_BEFORE_RELOAD_MS);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('does not double-fire while a deferral is pending', () => {
    const h = harness({ busy: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    h.heap.value = CRITICAL_THRESHOLD_BYTES; // critical while busy
    h.watchdog.tick();
    h.clock.advance(SAMPLER_INTERVAL_MS); // next tick during deferral
    h.clock.advance(MAX_DRAIN_GRACE_MS + NOTICE_BEFORE_RELOAD_MS);
    expect(h.onNotice).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });
});

describe('AC-WD-6: reload-loop suppression', () => {
  it('suppresses (warn + persistent-banner callback) when breached again within 2 min of an auto-reload boot', () => {
    const h = harness({ bootMarkerSeen: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.clock.advance(30_000); // 30 s after boot — inside the 2 min window
    breachSustained(h);
    expect(warn).toHaveBeenCalledWith('[watchdog] threshold breached again after auto-reload — suppressing');
    expect(h.onSuppressed).toHaveBeenCalledTimes(1);
    expect(h.onNotice).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('keeps ticking and logging while suppressed, and never reloads this session', () => {
    const h = harness({ bootMarkerSeen: true });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    breachSustained(h); // suppressed
    h.clock.advance(SAMPLER_INTERVAL_MS * 10); // sampler keeps running
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('[watchdog] tick:'));
    // Even a critical breach afterwards stays suppressed this session.
    h.heap.value = CRITICAL_THRESHOLD_BYTES;
    h.watchdog.tick();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.onNotice).not.toHaveBeenCalled();
  });

  it('does NOT suppress without a boot marker (fresh sessions reload normally)', () => {
    const h = harness({ bootMarkerSeen: false });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    breachSustained(h);
    expect(h.onSuppressed).not.toHaveBeenCalled();
    expect(h.onNotice).toHaveBeenCalledTimes(1);
  });

  it('suppresses only when the re-breach is within 2 minutes of boot', () => {
    const h = harness({ bootMarkerSeen: true });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.clock.advance(RELOAD_LOOP_WINDOW_MS); // re-breach AFTER the window
    breachSustained(h);
    expect(h.onSuppressed).not.toHaveBeenCalled();
    expect(h.onNotice).toHaveBeenCalledTimes(1);
  });
});

describe('boot marker helpers (AC-WD-4)', () => {
  it('reads the marker and clears it (must not survive a manual reload)', () => {
    const storage = fakeStorage({ [WATCHDOG_MARKER_KEY]: JSON.stringify({ at: 42, heap: 512 * MiB }) });
    expect(readReloadMarker(storage)).toEqual({ at: 42, heap: 512 * MiB });
    clearReloadMarker(storage);
    expect(readReloadMarker(storage)).toBeNull();
  });

  it('returns null for absent / malformed / null-storage cases without throwing', () => {
    expect(readReloadMarker(fakeStorage())).toBeNull();
    expect(readReloadMarker(fakeStorage({ [WATCHDOG_MARKER_KEY]: 'not json' }))).toBeNull();
    expect(readReloadMarker(fakeStorage({ [WATCHDOG_MARKER_KEY]: '"just a string"' }))).toBeNull();
    expect(readReloadMarker(null)).toBeNull();
    expect(() => clearReloadMarker(null)).not.toThrow();
  });
});
