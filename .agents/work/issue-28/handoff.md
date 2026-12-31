# GitHub Issue #28 — Memory watchdog: auto-soft-reload before renderer OOM + periodic memory sampling
- **Type:** Bug
- **Issue:** #28 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/28)
- **Branch:** `fix/issue-28-memory-watchdog`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (user decisions, already approved)
- Crash reproduced on de->vi with ONLY vi packs resident (~154 MB raw) — high-tier residual risk ruled out; actual grower still unidentified.
- User approved AUTO-RELOAD watchdog UX (3s notice, then soft reload; session resumes from storage).
- Scope: watchdog + ~30s memory sampling logs + investigate/apply ONNX session memory options; fallback banner where performance.memory unavailable (Telegram webview).
- Watchdog must not fire mid-synthesis if avoidable; use existing reset/restore paths (#24 boot restore, #27 reset(keepLang)).

## BA Specification
- **Status:** SPECIFIED (grounded in code review of `src/app/App.tsx`, `src/speech/neural.ts`, `src/speech/neural.worker.ts`, `src/session/sessionStore.ts`, `src/session/transcripts.ts`, `src/asr/real.ts`, `src/engines/context.ts`, `node_modules/piper-tts-web@1.1.2`, `node_modules/onnxruntime-web@1.20.1`)
- **Summary / Expected vs. Actual:**
  - **Expected:** The renderer monitors its own JS heap (~30s sampler). When heap grows toward the ~1 GB tab ceiling, the app performs a *soft self-reload* (sessionStorage marker → ~3s notice → `location.reload()`) at a SAFE moment (not mid-synthesis), then on boot shows a small "reloaded to free memory" toast and resumes from persisted state (#24). Every sample is debug-logged so a post-mortem OOM leaves a console trail.
  - **Actual (bug):** No memory observability beyond #26/#27's eviction counters. On de->vi with only vi packs resident (~154 MB raw), the renderer grows unnoticed until V8 OOM-kills the tab — session dies with no notice, no trail, no recovery UX.
  - **Design constraints already approved (do not re-open):** auto-reload UX approved; crash case is de->vi low/mid-tier; ONNX session-option investigation is in scope; reuse #24 boot restore and #27 `reset(keepLang)`/eviction paths.

- **ONNX / arena investigation finding (evidence-backed, no fabricated APIs):**
  - **piper-tts-web@1.1.2 exposes NO session/arena options.** Evidence:
    - `node_modules/piper-tts-web/src/Runtime/Onnx/OnnxWebRuntime.js` — constructor signature is `constructor({ ort = Ort, basePath = '/onnx/', numThreads = navigator.hardwareConcurrency } = {})`; the ONLY knobs are the ORT namespace, wasm base path and thread count. There is no options passthrough of any kind.
    - Same file, `loadSession()`: `await this.#ort.InferenceSession.create(voiceData[1])` — the session is created with **no options argument at all** (no `enableCpuMemArena`, no `freeDimensionOverrides`, no graph-optimization level). Sessions are cached per voice model (`this.#sessions[voiceData[1]]`), one per worker.
    - `src/Engine/PiperWebEngine.js` — `PiperWebEngine` constructor accepts only `{ onnxRuntime, phonemizeRuntime, expressionRuntime, voiceProvider }`; `destroy()` merely clears the session array (does not call `session.release()`), so per-worker teardown relies on `worker.terminate()`.
  - **Consequence for DEV:** there is no supported piper-tts-web API to configure the ORT arena. The only REAL (typed, documented) lever is intercepting on the ORT side: `onnxruntime-common@1.20.1` `InferenceSessionOptions` (see `node_modules/onnxruntime-common/dist/esm/inference-session.d.ts` lines 59–73) supports `freeDimensionOverrides` and `enableCpuMemArena`. Because our worker already passes `ort: Ort` into `OnnxWebRuntime` (`neural.worker.ts` `buildEngine`), DEV MAY wrap `Ort.InferenceSession.create` before constructing the engine and inject `{ enableCpuMemArena: false }` (optionally plus `freeDimensionOverrides` pinned from the voice config, e.g. `{ input: [1] }`-style fixed dims IF the model's input dims are static — verify per model, do not guess). This is an ORT API, not a piper API; if the wasm backend measurably ignores the option in a quick heap check, drop it. **Record the outcome (applied or dropped, with numbers) in the Dev Implementation section — do NOT present it as a piper-tts-web feature.**
  - **Watchdog ACs below are independent of this finding:** the arena option is a mitigation for growth RATE, the watchdog is the safety net either way.

- **Watchdog design (threshold proposal — concrete numbers):**
  - **Sampler period:** 30 s (fake-clock injectable; no `setInterval` in tests).
  - **Reload threshold:** `usedJSHeapSize >= 512 MiB` (536,870,912 bytes) sustained on **2 consecutive samples** (≈60 s sustained breach), OR a single-sample **critical threshold of 768 MiB** (805,306,368 bytes) that fires immediately.
  - **Justification vs. the ~1 GB ceiling and the de->vi resident set:**
    - The ~1 GB renderer budget is the TAB's total footprint. `performance.memory.usedJSHeapSize` reports only the V8-managed JS heap; the dominant grower in this app is on the wasm side — Piper/ORT linear memory + typed-array external memory (wav buffers, transferred model bytes) — which `usedJSHeapSize` does NOT fully report. #26 caps residency at `MAX_LOADED_WORKERS = 2`; high-tier packs are ~121 MB of model bytes each (≈242 MB raw, and the crashing vi set was ~154 MB raw), with a documented 2–4× ORT arena overhead → roughly 0.3–0.6 GB of wasm-side footprint that is invisible to the sampler.
    - Therefore the JS-heap threshold must be set so that `JS heap + (invisible wasm footprint)` ≈ ceiling while there is still room to act: at a 512 MiB visible heap on this app, total footprint is plausibly already ≥ 1 GB. 512 MiB = 50% of the ceiling gives a reload window in which the tab can still execute `postMessage`/timers/`sessionStorage`/`reload()` — past ~75–80% a V8 allocation failure kills the tab mid-notice.
    - The 768 MiB single-sample critical path (= 75% of ceiling) exists because waiting a further 30 s for a second confirming sample at that level risks dying before the reload runs.
    - The 2-consecutive-sample sustain (vs. single-sample 512 MiB) avoids reloading on a transient spike (e.g., one large wav ArrayBuffer momentarily alive during decode, which legitimately inflates a single sample and is freed right after).
  - **Auto-reload flow (approved UX):** on firing → (1) write `sessionStorage['watchdog.reloading']` (JSON: `{ at: <epochMs>, heap: <bytes> }`, best-effort try/catch); (2) render the brief notice UI ("Restarting to free memory…", non-dismissable, `role="status"`); (3) `location.reload()` after the 3s notice. Before the notice starts, if synthesis/playback is ACTIVE, defer up to the 10 s max grace (see AC-WD-4).
  - **Boot toast:** marker present at boot → show a small auto-dismissing (~5 s) info toast "Reloaded to free memory" → immediately remove the marker. Restore path is the existing #24 boot restore (`restoreCaptions` + pipeline `initialCaptions`) — nothing new to persist.

- **Acceptance Criteria:**
  - **AC-WD-1 (Sampler + threshold, fake-clock testable):**
    - Given the app is on the `ready` screen, When the watchdog runs with an injectable clock, Then it samples heap every 30 s (± no drift requirement), where the heap source is injectable (`() => performance.memory.usedJSHeapSize` in production, a fake in tests).
    - Given `usedJSHeapSize` is ≥ 512 MiB on two consecutive samples, When the second sample lands, Then the auto-reload flow starts (marker → notice → reload).
    - Given a single sample ≥ 512 MiB but the next sample < 512 MiB, Then no reload fires (transient spike tolerated).
    - Given a single sample ≥ 768 MiB, Then the reload flow starts immediately (no sustain wait).
  - **AC-WD-2 (Sampling observability, preserve-log trail):** Given the watchdog is sampling, When each ~30 s tick completes, Then a `console.debug` line is emitted in the established `#26`-style format carrying ALL of: `usedJSHeapSize`, `loadedWorkers` (count of cached workers), and `modelBytes` (resident model bytes total) — e.g. `[watchdog] tick: usedJSHeapSize=... loadedWorkers=... modelBytes=...`. The app's existing instrumentation requires NO new counters beyond a small additive public accessor on `NeuralTtsSpeaker` (e.g. `residentStats(): { loadedWorkers: number; modelBytes: number }`) reusing the existing `workers` map and `residentModelBytes()`; no behavior change.
  - **AC-WD-3 (Never fire mid-synthesis; bounded grace):**
    - Given a threshold breach, When a synthesis or playback is ACTIVE (any of: active line in `synth`/`play` stage, pre-roll in flight, queue non-empty), Then the watchdog waits for the queue to drain (queue empty AND no active line AND no pre-roll) before starting the notice/reload.
    - Given the drain does not happen within **10 s** of the breach decision, When the grace expires, Then the reload proceeds anyway (marker → notice → reload), interrupting the active speak — an interrupted utterance is acceptable; a dead tab is not.
    - Given the drain completes within the grace, When the queue drains, Then the reload starts immediately (no need to wait out the full 10 s).
    - Given the watchdog must observe drain state, Then the needed state is exposed additively (e.g. `isBusy(): boolean` on `NeuralTtsSpeaker` — true iff `active !== null || preroll !== null || queue.length > 0`); no mutation of the queue machine.
  - **AC-WD-4 (Reload flow + boot toast):**
    - Given the watchdog fires, When the flow runs, Then it first sets `sessionStorage['watchdog.reloading']` (best-effort; a `sessionStorage` failure — private mode, disabled — is caught and the flow continues without the marker, never throws), then shows the non-dismissable notice banner (existing `banner` pattern, `role="status"`/`aria-live="polite"`), then calls `location.reload()` after 3 s.
    - Given the app boots with the marker present, When boot reaches the `ready` screen, Then a small auto-dismissing (~5 s) info toast "Reloaded to free memory" is shown (existing banner/toast pattern) and the marker is removed from `sessionStorage` (before or at toast time; it must not survive a subsequent manual reload).
    - Given the marker is absent, When boot runs, Then no toast is shown (byte-identical boot UX to pre-#28).
  - **AC-WD-5 (Fallback: no `performance.memory`):**
    - Given the environment exposes no `performance.memory` (Firefox, Telegram iOS webview), When the watchdog initializes, Then the sampler is DISABLED: no ticks, no reloads, no notice — behavior is byte-identical to pre-#28 except a single boot-time `console.debug('[watchdog] performance.memory unavailable — sampler disabled')`.
    - Given the same environment, Then the app NEVER crashes from watchdog code itself (all `performance.memory` access is guarded; a `sessionStorage` failure is caught per AC-WD-4).
    - Rationale for "disabled" over a modelBytes heuristic: #26 already caps resident workers at 2 (≈242 MB high-tier raw), so any modelBytes-only threshold that could ever fire (≥ 300 MB) is unreachable under the existing invariant — a heuristic would be dead code. The `modelBytes` figure remains visible via the AC-WD-2 log whenever heap sampling is possible.
  - **AC-WD-6 (Reload-loop guard):** Given an auto-reload just happened (marker was present at boot), When the threshold is breached again within 2 minutes of boot, Then the watchdog logs a warning (`[watchdog] threshold breached again after auto-reload — suppressing`) and does NOT auto-reload again this session (sampler keeps ticking and logging). This prevents a pathological reload loop if some non-TTS allocation keeps the heap pinned.
  - **AC-WD-7 (ONNX/arena option — conditional):** IF DEV applies the `Ort.InferenceSession.create` wrap (`enableCpuMemArena: false`, see investigation finding), Given a neural voice is loaded, When syntheses run, Then sessions are created with that option and existing synthesis output is unchanged (same audio for the same inputs on a smoke check); IF the wrap is dropped, Then this AC is N/A and the finding note in Dev Implementation records why. Either way, NO piper-tts-web API that does not exist may be called.

- **Edge Cases & Error States:**
  - `sessionStorage` unavailable/throws → reload still happens, marker step skipped, boot toast simply never shows (AC-WD-4).
  - Threshold breach while a model DOWNLOAD is in progress (banner visible) → deferred exactly like mid-synthesis (within the 10 s grace) — a reload must not abort a consented download mid-flight; if the grace expires, reload anyway.
  - Threshold breach while idle (no session, TTS off) → reload immediately (no drain wait needed; drain condition already true).
  - `performance.memory` exists but reports `0`/`NaN`/negative → treat as "unavailable sample": skip that tick (do not reload, do not crash).
  - Watchdog interacts with backgrounding (#16/AC-16): a reload while the tab is hidden is allowed (safer than accumulating); the notice simply may not be seen — the boot toast covers the UX on return.
  - Pair-switch (#26 `reset(keepLang)`) while the watchdog is in its drain wait → drain condition re-evaluated each tick; if the reset emptied the queue/workers, reload proceeds on the next tick; the new pair state is fully reconstructible from storage (#24) so nothing is lost.
  - Reload during demo mode (no initData) → boot path unchanged; toast + restore work the same (restore reads `localStorage` transcripts, not Telegram state).
  - Worker eviction log interleaving: watchdog ticks use the same `console.debug` channel as #26/#27 logs; no dedup/guard required (both are append-only trails).

- **Non-Regression Scope (must stay green):**
  - **#24:** `CAPTION_WINDOW_CAP = 200` render window, `SPOKEN_DEDUPE_CAP = 1000`, chunked transcript persistence + `listRecent` restore, quota-safe errors → boot restore after auto-reload must surface the most recent 200 captions for the active pair; transcripts store is never cleared by the watchdog.
  - **#27/#26:** `MAX_LOADED_WORKERS = 2` cap, LRU eviction + `workerEvictionCounter` + per-eviction debug log with `modelBytes` totals, `evictExceptLang` pair-switch residency — the watchdog only OBSERVES these; it must not terminate workers itself (the reload does the freeing).
  - **#13/#19:** queue cap 5, eviction logging, pre-roll depth 1, epoch-based cancellation — reload deferral must use read-only state (AC-WD-3's `isBusy()`), never mutate queue state.
  - **#11/#18/#22:** diarization toggle, per-speaker variants/length scales, speaker pin resolution, live rate getter — untouched.
  - **#10/#14/#15/#17:** consent flow, variant offers — untouched; watchdog reload during a pending-consent banner just loses the unconfirmed prompt (acceptable; user taps Start again).
  - **#7/#9/#16:** Web Speech fallback, adaptive routing, phoneme guard / error taxonomy — untouched.
  - **Testing:** headless vitest with FAKE memory sources (injectable heap getter + fake clock + fake `sessionStorage` + stubbed `location.reload`) for ACs WD-1..WD-6, including: threshold crossing, sustain/critical paths, drain deferral, 10 s grace expiry, boot toast + marker clear, no-`performance.memory` disable, sessionStorage-throw resilience, reload-loop suppression. Full existing suite green.
- **Open Questions:** None (design decisions pre-approved by user; threshold numbers proposed above are DEV-tunable constants but must keep the documented justification if changed).

## Dev Implementation
- **Root Cause / Design Approach:**
  - New module `src/app/memoryWatchdog.ts` — fully injectable (heap getter, `now()`, `schedule()`, `isBusy()`, `residentStats()`, storage, reload, notice/suppressed callbacks; fake-clock testable, zero `setInterval`). Sampler ticks every 30 s (chained setTimeout); breach = `>= 512 MiB` on 2 consecutive samples OR a single `>= 768 MiB` critical sample; transient spikes reset the sustain counter; `0/NaN/negative` samples are skipped as "unavailable" (never reload, never crash).
  - Firing flow (AC-WD-4): best-effort `sessionStorage['watchdog.reloading']` marker (JSON `{at, heap}`; setItem throws are caught and the flow continues, also with `null` storage) -> non-dismissable notice banner (`role="status"`/`aria-live="polite"`) -> `location.reload()` after 3 s. Busy breaches (AC-WD-3) defer via read-only `NeuralTtsSpeaker.isBusy()` with 1 s drain polls, 10 s max grace, then reload anyway; the App additionally defers while a consented download banner is in flight (BA edge case).
  - Boot (AC-WD-4): ready-screen effect consumes the marker -> small auto-dismissing (5 s) "Reloaded to free memory" info toast; marker removed before/immediately at toast time (does not survive a manual reload); absent marker = byte-identical boot UX.
  - Reload-loop guard (AC-WD-6): marker present at boot + breach within 2 min of boot -> `console.warn('[watchdog] threshold breached again after auto-reload — suppressing')` + persistent banner callback, no auto-reload for the rest of the session; the sampler keeps ticking and logging (per BA; the coordinator note's "disable watchdog" is interpreted as suppressing auto-reload, keeping observability).
  - Fallback (AC-WD-5): `performance.memory` absent -> sampler disabled with exactly one boot-time `console.debug('[watchdog] performance.memory unavailable — sampler disabled')`; all `performance.memory`/storage access guarded.
- **WD-7 outcome — APPLIED (ORT-side wrap, not a piper-tts-web feature):** piper-tts-web@1.1.2 exposes no session options, so `neural.worker.ts` now passes `withoutCpuMemArena(Ort)` (new `src/speech/ortSessionOptions.ts`, live Proxy) into `OnnxWebRuntime`, wrapping `Ort.InferenceSession.create` to merge `{ enableCpuMemArena: false }` into every create call (typed onnxruntime-common@1.20.1 `InferenceSessionOptions` member). Smoke check (headless Chrome + onnxruntime-web 1.20.1 **wasm** backend, real `vi_VN-25hours_single-low.onnx`, 63,104,526 bytes): sessions create fine with the option and inference output is **bit-identical** vs arena ON (`maxDiff: 0`, output dims `1,1,1,2816`). Kept.
- **Files Changed:**
  - `src/app/memoryWatchdog.ts` (new): sampler + thresholds + busy-deferral + reload flow + boot marker helpers + loop-suppression guard.
  - `src/app/App.tsx`: ready-screen watchdog wiring (marker consumption + toast, `isBusy` incl. download-in-flight, notice/toast/suppressed banners).
  - `src/speech/neural.ts`: additive read-only `NeuralTtsSpeaker.residentStats()` (AC-WD-2) and `isBusy()` (AC-WD-3); no behavior change.
  - `src/speech/ortSessionOptions.ts` (new) + `src/speech/neural.worker.ts`: WD-7 `enableCpuMemArena: false` session-option wrap (piper-tts-web untouched).
  - `tests/watchdog.test.ts` (new), `tests/neural-tts.test.ts`, `tests/app.boot.test.tsx` (extended).
- **Tests Added & Executed:**
  - `tests/watchdog.test.ts` — 22 headless tests (fake clock + fake heap + fake storage + stubbed reload): tick log fields + 30 s period, disable-on-absent-memory (1 log), 0/NaN/negative skip, sustained vs critical vs transient thresholds (exact boundaries), marker-before-notice + 3 s reload timing, sessionStorage-throw and null-storage resilience, fire-once, busy deferral (drain poll, 10 s grace expiry, mid-grace drain, no double-fire), loop suppression (warn + persistent suppression + sampler keeps ticking + no reload without boot marker + window expiry), boot marker read/clear/malformed.
  - `tests/neural-tts.test.ts` — 5 new: `isBusy()` lifecycle (synth/play/queue/pre-roll/cancel), `residentStats()` totals, WD-7 wrap (option injection, caller-options preserved, live env passthrough, worker wiring).
  - `tests/app.boot.test.tsx` — 2 new: boot toast + marker cleared; no-marker boot shows no toast.
  - Full suite: **428 tests / 39 files passed**; `npm run lint` green; `npm run typecheck` (tsc --noEmit) green; `npm run build` green (built worker chunk contains the arena option). No regressions to #24/#27/#26/#13/#19/#11/#10 suites.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/29 (DRAFT)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
