# GitHub Issue #24 — Renderer OOM after long sessions (Chrome Aw, Snap! error code 5)
- **Type:** Bug
- **Issue:** #24 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/24)
- **Branch:** `fix/issue-24-renderer-oom`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Triage (static review)
Unbounded: captions state (App.tsx:48/sessionStore, full DOM render, boot restore), TranscriptsStore.save O(n^2) re-serialize + quota risk, neural.ts spoken/queuedIds Sets never pruned. Aggravator: 3 WASM heaps share the renderer. Bounded already: TTS queue (5), diarizer frames (2000), worklet batches. User repro: multi-hour session -> SBOX_FATAL_MEMORY_EXCEEDED.

## BA Specification
- **Status:** READY_FOR_DEV
- **Summary / Expected vs. Actual:**
  - **Expected:** A multi-hour live-translation session keeps renderer memory flat: captions shown in the DOM are a bounded window (most recent N), dedupe bookkeeping (`NeuralTtsSpeaker.spoken`) is pruned or bounded, latency instrumentation does not accumulate per-segment entries indefinitely, and persisted transcripts are written without re-serializing the full history on every save.
  - **Actual (verified in code, branch `fix/issue-24-renderer-oom`):** Five unbounded growth points cause linear-to-quadratic memory growth in the renderer:
    1. **`sessionStore.ts` `captions` array + `App.tsx` state** — `PARTIAL`/`FINAL`/`TRANSLATED` actions append/upsert forever; `App.tsx:370,630` holds every segment of the session in React state and renders all of them (`CaptionsView`) on each update. O(n) re-render per event, O(n²) cumulative.
    2. **`neural.ts` `spoken` Set (line 252)** — one entry per spoken segment, never pruned mid-session (only cleared on `reset()`).
    3. **`latency.ts` `LatencyRecorder`** — `speechAt`, `segmentEndAt`, `pendingPasses` Maps and `partials`/`translations` arrays accumulate one entry per segment for the whole session (only `reset()` clears them; nothing calls it periodically).
    4. **`transcripts.ts` `save()`** — reads and `JSON.stringify`s the entire stored array on every save (O(n²) per session); no cap and no `try/catch` around `setItem`, so a `QuotaExceededError` propagates raw into the pipeline/app with no user-visible handling.
    5. **`pipeline.ts` bookkeeping Maps (line 130–139)** — `provisional`, `finalizedSegments`, `speakerLabels` grow per segment with no eviction.
  - **Aggravator (per Coordinator Triage):** 3 WASM heaps (ASR/MT/TTS) already share the renderer process; JS-heap creep from the above stacks on top and triggers SBOX_FATAL_MEMORY_EXCEEDED after hours.

- **Acceptance Criteria (bounded-fix scope — AC-1..AC-6):**
  - **AC-1 (Bounded caption window):** Given a session exceeding 200 finalized segments, When each new segment is finalized, Then the in-memory `captions` state used for rendering retains at most the most recent 200 captions (older entries are evicted from render state but remain in persistence) — full pre-existing history is not held in memory.
  - **AC-2 (Boot restore bounded):** Given a persisted transcript with more than 200 entries, When the app boots/restores, Then at most the most recent 200 entries are loaded into memory (full history stays in storage; nothing is deleted from storage at boot).
  - **AC-3 (Dedupe set bounded):** Given a session with more than ~1000 spoken segments, When `speakFinalized` dedupe state grows past a fixed cap, Then the oldest `spoken` segment ids are pruned so the Set stays bounded, with no re-speak of any segment currently queued or playing (pruning must not break AC-12 dedupe semantics for recent segments).
  - **AC-4 (Latency recorder bounded):** Given an arbitrarily long session, When `LatencyRecorder` records measurements, Then per-segment Maps/arrays are pruned or aggregated so memory stays bounded while `getReport()` percentile output (p50/p95) remains correct within a bounded recent window.
  - **AC-5 (Transcript persistence without O(n²) blowup):** Given transcript saves during a long session, Then `save()`/restore does not re-serialize the entire transcript history on every save (batched/appended serialization), and a full `list()` result must still round-trip.
  - **AC-6 (Quota safety):** Given a `setItem`/storage failure during transcript save, Then the error is caught, surfaced via the existing error taxonomy (`StorageQuotaExceeded` → actionable banner, no crash), and the session (audio/captions/TTS) continues unaffected.
  - **Non-regression:** zero behavior change for short sessions (< 200 segments): identical captions, TTS queue semantics (QUEUE_CAP = 5), diarization labels, and latency budgets; full existing test suite stays green; new bounded-state tests run headless (fake storage / pure reducers, no DOM).

- **Edge Cases & Error States:**
  - Pair switch (`SWITCH_PAIR`) mid-session: generation bump already clears captions — eviction must not resurrect or re-order them.
  - Boot restore with corrupt/partial JSON: existing `list()` fallback (`[]`) preserved.
  - `QuotaExceededError` during a save triggered inside the TTS/pipeline path: must not abort active playback or ASR (AC-6).
  - Pause/resume and backgrounding (`AC-16`): eviction must not lose the resumed-banner transcript semantics.
  - Late `TRANSLATED`/provisional updates targeting an evicted (out-of-window) segment id: must be dropped safely, no crash, no phantom caption re-insertion.

- **Out of Scope:**
  - Migrating the on-disk `transcripts.v1` format (append-only upgrade MAY be internal-only; existing keys stay readable).
  - Virtualized/infinite-scroll caption UI (the DOM window cap is the fix; a scrollback UX is a separate feature).
  - Changes to WASM heap sizes, worker counts, or model-pack storage layout.
  - Networking/auth paths, engine selection, download consent flows.

- **Open Questions:** None blocking. Proposed targets (confirm at Dev): caption window N = 200 (matches boot-restore cap), dedupe prune at 1000 ids, latency recorder capped to a recent window of 500 measurements per series. No product decision required — all caps are internal performance bounds invisible to users unless a human prefers different constants.

## Dev Implementation
- **Root Cause / Design Approach:** five unbounded growth points fixed with internal caps invisible to short sessions (BA non-regression invariants kept; TTS #13/#19 semantics untouched; persisted transcripts keep FULL history — only in-memory/render state is capped):
  1. **Captions window (AC-1):** `sessionStore.upsertCaption` evicts oldest beyond `CAPTION_WINDOW_CAP = 200`; late `TRANSLATED` for an evicted id drops (no phantom re-insertion). `SWITCH_PAIR` clears as before.
  2. **Boot restore (AC-2):** `sessionStore` gained a `RESTORE` action (caps via `capCaptionWindow`); `TranscriptsStore.listRecent(200)` reads only trailing chunks; App restores capped captions at boot and seeds `AsrPipeline({ initialCaptions })`. Storage never deleted at boot.
  3. **Dedupe set (AC-3):** `neural.ts` `spoken` pruned oldest-first past `SPOKEN_DEDUPE_CAP = 1000` via `markSpoken`, protecting queued/pre-roll/active ids. Found + fixed an additional pre-existing leak: `queuedIds` entries were never removed in `startActive` (one entry per spoken segment forever); the delete there is semantics-neutral (dedupe duty moves to the `spoken` mark).
  4. **Latency recorder (AC-4):** `latency.ts` caps `partials`/`translations` at `LATENCY_SERIES_CAP = 500` (oldest evicted, p50/p95 computed over the retained window, verified exactly), prunes `speechAt`/`segmentEndAt`/`pendingPasses` maps, and frees consumed marks on render.
  5. **Pipeline bookkeeping:** `pipeline.ts` caps `provisional` (in-flight entries never evicted), `finalizedSegments`, `speakerLabels` at `PIPELINE_BOOKKEEPING_CAP = 500`; observable via new `bookkeepingSizes()`.
  6. **Persistence batching + quota safety (AC-5/AC-6):** `TranscriptsStore` rewritten to append-only bounded chunk keys (`transcripts.v1.chunk.<n>`, 50 entries/chunk) — each `save()` serializes exactly one chunk, never the full history; legacy `transcripts.v1` stays readable and migrates once on first save; `setItem` failures surface as `AppError(StorageQuotaExceeded, retryable)` with in-memory layout rollback. App persists each finalized segment in `onTranslated` (try/catch → dismissible storage-error banner; session/audio/TTS unaffected). Corrupt chunks degrade to skipped.
- **Files Changed:** `src/session/sessionStore.ts`, `src/session/transcripts.ts`, `src/shared/latency.ts`, `src/speech/neural.ts`, `src/asr/pipeline.ts`, `src/app/App.tsx`; tests: `tests/session.test.ts`, `tests/latency.test.ts`, `tests/neural-tts.test.ts`, `tests/pipeline.test.ts`, `tests/app.boot.test.tsx`.
- **Tests Added & Executed:** 16 new headless tests (fake storage / fake timers / scripted engines), one per AC + edge cases: AC-1 window cap / late-evicted-update drop / in-window upsert; AC-2 RESTORE cap + `listRecent` + happy-dom boot restore (230 persisted → 200 rendered, storage intact); AC-3 spoken-set prune (1005 speaks → ≤1000, exactly-once, active-id protected); AC-4 series caps + exact p50/p95 (950/1175) over window + map bounds + short-session non-regression; AC-5 chunked round-trip (120 entries, no payload spans chunks) + legacy migration + corrupt chunk; AC-6 quota error → `StorageQuotaExceeded` taxonomy, state consistent, recovery works. Full suite: **38 files / 380 tests passed**; `npm run lint` ✓, `npm run typecheck` ✓, `npm run build` ✓.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/25 (draft, `fix/issue-24-renderer-oom` → `main`)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
