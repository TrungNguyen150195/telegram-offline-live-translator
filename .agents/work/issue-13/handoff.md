# GitHub Issue #13 — TTS skips translated caption lines
- **Type:** Bug
- **Issue:** #13 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/13)
- **Branch:** `fix/issue-13-tts-skipped-lines` (fix to be delivered on PR #12 branch `feat/issue-11-per-speaker-voices` — regression introduced there, PR still open)
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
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
*(QA loop 2 — rework commit 12759a3 re-verified; loop-1 record at the bottom.)*

- **Verdict:** PASS (the AC-2 defect is fixed and independently re-verified; all gates green; no regressions)
- **AC Verification Notes:**
  - **AC-1 PASS:** burst-of-3 still spoken in finalization order (tests/tts-queue.test.ts AC-1 cases re-run green after the edits).
  - **AC-2 PASS (FIXED):** overflow eviction now frees the dedupe slot — `speakFinalized` deletes the evicted entry's id from `queuedIds` (src/speech/neural.ts:343-352). White-box repro re-run: after the burst, re-dispatching the SAME evicted segmentId IS accepted and spoken (previously silently ignored); trace shows `queuedIds` no longer retains the evicted id. The new regression test (tests/tts-queue.test.ts "AC-2: a RE-DISPATCHED evicted segmentId IS spoken") genuinely re-dispatches the evicted id (not a fresh one) and asserts it is spoken — non-vacuous.
  - **AC-3 PASS:** dedupe marking at synthesis start unchanged.
  - **AC-4 PASS:** oldest-eviction + FIFO intact — the re-dispatch trace confirms the cap evicts the OLDEST queued line (s3) when the retried s2 is accepted, exactly the specified latest-wins semantics.
  - **AC-5 PASS:** per-variant cache reuse unchanged; alternating speakers still reuse cached workers (one load per variant).
  - **AC-6 PASS:** no per-line reload stall (cache behavior untouched by the fix beyond eviction bookkeeping).
  - **AC-7 PASS:** skip paths unchanged — only the AC-4 overflow rule skips lines.
  - **AC-8 PASS:** queue still hard-bounded at QUEUE_CAP = 3 (push-then-evict keeps ≤ 3 in-flight).
  - **AC-9 PASS:** dedupe + reset semantics unchanged (duplicate dispatch still ignored; `reset()` clears queue + dedupe).
  - **AC-10 PASS:** cancel() still empties the queue and terminates ALL cached workers; the new LRU termination path composes correctly (evicted-or-cancelled workers are always terminated — no leak path remains).
  - **AC-11 PASS:** voice plan (distinct variants, Speaker-1 baseline, absolute per-synth lengthScale) untouched by the #13 edits.
  - **AC-12 PASS:** zero-cloud + `onSynthesisError` fallback unchanged.
  - **AC-13 PASS:** Web Speech path untouched (src/speech/tts.ts diff empty).
- **Regression Suite Status:** `npm test` **302 passed (31 files)** — matches dev's claim; `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0. Tests diff vs main purely additive except the single intended cap-1→FIFO behavior-change test accepted in loop 1 (tests/neural-tts.test.ts); no pre-existing assertion weakened.
- **Failure Details (if FAIL):** none — no open defects.

---

<details><summary>QA loop 1 record (historical — fixed in 12759a3)</summary>

- **Verdict:** FAIL (1 defect + 1 minor)
- **Defect 1 (AC-2):** overflow-evicted line was never un-poisoned — `queuedIds` retained the evicted id forever, so a re-dispatch was silently ignored. **FIXED:** eviction now deletes the evicted id from `queuedIds` (src/speech/neural.ts:343-352); white-box repro + dedicated regression test green.
- **Minor:** LRU eviction did not terminate evicted workers. **FIXED:** `ensureWorker` now terminates the evicted worker (src/speech/neural.ts:454-461); dedicated test asserts the terminated flags.

</details>
