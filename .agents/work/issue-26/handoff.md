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
