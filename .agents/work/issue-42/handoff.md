# GitHub Issue #42 — Live translation quality: context-aware coherence across sentences (Google Live Translate benchmark)
- **Type:** Requirement
- **Issue:** #42 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/42)
- **Branch:** `feat/issue-42-context-aware-translation`
- **Current Stage:** BA
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

### Summary / Expected vs. Actual
- **Expected (user intent, Google Live Translate benchmark):** each finalized ASR segment is translated so that (a) its sentence **meaning is preserved** — the MT model receives a complete, punctuated sentence, not a fragment — and (b) consecutive translations **cohere**: when translating sentence N the model sees the previous finalized sentence(s), so pronoun resolution, tense continuity, ellipsis and topic carry-over work across sentence boundaries. Captions read as linked prose.
- **Actual:** `src/asr/pipeline.ts` `handleFinal` calls `translateWithTimings(mt, text, from, to)` with **only that segment's text**. de<->vi runs two isolated English-pivot passes (`src/mt/translator.ts` `PivotTranslator`), each losing cross-sentence context independently. `src/asr/tinyasr.ts` `wordsToText` emits run-on, unpunctuated, uncapitalized text, so the MT model gets no sentence-boundary signal. `src/session/sessionStore.ts` has no notion of sentence linkage.
- **Root gap:** the pipeline is stateless across segments; the MT layer is stateless per call by contract (`MtEngine.translate` — "Must be stateless per call").

### Design constraints (grounded in current code — dev must respect these)
1. **Context window:** the last **2 finalized source segments** (constant, e.g. `CONTEXT_WINDOW_MAX = 2`) plus a character budget (e.g. 512 chars) are prepended to the MT input, oldest-first, separated by a sentence delimiter. 2 sentences is enough for pronoun/ellipsis resolution without materially growing Bergamot/Marian WASM input length (latency). Configurable constant so QA can vary it in tests.
2. **Context injection approach (compatible with Bergamot/Marian WASM + pivot):** because `MtEngine.translate(text, from, to)` is stateless per call, context travels **inside the input text**. For the de->vi pivot hop, each pass receives its own-language context: pass 1 (de->en) gets the de source context + de sentence; pass 2 (en->vi) gets the en translation of the context + the en translation of sentence N. The dispatched/stored result must contain **only sentence N's translation** — the context translation is stripped from the model output before dispatch (no duplicated prose in captions/TTS/transcript).
3. **Minimal punctuation/casing pass — included, and here is why it qualifies under the guardrail:** the context mechanism feeds previous *sentences* to the MT model; `wordsToText` currently delivers a run-on, lowercase, unterminated string, so "sentence" is undefined and the joined context would be one long run-on. A deterministic terminal pass (capitalize first word, append terminal punctuation, never insert/remove/reorder words) on **FINAL text only** is therefore *required to make sentence segmentation/context feeding work*. It is scoped to exactly that; no broader text normalization, no partials.
4. **Stale context (AC-8):** the context buffer is keyed to the pipeline's (pair, generation) lifecycle: cleared on `switchPair`, `stop()`, `dispose()`; retained across `pause()`/`resume()`; captured at FINAL dispatch time under the live (pair, generation) guard like every other result.
5. **Timeout:** context-aware translation stays **one `translateWithTimings` call per FINAL** (2 passes for pivot, 1 for direct) inside the existing `withTimeout(..., mtTimeoutMs ?? 30_000)` guard. No second timer, no extra passes.
6. **Scope of context-awareness:** FINAL translations only. Provisional (streaming) translations keep today's context-free behavior — final quality is the issue's goal and provisionals are already throttled/gated (issue #8); extending context to them would double MT load per segment for throwaway output.

### Acceptance Criteria
- [ ] **AC-CX-1 (Context is assembled and sent):** Given a running session in which at least 1 segment has finalized (e.g. FINAL "Ich habe einen Hund."), When a later segment finalizes ("Er ist groß."), Then the MT pass invoked by `handleFinal` receives the current segment's text preceded by the last 2 finalized **source-language** sentences in chronological order, separated by a sentence delimiter — a scripted `MtEngine` recording its input must show the previous sentence(s) in the input, so pronouns/tense in segment N are resolvable against them.
- [ ] **AC-CX-2 (Only segment N's translation is dispatched):** Given the context-aware final translation of segment N completes, Then the `TRANSLATED` dispatch, the caption's `translatedText`, and `onTranslated(segmentId, translatedText, pair, sourceText)` all carry **only segment N's translation** — the prepended context and its translation never appear in captions, TTS, transcript, or latency metrics.
- [ ] **AC-CX-3 (Bounded window, oldest-first):** Given 3+ finalized segments, When the 4th finalizes, Then only the **2 most recent** finalized source sentences are in the context (the 1st is not), and the context buffer plus its bookkeeping stay bounded (constant cap; a multi-hour session keeps memory O(1), consistent with the issue #24 bookkeeping-cap pattern).
- [ ] **AC-CX-4 (Pivot compatibility):** Given pair de->vi, When a context-aware final translation runs, Then `translateWithTimings` still performs **exactly 2 passes** (de->en with de context in the input; en->vi with the en context in the input), per-pass timings recorded as today; Given a direct pair (e.g. de->en), Then it stays **exactly 1 pass**.
- [ ] **AC-CX-5 (Minimal punctuation/casing on FINAL — required for segmentation):** Given a FINAL whose words have no terminal punctuation and/or a lowercase first word, Then before context assembly and MT the finalized text is normalized: first word capitalized, terminal punctuation appended, **no words inserted, removed or reordered**, whitespace collapsed between joined sentences; Given a partial (streaming) segment, Then its text is **unchanged** (no normalization on partials).
- [ ] **AC-CX-6 (First sentence / no context):** Given a session's first finalized segment (empty context), When it is translated, Then the MT input is exactly the (normalized) segment text — identical to today's behavior, and the direct/pivot pass count is unchanged.
- [ ] **AC-CX-7 (Stale context dropped on pair hot-switch, AC-8):** Given >=1 finalized segment in the context buffer, When `switchPair` runs, Then the context buffer is **cleared** (generation bump + `resetProvisionalState` semantics), and the first FINAL after the switch is translated with **no context**; Given a context-aware translation still in flight from the old generation, Then its result is dropped exactly as today (stale-guard).
- [ ] **AC-CX-8 (30s MT timeout preserved):** Given a context-aware final translation whose MT engine hangs, Then the existing `withTimeout` guard still rejects within `mtTimeoutMs` (default 30 000 ms), `onTranslationError` fires with the existing banner message, the transcript keeps the finalized source text, and adding context does **not** start a second timer or add passes.
- [ ] **AC-CX-9 (Caption / transcript / TTS flow unchanged):** Given a context-aware final translation succeeds, Then `onTranslated` is still called **exactly once** per finalized segment with the same argument order (AC-TTS-2 — TTS speaks it exactly once), the caption window (`CAPTION_WINDOW_CAP`), RESTORE, latency marks (`markSegmentFinalized`/`markTranslationRendered`), and provisional slot semantics are unchanged.
- [ ] **AC-CX-10 (Pause/resume/stop lifecycle):** Given a pause then resume, Then the context buffer is **retained** (coherence continues after resume); Given `stop()` or `dispose()`, Then the context buffer is cleared (a restart after stop begins with an empty context and is **not** reseeded from persisted/boot-restored transcripts).
- [ ] **AC-CX-11 (MT failure does not corrupt context):** Given a FINAL whose translation fails or times out, Then the segment's **source** text still entered the context buffer at FINAL dispatch (it was finalized), and the next FINAL still receives it as context; the failure surfaces only via the existing banner path.
- [ ] **AC-CX-12 (Non-regression):** The existing suites pass unchanged: `tests/pipeline.test.ts`, `tests/pivot.test.ts`, `tests/provisional-translation.test.ts`, `tests/pair-switch.test.ts`, `tests/pivot-regression.test.ts`, `tests/session.test.ts`. New behavior is covered by new tests in `tests/` (context assembly, output stripping, window eviction, switch-clear, timeout, punctuation pass), following the scripted-engine style of `tests/pipeline.test.ts`.

### Edge Cases & Error States
- **Empty/whitespace-only FINAL** (`wordsToText` can yield '' after trim): filtered before it can enter the context buffer or trigger MT; it neither consumes a context slot nor provides context.
- **Context sentence exceeding the char budget:** truncate from the **oldest** side (keep the most recent text within budget); never split mid-word.
- **Rapid consecutive FINALs while the previous translation is still in flight:** context is built from finalized **source** text at FINAL dispatch time — it never waits for the previous translation to land, so ordering is deterministic.
- **Pivot context drift:** if the en-pivot pass returns malformed output (e.g. untranslated context prefix), the strip step must still yield only segment N's translation; if it cannot, the segment is treated as an MT failure (existing banner path), never dispatching duplicated prose.
- **Segment text containing newlines** (possible from `wordsToText` join logic): normalized to spaces during context join so one "sentence" is one line of context.
- **Two finals within the same tick / out-of-order segment ids:** context order follows FINAL dispatch order; late-arriving results target their own segment ids (existing TRANSLATED upsert guards apply).

### Non-Regression Scope (must not change)
- ASR/MT engines, model packs, and the English-pivot architecture (`PivotTranslator`, `pivotPath`).
- Direct (non-pivot) pairs — explicitly deferred to a follow-up issue.
- Provisional translation behavior: throttle (700 ms), material-change gate, in-flight dedupe/dirty re-run, silent failures, AC-PT-* invariants.
- Generation/pair stale-guard (AC-8) semantics, TTS-once guarantee, latency metric meanings, caption window and persistence.
- Google-level latency parity — out of scope; the 2-sentence window + char budget exists precisely to keep added WASM input small.

### Open Questions
- None blocking. Two non-blocking notes recorded as follow-ups: (1) whether provisional translations should later become context-aware; (2) whether the context buffer should be reseeded from persisted transcripts after an app restart (currently specified: no — AC-CX-10).

## Dev Implementation
- **Root Cause / Design Approach:**
  - The pipeline was stateless across segments and `MtEngine.translate` is stateless per call by contract, so cross-sentence context travels **inside the MT input text**: `handleFinal` prepends the last `CONTEXT_WINDOW_MAX = 2` finalized source sentences (oldest-first, `\n`-delimited, 512-char budget in `src/mt/context.ts`) to segment N's text; the existing `translateWithTimings` already carries the whole block through each pivot hop (pass 1 sees the de context, pass 2 the en context) — pass counts unchanged (2 pivot / 1 direct).
  - `stripContextTranslation()` removes the carried context translation from the MT output before the `TRANSLATED` dispatch / `onTranslated` / latency marks; a malformed (merged-lines) output throws into the existing MT-failure banner path, never dispatching duplicated prose.
  - The minimal punctuation/casing pass (`finalizeText` in `src/asr/tinyasr.ts`) is applied to tinyasr `commit` (= FINAL) events only — first word capitalized, terminal punctuation appended, whitespace collapsed, no words touched; partials unchanged. It lives in the ASR mapping layer (where the run-on text originates) so the existing pipeline suites pass unchanged (AC-CX-12).
  - Lifecycle: context buffer cleared in `resetEphemeralState()` (stop / switchPair / dispose), retained on pause/resume, never reseeded from `initialCaptions`; the segment's source sentence enters the buffer at FINAL dispatch (MT failures never corrupt it); empty/whitespace-only finals neither enter the buffer nor trigger MT; still one `translateWithTimings` call per FINAL under the existing 30 s `withTimeout`.
- **Files Changed:**
  - `src/mt/context.ts` (new): `CONTEXT_WINDOW_MAX`/`CONTEXT_CHAR_BUDGET`/`CONTEXT_SENTENCE_DELIMITER`, `toSentenceLine`, `selectContextWithinBudget`, `buildContextAwareMtInput`, `stripContextTranslation`
  - `src/asr/pipeline.ts`: bounded `contextBuffer` + snapshot/push in `handleFinal`, strip before dispatch, lifecycle clearing, `contextSentences()` observability accessor
  - `src/asr/tinyasr.ts`: `finalizeText()` applied to FINAL events only
  - `tests/context-aware-translation.test.ts` (new, 21 tests), `tests/real-asr.test.ts` (1 expectation updated to the intended normalized final text: `'hallo welt'` → `'Hallo welt.'`)
- **Tests Added & Executed:** `tests/context-aware-translation.test.ts` covers AC-CX-1 (assembly, oldest-first, delimiter), AC-CX-2 (dispatch/caption/TTS/transcript/latency carry segment N only; malformed output → banner), AC-CX-3 (window eviction + char budget, never mid-word), AC-CX-4 (exactly 2 pivot passes with per-hop context / 1 direct pass), AC-CX-5 (normalization on finals, partials unchanged), AC-CX-6 (first-final byte-identical input), AC-CX-7 (switchPair clears + stale-guard drop), AC-CX-8 (hung MT → existing banner within timeout, one call), AC-CX-9 (onTranslated exactly once, caption window cap), AC-CX-10 (pause/resume retention, stop/dispose clearing, no reseed), AC-CX-11 (failed FINAL stays in context), plus helper unit tests. Full suite `npm test`: **387 passed (36 files)** — 366 pre-existing (incl. all AC-CX-12 suites) + 21 new; `npm run lint` and `npm run typecheck` clean. Note: mid-session an external checkout moved the repo to `main`; the two commits that landed there were fast-forwarded onto this feature branch and local `main` was restored to `origin/main` (no main-only commits remain).
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/43 (draft)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
