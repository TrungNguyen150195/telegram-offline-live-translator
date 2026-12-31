/**
 * Memory watchdog (issue #28): periodic JS-heap sampling + auto-soft-reload
 * before the renderer OOM-kills the tab.
 *
 * Design (BA spec, all boundaries injectable for headless fake-clock tests):
 *  - Sampler: every ~30 s the heap is read via an injectable getter
 *    (production: `performance.memory.usedJSHeapSize`). Every sample is
 *    debug-logged together with the neural TTS residency stats (#26/#27)
 *    so a post-mortem OOM leaves a console trail.
 *  - Firing: heap >= 512 MiB on 2 CONSECUTIVE samples (sustained breach;
 *    tolerates a transient single-sample spike from a momentary wav
 *    ArrayBuffer), OR a single sample >= 768 MiB (critical, fires
 *    immediately — waiting another 30 s risks dying before the reload).
 *  - Never mid-synthesis: a breach while `isBusy()` defers the reload until
 *    the queue drains (read-only observation, no queue mutation) with a
 *    10 s max grace, then reloads anyway — an interrupted utterance is
 *    acceptable; a dead tab is not.
 *  - Reload flow: sessionStorage marker (`watchdog.reloading`) — best-effort,
 *    storage failures are caught and never abort the flow — then a ~3 s
 *    notice, then `location.reload()`. Boot consumes the marker and shows a
 *    small "Restarted to free memory. Captions start fresh." toast (#32:
 *    the post-reload view starts clean — no restored captions; nothing new
 *    is persisted).
 *  - Reload-loop guard: if the marker was present at boot and the threshold
 *    is breached again within 2 minutes, the watchdog SUPPRESSES auto-reload
 *    for the rest of the session (warning log + persistent banner callback);
 *    the sampler keeps ticking and logging (AC-WD-6).
 *  - Fallback: no `performance.memory` => the sampler is DISABLED with a
 *    single boot-time debug log; watchdog code itself can never crash the
 *    app (all storage access is guarded, AC-WD-5).
 */

/** sessionStorage key of the pre-reload marker. */
export const WATCHDOG_MARKER_KEY = 'watchdog.reloading';

/** Sampler period (BA: ~30 s, no drift requirement). */
export const SAMPLER_INTERVAL_MS = 30_000;
/** Reload threshold: 512 MiB (536,870,912 bytes), sustained on 2 samples. */
export const RELOAD_THRESHOLD_BYTES = 512 * 1024 * 1024;
/** Critical threshold: 768 MiB — a single sample fires immediately. */
export const CRITICAL_THRESHOLD_BYTES = 768 * 1024 * 1024;
/** Consecutive sustained samples needed below the critical threshold. */
export const SUSTAINED_SAMPLES_NEEDED = 2;
/** Notice duration before `location.reload()` (approved UX). */
export const NOTICE_BEFORE_RELOAD_MS = 3_000;
/** Max deferral of the reload while a synthesis/playback is active. */
export const MAX_DRAIN_GRACE_MS = 10_000;
/** Poll interval while waiting for the queue to drain (bounded by the grace). */
export const DRAIN_POLL_MS = 1_000;
/** Reload-loop suppression window after an auto-reload boot (AC-WD-6). */
export const RELOAD_LOOP_WINDOW_MS = 120_000;
/** Auto-dismiss duration of the boot toast (BA: ~5 s). */
export const BOOT_TOAST_MS = 5_000;

/** JSON persisted before the reload (best-effort; diagnostics only). */
export interface WatchdogMarker {
  at: number;
  heap: number;
}

/** Minimal storage surface (real sessionStorage or a fake in tests). */
export type WatchdogStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Read the pre-reload marker. Returns null when absent/unparseable — a
 * corrupted marker must never break boot (it is diagnostics-only data).
 */
export function readReloadMarker(storage: WatchdogStorage | null): WatchdogMarker | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(WATCHDOG_MARKER_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<WatchdogMarker> | null;
    if (typeof parsed !== 'object' || parsed === null) return null;
    return {
      at: typeof parsed.at === 'number' ? parsed.at : 0,
      heap: typeof parsed.heap === 'number' ? parsed.heap : 0,
    };
  } catch {
    return null;
  }
}

/** Remove the marker (best-effort; must not survive a subsequent reload). */
export function clearReloadMarker(storage: WatchdogStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(WATCHDOG_MARKER_KEY);
  } catch {
    /* best-effort (AC-WD-5: never crash from watchdog code) */
  }
}

/**
 * sessionStorage with a use-probe: some privacy modes throw on ACCESS, not
 * on property read — probing with a real call at boot keeps every later
 * watchdog storage use safe. Returns null when unavailable (AC-WD-4/5).
 */
export function safeSessionStorage(): WatchdogStorage | null {
  try {
    const s = globalThis.sessionStorage;
    s.getItem(WATCHDOG_MARKER_KEY); // probe
    return s;
  } catch {
    return null;
  }
}

/**
 * Production heap source: `performance.memory.usedJSHeapSize` when the
 * environment exposes it, `undefined` otherwise (=> sampler disabled,
 * AC-WD-5). Non-number values (defensive) also read as unavailable.
 */
export function productionHeapBytes(): number | undefined {
  const mem = (performance as { memory?: { usedJSHeapSize?: number } }).memory;
  const value = mem?.usedJSHeapSize;
  return typeof value === 'number' ? value : undefined;
}

export interface MemoryWatchdogDeps {
  /**
   * Heap source. `undefined` = performance.memory absent (disables the
   * sampler, AC-WD-5); a number that is not finite/positive is an
   * UNAVAILABLE SAMPLE (skip that tick, AC-WD-1/edge cases).
   */
  heapBytes: () => number | undefined;
  /** Injectable clock (fake in tests; default `Date.now`). */
  now?: () => number;
  /** Injectable scheduler (fake clock in tests; default chained setTimeout). */
  schedule?: (fn: () => void, delayMs: number) => () => void;
  /** Read-only drain state (AC-WD-3: `NeuralTtsSpeaker.isBusy`). */
  isBusy: () => boolean;
  /** Residency stats for the tick log (AC-WD-2: #26/#27 accessors). */
  residentStats: () => { loadedWorkers: number; modelBytes: number };
  /** Storage for the reload marker (null/throwing => marker skipped). */
  storage: WatchdogStorage | null;
  /** True when the boot consumed a `watchdog.reloading` marker (AC-WD-6). */
  bootMarkerSeen: boolean;
  /** Injectable reload (default `location.reload()`); stubbed in tests. */
  reload: () => void;
  /** Fired once when the notice banner must appear (3 s before reload). */
  onNotice: () => void;
  /** Fired once when the reload-loop guard suppresses this session. */
  onSuppressed: () => void;
}

export interface MemoryWatchdog {
  /** Begin sampling (or disable with one debug log — AC-WD-5). */
  start(): void;
  /** One sampling tick (public for fake-clock tests; no timers needed). */
  tick(): void;
  /** Cancel all scheduled work (app teardown / test cleanup). */
  stop(): void;
}

/** Default scheduler: chained setTimeout (no setInterval, 30 s ± drift OK). */
function defaultSchedule(fn: () => void, delayMs: number): () => void {
  const id = setTimeout(fn, delayMs);
  return () => clearTimeout(id);
}

export function createMemoryWatchdog(deps: MemoryWatchdogDeps): MemoryWatchdog {
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? defaultSchedule;
  let stopped = false;
  let disabled = false;
  let suppressed = false;
  let deferring = false;
  let reloading = false;
  let lastHeap = 0;
  let sustainedBreaches = 0;
  const bootAt = now();

  function scheduleNextTick(): void {
    if (stopped || disabled) return;
    schedule(tick, SAMPLER_INTERVAL_MS);
  }

  function tick(): void {
    if (stopped || disabled || reloading) return;
    const heap = deps.heapBytes();
    if (heap === undefined) return; // defensive: disappeared mid-session
    scheduleNextTick();
    if (!Number.isFinite(heap) || heap <= 0) {
      // Unavailable sample (AC-WD-1/edge cases): skip, never reload, never crash.
      console.debug('[watchdog] tick: unavailable sample (0/NaN/negative) — skipping');
      return;
    }
    lastHeap = heap;
    const stats = deps.residentStats();
    console.debug(
      `[watchdog] tick: usedJSHeapSize=${heap} loadedWorkers=${stats.loadedWorkers} modelBytes=${stats.modelBytes}`,
    );
    if (heap >= RELOAD_THRESHOLD_BYTES) sustainedBreaches += 1;
    else sustainedBreaches = 0; // transient spike tolerated (AC-WD-1)
    const breach = sustainedBreaches >= SUSTAINED_SAMPLES_NEEDED || heap >= CRITICAL_THRESHOLD_BYTES;
    if (!breach || deferring || suppressed) return;
    if (deps.bootMarkerSeen && now() - bootAt < RELOAD_LOOP_WINDOW_MS) {
      // AC-WD-6: second breach right after an auto-reload — suppress for the
      // session instead of reload-looping; the sampler keeps ticking/logging.
      suppressed = true;
      console.warn('[watchdog] threshold breached again after auto-reload — suppressing');
      deps.onSuppressed();
      return;
    }
    if (deps.isBusy()) {
      // AC-WD-3: never mid-synthesis — defer, re-check each poll, bounded.
      deferring = true;
      scheduleDrainCheck(now());
      return;
    }
    fire();
  }

  function scheduleDrainCheck(decidedAt: number): void {
    schedule(() => {
      if (stopped || reloading || !deferring) return;
      if (!deps.isBusy() || now() - decidedAt >= MAX_DRAIN_GRACE_MS) {
        fire(); // drained within grace, or grace expired — reload anyway
        return;
      }
      scheduleDrainCheck(decidedAt);
    }, DRAIN_POLL_MS);
  }

  function fire(): void {
    deferring = false;
    reloading = true; // later ticks are no-ops; nothing re-fires
    // AC-WD-4: marker FIRST (best-effort), then notice, then reload. A
    // sessionStorage failure is caught — the reload still happens.
    try {
      deps.storage?.setItem(WATCHDOG_MARKER_KEY, JSON.stringify({ at: now(), heap: lastHeap } satisfies WatchdogMarker));
    } catch {
      /* private mode / storage disabled: flow continues without the marker */
    }
    deps.onNotice();
    schedule(deps.reload, NOTICE_BEFORE_RELOAD_MS);
  }

  return {
    start(): void {
      if (stopped || disabled) return;
      const probe = deps.heapBytes();
      if (probe === undefined) {
        // AC-WD-5: no performance.memory => disabled, one boot-time debug log.
        console.debug('[watchdog] performance.memory unavailable — sampler disabled');
        disabled = true;
        return;
      }
      scheduleNextTick();
    },
    tick,
    stop(): void {
      stopped = true;
    },
  };
}

