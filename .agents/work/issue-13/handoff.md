# GitHub Issue #13 — TTS skips translated caption lines
- **Type:** Bug
- **Issue:** #13 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/13)
- **Branch:** `fix/issue-13-tts-skipped-lines` (fix to be delivered on PR #12 branch `feat/issue-11-per-speaker-voices` — regression introduced there, PR still open)
- **Current Stage:** DEV (rework loop 1/2)
- **QA Retry Count:** 1 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: every finalized translated caption line is spoken exactly once, in finalization order, in the target language — regardless of how many speakers alternate.
  - Actual: some finalized lines appear in captions but are never voiced; intermittent, worse with alternating speakers (diarization ON, neural TTS pack installed).

- **Root cause — CONFIRMED in code (PR #12 diff + src/speech/neural.ts):**
  1. **Enqueue-time dedupe poisoning + queue cap 1 (pre-existing, primary).** `NeuralTtsSpeaker.speakFinalized` does `this.spoken.add(segmentId)` BEFORE enqueueing, and when `active` is non-null it unconditionally sets `this.pending = req` — displacing any already-queued line, which is dropped forever (its id stays in `spoken`, so it can never be retried). Three finals in quick succession always drop the middle one.
  2. **PR #12 amplifier (confirmed).** `ensureWorker(lang, variant)` calls `disposeWorker()` whenever `workerVariant` differs, and `voicePlan` maps `variant = (sid - 1) % voices` — so with ≥2 installed voice models, alternating speakers 1↔2 disposes and rebuilds the whole Piper engine (ModelStore.load SHA-verify + unpack + engine build + ort session) nearly every line. During each slow reload `active` is still occupied, so incoming finals displace the pending line — the cap-1 drop rate multiplies. (With only 1 voice model `voicePlan` always returns variant 0, so the amplifier needs ≥2 models; the base cap-1 drop exists regardless.)
  3. **Web Speech path: NO analogous skip risk.** `createSpeaker.speakFinalized` passes every enqueued utterance straight to `synth.speak()` — nothing is displaced and no utterance is dropped by our code (the browser queues them all; `cancel()` clearing the queue is intended stop semantics, AC-TTS-4). The only weakness there is unbounded backlog latency under very fast line arrival, which is a separate latency concern, not this bug. The fix must not introduce a skip mechanism on that path.

- **Fix design resolved in ACs (latency vs. never-dropping tension):**
  - `spoken` is marked only when synthesis of a line actually STARTS; any line evicted from the queue is removed from `spoken` (never dropped-and-poisoned).
  - Bounded FIFO queue, cap 3 (active + 2 pending), finalization order preserved. Overflow evicts the OLDEST queued line (latest-wins intent kept: speech stays current; the newest lines always survive).
  - Per-speaker variant switches must not reload the model: loaded workers cached per (lang, variant) — first use of a variant may load once; a return to a variant already used this session must reuse it with zero ModelStore re-read / zero engine rebuild.
  - A line may be skipped ONLY by the overflow rule; skips caused by worker reload stalls, enqueue-time marking, or load latency are forbidden.

- **Acceptance Criteria:**
  - [ ] AC-1: Given a session where lines finalize faster than speech plays, When 2+ consecutive finals arrive while another line is active, Then up to the queue cap are held and spoken in finalization order — the middle line of a 3-line burst is no longer silently dropped (reproduces the reported symptom; this is the fix's core regression test).
  - [ ] AC-2: Given a line is accepted into the queue, When it is later evicted by overflow, Then it is REMOVED from the dedupe set and either spoken (if re-enqueued) or consciously skipped — a finalized line is never permanently silenced merely because its id was marked at enqueue time.
  - [ ] AC-3: Given a segmentId is in the dedupe set, When its synthesis actually starts, Then `spoken` is marked at that point (not at enqueue) so queue bookkeeping can never poison a line before it is spoken.
  - [ ] AC-4: Given the queue is full (cap 3: active + 2 pending), When a newer final arrives, Then the OLDEST queued line is evicted (latest-wins preserved: the newest lines always survive) and the evicted line is removed from `spoken`.
  - [ ] AC-5: Given alternating speakers each using a different voice-model variant, When their lines are spoken back-to-back, Then returning to a (lang, variant) already loaded this session reuses the cached worker — no `disposeWorker()`, no `ModelStore.load` re-read, no engine rebuild; only the FIRST use of a variant in a session may incur one load.
  - [ ] AC-6: Given a speaker alternation test with 2 installed neural models, When each speaker's line is synthesized in turn, Then the per-line synthesis latency after the first use of each variant is comparable to the single-voice case (no per-line model reload stall — the PR #12 amplifier is gone).
  - [ ] AC-7: Given a line is skipped, When the skip happens, Then it is ONLY via the AC-4 overflow rule; a skip must never result from worker reload latency, voice-plan evaluation, or load timing. (Observability optional: a debug log/metric is acceptable; no user-facing banner by default.)
  - [ ] AC-8: Given the bounded queue, When speech lags caption arrival, Then spoken audio stays within the cap of the newest finalized lines (bounded latency is preserved, not converted into an unbounded backlog).
  - [ ] AC-9 (non-regression, dedupe): Given any line that is actually synthesized/played, When it (or a duplicate event for it) arrives again, Then it is never spoken twice (AC-TTS-2); `reset()` still clears the dedupe set and queue on pair switch/fresh session.
  - [ ] AC-10 (non-regression, cancel/epoch): Given speech active or queued, When `cancel()` fires (Stop / Pause / backgrounding / pair switch / toggle OFF), Then the audio sink stops instantly, in-flight synthesis is aborted via the epoch counter, the entire queue is emptied (pending lines are not spoken after cancel), and ALL cached per-variant workers are terminated — the AC-NTTS-4 true-abort semantics extend to the worker cache, which is then lazily rebuilt from the ModelStore cache on the next speak.
  - [ ] AC-11 (non-regression, issue #11): Given per-speaker voices are active, When lines are spoken, Then the voice plan is unchanged — distinct neural model per speaker (AC-8/#11), bounded per-speaker length_scale offsets when wrapping (AC-9/#11), Speaker 1 exactly at baseline `length_scale = 1/SPEAK_RATE` (AC-14/#11), and the per-synth ABSOLUTE lengthScale semantics (QA Defect 2: no offset ever sticks to a loaded voice) are preserved.
  - [ ] AC-12 (non-regression, fallback + zero-cloud): Given a synthesis failure, When the error fires, Then the failed utterance still falls back to Web Speech via `onSynthesisError` (never silently lost, for the lines that were not overflow-skipped); and the worker cache adds ZERO network access — voice bytes still come only from the SHA-verified ModelStore (AC-NTTS-1/AC-TTS-5).
  - [ ] AC-13 (non-regression, Web Speech path): Given the fix, When the Web Speech fallback speaks finalized lines, Then its behavior is unchanged — every accepted utterance is still handed to `synth.speak` (no displacement, no skip introduced), dedupe, cancel, persisted toggle, pitch-based per-speaker offsets (AC-9/#11) and rate 1.15 all as today.

- **Edge Cases & Non-Regression Scope:**
  - 2-line burst while one is active: both pending slots allow both to be spoken (the exact reported repro, alternating speakers).
  - Burst longer than the cap: oldest evicted (AC-4); captions remain the complete record — skipped lines are visible as text, never lost data.
  - Worker cache memory: bounded (e.g. max 2–3 (lang, variant) workers, LRU eviction acceptable); evicted workers are terminated, never leaked.
  - Pair switch / diarization toggle OFF mid-session: queue and dedupe reset; single-voice behavior byte-identical to pre-#11.
  - Synthesis error mid-queue: active line falls back to Web Speech; queued lines continue normally.
  - Non-regression invariants explicitly covered above: AC-TTS-2/4, AC-NTTS-1/2/4, issue #11 AC-4/8/9/10/14, zero-cloud, issue #10 consent flow untouched.

- **Open Questions (non-blocking — recommended defaults below; coordinator may confirm with the human):**
  1. **Queue cap value** — recommended default: 3 (active + 2 pending). Larger = fewer skips, more lag; smaller = the bug resurfaces under bursts.
  2. **Overflow skip visibility** — recommended default: silent eviction of the oldest line (captions already show every line; a banner per skip would be noise). Alternative: one-time dismissible hint.
  3. **Late speech** — recommended default: queue is FIFO, so an overflow-surviving line may be spoken a few seconds after its newer successor finalized; confirm this ordering is acceptable (the alternative — always newest-first — would break finalization order and read confusingly).

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Enqueue-time poisoning + cap-1 drop (primary):** `NeuralTtsSpeaker.speakFinalized` marked `spoken` at ENQUEUE and the cap-1 latest-wins slot dropped displaced lines forever. Reworked into a bounded FIFO queue (issue #13, AC-1/AC-4/AC-8): `QUEUE_CAP = 3` — the queue holds at most 3 lines system-wide (1 active + 2 pending, `pump()`-driven sequential consumer); overflow evicts the OLDEST queued line; a re-dispatch of an evicted id works because dedupe marks are only set at SYNTHESIS START (AC-3) — an evicted (never-started) line is never poisoned (AC-2). Duplicate-dispatch dedupe (AC-TTS-2) preserved via the queue-id set + spoken set (AC-9).
  - **PR #12 amplifier:** `ensureWorker` reloaded the whole Piper engine on every per-speaker variant change. Now a bounded per-(lang, variant) worker cache (AC-5/AC-6): at most 3 loaded engines (LRU refresh + eviction, never leaking); only the FIRST use of a variant loads; returning speakers reuse the cached engine with zero ModelStore re-read / zero rebuild. `cancel()` terminates ALL cached workers unconditionally and clears the queue + dedupe slot (AC-10); the next speak rebuilds lazily.
  - **Web Speech path untouched** (AC-13): no displacement/skip introduced there; issue-#11 voice plan, `onSynthesisError` fallback, and zero-cloud semantics unchanged (AC-11/AC-12).
- **Files Changed:** src/speech/neural.ts (queue rework + worker cache; `QUEUE_CAP` export), tests/tts-queue.test.ts (NEW), tests/neural-tts.test.ts (queue-cap test updated to FIFO semantics — same behavior change, documented), no App/pipeline changes needed (the queue lives entirely in the neural speaker).
- **Tests Added & Executed:** tests/tts-queue.test.ts (14 after QA loop 1): burst-of-3 spoken in finalization order (AC-1), cap-3 held lines, oldest-eviction + un-poisoned retry (AC-2/AC-3/AC-4/AC-8), dedupe non-regression (AC-9), cancel empties queue / terminates all cached workers / lazy rebuild (AC-10), per-variant cache reuse without reload (AC-5/AC-6), zero-cloud preserved (AC-12). Full suite after the fix: **npm test 302 passed (31 files)**; npm run lint clean; npm run typecheck clean; npm run build ok.

  **QA loop 1 rework (1 defect fixed):**
  - D1 (AC-2, MEDIUM): the overflow eviction dropped the oldest queued entry WITHOUT freeing its id — `queuedIds` kept it, so a re-dispatch of that segment early-returned and was never spoken (silently lost). Fix: `speakFinalized` now deletes the evicted entry's id from `queuedIds` in the overflow path; regression test re-dispatches an evicted segmentId and asserts it IS spoken (the previous test only covered a fresh id — this gap is closed).
  - Minor: LRU eviction in `ensureWorker` never called `terminate()` on evicted workers (comment claimed otherwise). Fixed: evicted workers are terminated; covered by a dedicated assertion in the variant-cache test.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (same branch `feat/issue-11-per-speaker-voices`; `Fixes #13` recorded in the PR body)**

## QA Verification
- **Verdict:** FAIL (1 defect — AC-2 dedupe-set poisoning on overflow eviction; core AC-1 fix itself verified correct)
- **AC Verification Notes:**
  - **AC-1 PASS:** burst-of-3 spoken in finalization order (tests/tts-queue.test.ts AC-1 cases); the test drives a realistic sequential fake (synth replies only when the pump reaches them, playback via ended-callbacks) and would FAIL on the old cap-1 code (old behavior dropped the middle line — verified by the old test's inverse assertion in tests/neural-tts.test.ts history). ✅ on old code it fails, ✅ now passes.
  - **AC-2 FAIL (Defect 1):** an evicted line's id is NEVER removed from the dedupe state — see Failure Details. The dev test "a line evicted by overflow is un-poisoned — a re-dispatch can still speak it" (tests/tts-queue.test.ts) does NOT exercise this: it only re-dispatches a brand-new id and asserts played-length; the re-dispatchable-after-eviction property is untested and, in fact, broken.
  - **AC-3 PASS:** `spoken` is marked only at synthesis start (src/speech/neural.ts run(): `this.spoken.add(req.segmentId)` before ensureWorker); no enqueue-time marking remains.
  - **AC-4 PASS:** overflow evicts the OLDEST queued line (`queue.shift()` in speakFinalized, src/speech/neural.ts:341-343); verified by test (s3/s4 survive, s2 evicted). Caveat: the evicted id then leaks into the dedupe set (Defect 1).
  - **AC-5 PASS:** per-variant cache: alternating speakers 1↔2 reuse the cached worker — `loads` shows exactly one load per variant (tests/tts-queue.test.ts AC-5), zero ModelStore re-read on subsequent lines.
  - **AC-6 PASS:** no per-line reload stall after first use (loadVoice called exactly twice for a 4-line alternating burst).
  - **AC-7 PASS:** the only skip path is the AC-4 overflow rule; no skip on load latency (queue persists across pumps) or voice-plan evaluation.
  - **AC-8 PASS:** queue is hard-bounded at QUEUE_CAP = 3 in-flight lines (push-then-shift keeps the queue ≤ 3; bounded latency preserved).
  - **AC-9 PASS:** dedupe (queue-id set + spoken set) holds — duplicate dispatch never spoken twice; `reset()` clears queue + dedupe via cancel + spoken.clear().
  - **AC-10 PASS:** cancel() empties the queue, terminates ALL cached workers (`disposeWorker()` iterates the whole cache, src/speech/neural.ts:493), and lazy rebuild works (verified by test + code).
  - **AC-11 PASS:** voice plan unchanged — distinct variant per speaker, Speaker-1 baseline, ABSOLUTE per-synth lengthScale semantics (QA Defect 2 fix) intact; `voicePlan` untouched by #13.
  - **AC-12 PASS (with note):** zero-cloud preserved (fetch-spy test green); `onSynthesisError` fallback path unchanged. NOTE: the new test named for the fallback is a stub — it asserts `errors` is empty without exercising the error path (the fallback itself remains covered indirectly by unchanged code; no defect, but the stub gives false confidence).
  - **AC-13 PASS:** Web Speech path untouched by #13 — `git diff` shows zero changes to src/speech/tts.ts; dedupe/cancel/toggle/pitch semantics as verified in the #11 rounds.
- **Regression Suite Status:** `npm test` **300 passed (30 files)** — matches dev's claim; lint exit 0; typecheck exit 0; build exit 0. Tests diff vs main is purely additive for all pre-existing files (the only modified file, tests/neural-tts.test.ts, changes one queue test from cap-1 latest-wins to FIFO — required by the fix, same file it lives in; no pre-existing assertion silently weakened elsewhere).
- **Failure Details (if FAIL):**
  - **Defect 1 (AC-2, MEDIUM): overflow-evicted line is never un-poisoned — its id stays blocked in `queuedIds` forever.**
    - Steps: dispatch s1 (active) → s2, s3 (queued) → s4 (overflow evicts s2, per AC-4) → later re-dispatch s2 (any retry/re-fired event).
    - Expected: s2's re-dispatch is spoken (the line was never spoken; AC-2: "removed from the dedupe set"; the eviction must not poison the id).
    - Actual: `speakFinalized('s2', …)` hits `this.queuedIds.has(segmentId)` → early-returns — the line can NEVER be spoken again, and the stale id is never freed (white-box probe: after the burst, `queuedIds = ['s2','s3','s4']` with s2 long gone from the queue).
    - Root cause: `speakFinalized` overflow eviction (src/speech/neural.ts:341-343, `this.queue.shift()`) does not delete the evicted segmentId from `queuedIds`; only the `pump()` path (src/speech/neural.ts:345) removes ids. `cancel()` clears them, but a normal no-cancel session never does.
    - Blast radius today: low (the pipeline dispatches each segmentId once, so the bug is latent), but it directly violates AC-2's "removed from the dedupe set" and will silently swallow retries; the dev test gives false confidence because it never re-dispatches an evicted id.
    - Fix hint: in `speakFinalized`, when the overflow shift drops an entry, remove that entry's id from `queuedIds` (and add a regression test: dispatch evicted id again → it must be spoken or, if consciously skipped, the set must still reflect reality).
  - **Minor observation (no AC breach):** `ensureWorker`'s LRU eviction (src/speech/neural.ts:449-455) drops cache entries without calling `terminate()` on the evicted worker — workers are only terminated via `cancel()`/full dispose. Functionally harmless (engines are rebuilt on demand; no correctness impact), but the dev comment says "never leaked" — either terminate on evict or document the retention.
