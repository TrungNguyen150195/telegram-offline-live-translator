# GitHub Issue #19 — Long inter-line gap + skips persist under bursts
- **Type:** Bug (performance + residual skipping)
- **Issue:** #19 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/19)
- **Branch:** additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` (PR body will gain `Fixes #19`)
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
- **QA Retry Count:** 0 / 2

## BA Specification

- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: spoken lines follow one another with a short pause; multi-speaker bursts do not silently drop lines.
  - Actual: (1) long gap between spoken sentences — synthesis of line N+1 starts only after line N finishes PLAYING; (2) skips persist in fast multi-speaker conversations.

- **Root cause — CONFIRMED and refined:**
  1. **GAP (code-verified):** `NeuralTtsSpeaker` is fully sequential — `pump()` → `run()` (synth → `playAndFinish`) → `finishActive()` → `pump()` only fires when playback ENDS. The inter-line gap equals the full next-line Piper synthesis latency (1 s+): worker ready-check + phonemize + OrtRun + WAV encode. There is no overlap between playback of line N and synthesis of line N+1.
  2a. **SKIPS — stale build (deployment, not code):** the #13 FIFO/cap-3 fix lives on the unmerged PR #12 branch; any deployment from `main` still runs the old cap-1 latest-wins queue with enqueue-time dedupe poisoning. The human's skips may be exactly this. **Verification requirement: re-test on a build containing #13 (and this fix).**
  2b. **SKIPS — residual by design:** even with #13, `QUEUE_CAP = 3` evicts the OLDEST queued line under bursts, and slow sequential synthesis widens the eviction window (lines arrive faster than synth+play drains the queue). Bounding the queue is correct (issue #13 decision), but the cap is tight for multi-speaker bursts and evictions are invisible.
  3. **No observability:** evictions are silent by decision (#13/#14) — nothing is measurable in the field, so "skips still happening" cannot be distinguished from "stale build" without instrumentation.

- **BA decisions (defaults; see Open Questions):**
  - **Pipelined synthesis with pre-roll depth 1:** while a line plays, the head of the queue is already synthesizing; its WAV must be ready (or in-flight) when the current playback ends, so the inter-line gap reduces to decode+start. Depth 1 (not more): synthesis (~1 s) is far shorter than typical line playback, so depth 1 already hides the gap; deeper pre-roll burns CPU/battery on a phone WebView, holds more WAV buffers in memory, and can thrash the per-variant worker cache — while increasing the risk of speaking stale lines (against the latest-wins intent).
  - **Pre-rolled line locks its plan at synth start:** variant + lengthScale (rate per #18) are resolved when the pre-roll synthesis STARTS; a slider change or speaker re-plan during playback does NOT mutate in-flight or pre-rolled audio. (Consistent with #18's next-speak policy: pre-rolling just moves the synthesis start earlier.)
  - **QUEUE_CAP 3 → 5** (active + 4 queued); oldest-first eviction, dedupe-at-synthesis-start and eviction-unpoisoning from #13 unchanged.
  - **Eviction observability:** per-eviction `console.debug` (segment id, queue size at eviction, lang) plus an exported eviction counter (readable in tests / via a debug hook) — no user-facing banner (unchanged #13/#14 decision: captions are the record).

- **Acceptance Criteria:**
  - [ ] AC-1 (pipelined synthesis): Given 2+ queued lines and a slow (fake) worker, while line N is playing, the synthesis of line N+1 is already in flight; when line N's playback ends, line N+1's WAV is ready (or arrives without a new synthesis round-trip) and playback starts immediately — headless test: fake worker with slow synth + fake audio backend assert that the next line's `synth` message is posted BEFORE the current playback ends, and playback of N+1 starts with no additional synth wait.
  - [ ] AC-2 (gap outcome): With pre-roll active, the inter-line gap is bounded by decode+start (not synthesis latency); the headless test above asserts playback of N+1 begins without waiting for a full synth round-trip.
  - [ ] AC-3 (pre-roll discard / epoch): `cancel()` (Stop/Pause/backgrounding/toggle-off/pair-switch/`reset()`) invalidates pre-rolled synths via the epoch counter: their results are dropped, never played, and no ghost audio can start after cancel — pre-rolled synth completions check the epoch like in-flight ones do today.
  - [ ] AC-4 (pre-roll plan lock): A pre-rolled line locks variant + lengthScale (rate) at its synthesis start; a slider change (#18) or speaker re-plan during playback does not mutate the pre-rolled or in-flight audio — the next speak after the change uses the new settings (consistent with #18's next-speak policy).
  - [ ] AC-5 (queue cap 5): `QUEUE_CAP` is 5 (active + 4 queued); overflow still evicts the OLDEST queued line (latest-wins intent preserved: the newest lines always survive); dedupe-at-synthesis-start and eviction-unpoisoning (#13 ACs) unchanged.
  - [ ] AC-6 (eviction observability): Every queue eviction emits a debug-level log with the evicted segment id (plus queue size and language) and increments an exported eviction counter readable in tests/QA; no user-facing banner is added (captions remain the complete record).
  - [ ] AC-7 (guard composes): Pre-rolled synth requests pass through the #16 phoneme-ID guard identically (guard lives in the phonemize wrapper, covering all synthesis paths); rate/pipe changes do not alter guard drop/reject behavior.
  - [ ] AC-8 (zero-cloud + consent): Pipelining adds no network access, no packs, no prompts; worker reuse still honors the #13 per-variant cache (pre-roll reuses the cached (lang, variant) worker; variant switches between pre-rolled and active lines must not thrash reloads beyond the #11/#13 rules).
  - [ ] AC-9 (non-regression: #11) per-speaker mapping, Speaker-1 baseline (user rate R per #18), wrap offsets, labels/toggles unchanged.
  - [ ] AC-10 (non-regression: #13/#15/#16/#17/#18): dedupe-at-synth-start, eviction un-poisoning, cancel/epoch true-abort, offer gating/consent, phoneme guard, rate next-speak semantics — all preserved; the full suite (~353 tests) stays green with new headless tests for pipelining (AC-1/2), pre-roll discard (AC-3), plan lock (AC-4), cap 5 (AC-5), and the eviction counter (AC-6) on the existing injectable seams.

- **Edge Cases & Non-Regression Scope:**
  - Pre-roll when the queue holds a line for a DIFFERENT (lang, variant) than the active line: pre-roll may trigger a worker switch — must reuse the #13 per-variant cache (no full reload for an already-cached variant); if the variant needs a first-time load, pre-roll may still load it (bounded by the cache).
  - Pre-roll synthesis failing (e.g. #16 guard rejection): the failed line falls back to Web Speech via `onSynthesisError` as today; queue continues.
  - Eviction of the line currently being pre-rolled (burst overflow): its pre-roll is discarded with the line (dedupe slot freed per #13) and the eviction is logged.
  - Single-line session: pre-roll simply never engages (no behavior change vs #13).
  - Deployment note: skips reported on a `main`-based build are expected until PR #12 (with #13) merges; QA must re-run the skip repro on a build containing #13 + #19.
  - Non-regression scope: #11–#18 ACs, issue #10 consent, AC-15 taxonomy, zero-cloud, existing ~353 tests.

- **Open Questions (non-blocking; recommendations stated):**
  1. Pre-roll depth: recommended **1** (hides the ~1 s synthesis gap behind typical multi-second playback without CPU/memory/staleness costs; revisit only if QA measures lines shorter than synthesis latency in practice).
  2. QUEUE_CAP 5: recommended; the cap is a dev-tunable constant, not a business rule, but note the trade-off (higher cap = fewer skips, more speech lag behind captions under sustained bursts).
## Dev Implementation
- **Root Cause / Design Approach:**
  - **Pipelining (AC-1/AC-2, pre-roll depth 1):** the single-slot `run()` was split into independently awaitable stages: `synthesize()` (worker select + synth post + wav wait, epoch-checked) and `playAndFinish()` (unchanged). New state: `active = { req, epoch, stage: 'synth'|'play' }` (one slot, stage-gated) and `preroll = { req, epoch, plan, wav }` (the queue head synthesizing ahead). `pump()` starts the active line when the slot is free and calls `maybePreroll()` — which shifts the queue head ONLY while a line is PLAYING (no two concurrent synths) — stashing its wav; on the active line's playback end `finishActive -> pump -> promotePreroll()` starts the pre-rolled line's playback immediately (zero synth wait). If the pre-roll was still in flight at promotion, its wav arrival starts playback directly (`drivePreroll` sees the active slot is its own); if playback ended first, `promotePreroll` plays the stashed wav.
  - **Epoch safety (AC-3):** `cancel()/reset()` now also clear the pre-roll slot; a late pre-roll wav finds no pre-roll slot and no active slot of its own -> dropped, never played (no ghost audio). Synth waiters are cleaned by the existing `disposeWorker()`.
  - **Plan lock (AC-4):** `voicePlan()` (variant + absolute lengthScale per #18) is resolved at the line's SYNTHESIS start — fresh-active in `startActive`, pre-roll in `maybePreroll` — and carried through `synthesize()`; a slider change or re-plan never mutates in-flight or pre-rolled audio (next-speak policy unchanged).
  - **Cap + observability (AC-5/AC-6):** `QUEUE_CAP = 5` (1 active + 4 pending; pending counts queued lines AND the pre-rolled head — evicting the pre-rolled head discards its synth and frees its dedupe mark per #13 un-poisoning). Every eviction increments the exported `evictionCounter` and emits a `console.debug` (segment id, queue size, lang); no user-facing banner.
- **Files Changed:** `src/speech/neural.ts` (pipeline restructure + cap + counter), `tests/tts-pipeline.test.ts` (new), `tests/tts-queue.test.ts` (three cap-dependent tests updated to cap-5 semantics — the #13 rules themselves unchanged).
- **Tests Added & Executed:**
  - `tests/tts-pipeline.test.ts` (9): next synth posted while the current line plays + playback of N+1 with no additional synth round-trip (slow held-release fake worker); pre-roll in flight at promotion plays right after its synth lands (no second synth); cancel/reset discards an in-flight pre-roll — wav never plays, playback stopped, fresh speak works; plan lock under a #18 slider change (locked 1/1.15 pre-roll vs 1/2 next speak); QUEUE_CAP = 5 + oldest-pending eviction INCLUDING the pre-rolled head + re-dispatch after eviction; eviction counter + debug log (segment/lang, exactly one call); failed pre-roll -> onSynthesisError without interrupting the playing line; dedupe + per-variant cache reuse across pre-rolls (each variant loaded once).
  - Full gates: `npm test` **362 passed / 38 files** (353 + 9); `npm run lint`, `npm run typecheck`, `npm run build` all exit 0.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (body has `Fixes #19`)

## QA Verification
- **Verdict:** PASS (pipelining + cap 5 + observability verified; all gates green; no regressions)
- **AC Verification Notes:**
  - **AC-1 PASS:** while line N plays, line N+1's synth is already posted (pre-roll depth 1, `maybePreroll` fired on active-play start); playback of N+1 begins with no additional synth round-trip (tests/tts-pipeline.test.ts AC-1 cases with a slow held-release fake worker).
  - **AC-2 PASS:** the inter-line gap is decode+start — the pre-rolled wav plays immediately on the active line's end (no synth wait).
  - **AC-3 PASS:** cancel/reset discard the pre-roll (epoch-checked synth completions, `preroll = null` on cancel); a late wav finds no slot and is dropped — no ghost audio. Tricky orderings covered: cancel after synth lands / epoch bump mid-promotion (the promote path re-checks the epoch; `playAndFinish` still guards the sink).
  - **AC-4 PASS:** plan lock at synthesis start — pre-rolled lines keep their locked variant + lengthScale; a slider change during playback does not mutate in-flight or pre-rolled audio (tests/tts-pipeline.test.ts plan-lock case; #18 next-speak semantics preserved).
  - **AC-5 PASS:** QUEUE_CAP = 5 (1 active + 4 pending, pending counts the pre-rolled head); overflow evicts the OLDEST pending line; the evicted line frees its dedupe mark (re-dispatch speaks). Off-by-one checked: pending never exceeds 4 (+1 active = 5 system-wide).
  - **AC-6 PASS:** every eviction emits `console.debug` (segment id, queue size, lang) and increments the exported `evictionCounter`; no user-facing banner.
  - **AC-7 PASS:** the #16 guard lives in the phonemize wrapper, covering pre-rolled synths identically (guard rejection → onSynthesisError, playing line uninterrupted).
  - **AC-8 PASS:** pre-roll reuses the #13 per-variant worker cache (no reload churn); pipelining adds no network access or consent changes.
  - **AC-9 PASS (non-reg):** per-speaker mapping, Speaker-1 baseline (user rate R), wrap offsets, labels/toggles unchanged.
  - **AC-10 PASS (non-reg):** dedupe-at-synth-start, eviction un-poisoning, cancel/epoch true-abort, offer gating/consent, phoneme guard, rate next-speak semantics all preserved (full suite green).
- **Regression Suite Status:** `npm test` **362 passed (38 files)** — matches dev's claim; `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0. Tests diff: purely additive new pipeline tests (tests/tts-pipeline.test.ts) + cap-semantics updates to tests/tts-queue.test.ts (the #13 eviction/un-poison/dedupe structure is unchanged — only the cap constant grew 3→5, exactly as intended).
- **Failure Details (if FAIL):** none.
