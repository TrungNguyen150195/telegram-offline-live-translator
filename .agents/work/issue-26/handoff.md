# GitHub Issue #26 — renderer OOM: peak model memory
- **Type:** Bug
- **Issue:** #26 (https://github.com/<owner>/<repo>/issues/26)
- **Branch:** `fix/issue-26-renderer-memory`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:** the renderer OOMs because the peak
  concurrent neural-TTS model residency is too high (3 loaded high-tier
  packs ~ 363 MB of model bytes, 2-4x WASM arena overhead) and pair-switch
  LRU workers linger. Expected: worst-case concurrent model memory stays
  under the ~1 GB renderer budget and worker evictions leave a console
  trail. NOTE: the original BA AC list was repetitive/garbled; the INTENT
  was distilled into AC-1..AC-4 below.
- **Acceptance Criteria:**
  - [x] AC-1: `MAX_LOADED_WORKERS` reduced 3 -> 2 in `src/speech/neural.ts`;
    worst-case concurrent model memory is 2 high-tier packs (~242 MB model
    bytes) so that with 2-4x arena overhead it stays under the ~1 GB ceiling.
  - [x] AC-2: pair switch evicts workers of languages no longer speakable
    (target-language-only residency): after a pair switch, workers for the
    previous target language are TERMINATED, not left lingering in LRU.
  - [x] AC-3: eviction observability — every worker eviction logs (debug
    level, matching the existing `evictionCounter`/`logEviction` pattern)
    the evicted (lang, variant) AND running totals: `loadedWorkers` and
    estimated resident `modelBytes` — the next OOM leaves a console trail
    (user has Preserve log).
  - [x] AC-4: headless fake tests assert (a) max 2 workers ever alive,
    (b) eviction frees the oldest worker (terminate called), (c) pair-switch
    eviction of non-target-language workers, (d) observability counters
    update.
- **Edge Cases & Non-Regression Scope:** #13/#19 queue semantics, #11
  per-speaker voices, #24 caps — full suite must pass. `reset()` WITHOUT a
  target language keeps the pre-#26 full teardown.
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:** peak concurrent model memory exceeded
  the renderer budget: the worker LRU cache held 3 high-tier packs, and
  pair switches did not keep only the new target's workers. Fix: cap
  3 -> 2 (AC-1); `reset(keepLang?)` forwards the NEW pair target so only
  the new target language's workers stay warm (`evictExceptLang`, AC-2);
  every worker eviction increments the exported `workerEvictionCounter`
  and debug-logs the evicted (lang, variant) + running
  `loadedWorkers`/`modelBytes` totals, estimated from per-worker model
  byte lengths captured before the buffer transfer (AC-3).
  Reproduce-first: with `MAX_LOADED_WORKERS = 3` restored, exactly the
  three new AC-1 tests fail.
- **Files Changed:** `src/speech/neural.ts`, `src/speech/tts.ts`
  (Speaker.reset optional `keepLang`), `src/app/App.tsx` (pair switch
  forwards `parsePair(nextPair).to`), `tests/neural-tts.test.ts` (new
  describe, 5 tests), `tests/tts-queue.test.ts` (#13 LRU test updated
  to the new cap 2).
- **Tests Added & Executed:** 5 new tests in `tests/neural-tts.test.ts`
  (AC-1 peak-alive <= 2; AC-1/AC-4b oldest-worker terminate; AC-2/AC-4c
  pair-switch eviction + kept-warm reuse; AC-3/AC-4d log/counter
  contents; reset-without-target regression). Full suite: 397 passed /
  0 failed; `npm run lint`, `npm run typecheck`, `npm run build` green.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/27 (draft)

## QA Verification
- **Verdict:** PASS (independent verification, loop 1 — AC-1..AC-4 all verified; revert-test performed; residual ceiling risk recorded)
- **AC Verification Notes:**

| AC | Result | Evidence (independently verified in the diff) |
|---|---|---|
| AC-1 Cap 3 → 2 | PASS | `MAX_LOADED_WORKERS = 2` in `src/speech/neural.ts`; the eviction loop (`while (workers.size > MAX_LOADED_WORKERS)`) runs AFTER insertion, TERMINATES (not just forgets) the LRU-oldest worker, and cleans `workerModelBytes`. **Peak-aliveness genuinely asserted:** the new test drives 3 languages through real speak/play cycles and asserts `peak alive === 2` while all 3 workers were built (`workers.length === 3`, loads `['vi','de','en']`). **Revert-test performed by QA:** restoring `= 3` makes exactly 3 of the new tests FAIL (peak-alive, LRU-terminate, counter/log) — the tests pin the cap, they are not vacuous. Source restored; tree clean. |
| AC-2 Pair-switch eviction | PASS | New `evictExceptLang(target)` terminates + removes every cached worker whose key is not `target:` (clears `this.worker` if it was the evicted one); `reset(keepLang?)` = `stopAllInFlight()` (extracted verbatim from the old `cancel()` teardown: epoch bump, queue/queuedIds/preroll/active/sink) + `spoken.clear()` + waiter cleanup (`loadWaiter = null`, `synthWaiters.clear()`) + `evictExceptLang(keepLang)`; `keepLang === undefined` keeps the pre-#26 full `disposeWorker()` teardown (regression test: 0 alive after `reset()`). `App.tsx` `applySwitch` forwards `parsePair(nextPair).to` — the ONLY `Speaker.reset` call site (verified). Kept-warm payoff asserted: after `facade.reset('de')`, the next de line reuses the cached worker with ZERO `loadVoice` calls; all 3 lines played. #11 per-speaker semantics untouched (`voicePlan`/variant arithmetic unchanged; `speaker-voices.test.ts` green). |
| AC-3 Eviction observability | PASS | Exported `workerEvictionCounter` (+1 per worker eviction — LRU overflow AND pair-switch evictions; `disposeWorker`/`cancel` teardown deliberately NOT logged: session teardown ≠ memory-pressure eviction, documented scope note). `logWorkerEviction(key, loadedWorkers, modelBytes)` debug-logs the evicted (lang:variant) + running totals. **Byte accounting captured BEFORE transfer:** `model.byteLength` is read before `worker.postMessage(..., [model])` detaches the buffer (verified in source order; a detached buffer reports 0) — the test asserts `worker=vi:0`, `loadedWorkers=2`, `modelBytes=3000` (= de 1000 + en 2000 resident after vi's 3000 evicted). Plausible accounting ✓. |
| AC-4 Headless tests | PASS | 5 new tests in `tests/neural-tts.test.ts` (peak-alive ≤ 2; oldest-worker terminate + counter; pair-switch eviction + warm reuse; log content; reset-without-target teardown) — all headless fakes, all asserting behavior by EXCEEDING the cap (3 languages vs cap 2). `tests/tts-queue.test.ts` #13 LRU test updated: **only cap-constant consequences** (v2 now also terminated; `workers[3]/[4]` survive) — the asserted SEMANTICS (LRU order, terminate-not-forget, hot-tail survival, FIFO, evicted-id re-dispatch, dedupe) unchanged. |

- **Deviation checks (verified, not assumed):**
  - `cancel()` refactor is behavior-preserving: `cancel()` = `stopAllInFlight()` + `disposeWorker()` — the identical teardown sequence as pre-#26 (verified hunk-by-hunk); #13 AC-10 ("after cancel no stale engine survives") unchanged; cancel/LRU queue tests pass.
  - `reset(keepLang)` clears `loadWaiter`/`synthWaiters` exactly like `disposeWorker` (no leaked waiter promises; late results already invalidated by the epoch bump) — no new hang path.
  - #24 caps (spoken 1000, bookkeeping 500) and #22 speaker pins: untouched by this diff; full suite green.
- **Regression Suite Status:** `npm test` **397/397 passed (38 files)** · `npm run lint` ✓ · `npm run typecheck` ✓ · `npm run build` ✓ (14.7 s).
- **Repo/release state:** PR #27 still **draft** (OPEN, base main) · `origin/main` = `dc9e49b` (PR #23 merged — including the `speakerId` manifest-mirror fix — and PR #25; no #26 commits on main) · `feat/issue-20-voice-lineup-quality` = `7231618`, `feat/issue-22-vi-male-voice` = `8f9b2b7`, `fix/issue-24-renderer-oom` = `463b0b5` — all untouched · `models-v1` release: 0 assets modified (no upload).
- **Residual OOM risk (post-fix, quantified — RECORD as follow-up, not blocking):**
  - Worst-case TTS residency at cap 2: the two high-tier packs (`tts-en` 113,900,182 + `tts-en-2` 120,791,056 = **234.7 MB** raw; `tts-de` + `tts-en-2` identical; the vi pair is only 154.2 MB post-#22) → **~469–939 MB** at 2–4× WASM arena overhead.
  - **The ~1 GB webview ceiling can STILL be exceeded in the most pessimistic accounting:** TTS-only at 4× ≈ 939 MB, and the ASR (~35–39 MB) + MT (~22–37 MB) heaps are concurrently resident in a live session → ~292–311 MB raw total, ~1.17–1.24 GB at 4×. At realistic 2–3× overhead (~0.6–0.93 GB) it fits, tightly. Cap 2 removes the 3-high-tier peak (~363 MB raw → 0.7–1.5 GB) that made the OOM reachable, but it is a mitigation, not a proof of safety.
  - Cheaper mitigations for a follow-up (rough cost order): (1) size-aware eviction — prefer terminating the larger/older worker when both a high-tier and a smaller equivalent exist; (2) rely on the existing variant-offer semantics — users who decline the variant never load the second worker; (3) ONNX Runtime Web session/wasm memory options or 16-bit/quantized pack tiers (halves raw bytes; the real fix, larger effort); (4) idle teardown of the ASR/MT heaps (separate heaps, out of #26 scope).
- **Failure Details (if FAIL):** none.
