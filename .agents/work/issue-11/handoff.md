# GitHub Issue #11 — Distinct TTS voice per speaker in multi-person conversations
- **Type:** Requirement
- **Issue:** #11 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/11)
- **Branch:** `feat/issue-11-per-speaker-voices`
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
- **QA Retry Count:** 1 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: in a multi-person conversation captured by ONE shared microphone, each speaker's finalized translated caption is spoken aloud with a distinct voice; captions display a speaker label (Speaker 1/2/3…) derived from on-device diarization of the single captured stream.
  - Actual: all captions are spoken with one voice per target locale; the `Caption` type (src/shared/types.ts) and the ASR callbacks (`onPartial`/`onFinal`, src/asr/engine.ts) carry no speaker identity at all.

- **Grounding in current architecture (facts, not design):**
  - One mic: `MicCapture` opens a single mono 16 kHz `getUserMedia` stream; `PcmChunk`s flow to exactly one `AsrEngine` via `AsrPipeline.handleAudioChunk` (src/audio/capture.ts, src/asr/pipeline.ts). There are no per-person streams; diarization must run on this one stream (or on the engine's finalized segments).
  - TTS: `createSpeaker` (src/speech/tts.ts) picks one best voice per target locale (`TARGET_LOCALES`: de-DE/en-US/vi-VN), rate 1.15 (`SPEAK_RATE`), dedupes by segment id, persists the toggle under `speech.v1`, excludes network voices (`localService === false`, AC-TTS-5).
  - Neural TTS: `NeuralTtsSpeaker` + `createAdaptiveSpeaker` (src/speech/neural.ts) route per-speak to a Piper voice from pack `tts-<lang>` (src/models/packIds.ts) or fall back to Web Speech; the worker loads ONE voice per language (`workerLang`).
  - Model policy: `planModelsForPair` (src/app/modelGate.ts) is the ask-before-download gate (issue #10, AC-DL-1..6); `tts-<lang>` packs are deliberately NOT in `requiredPackIds` (AC-NTTS-5: session start never blocks on TTS packs). `ModelPackDescriptor.kind` is currently `'asr' | 'mt' | 'tts'` (src/shared/types.ts).
  - Session: pure reducer `reduceSession` (src/session/sessionStore.ts); `Caption` has no speaker field; `App.tsx` calls `speaker.speakFinalized(segmentId, translatedText, parsePair(pair).to)` from `onTranslated` (finalized + translated only).

- **Assumed defaults (BA decisions; confirm — see Open Questions):**
  - D1: Diarization is a persisted, user-toggleable setting (default ON), separate `diarization.v1` storage key, mirroring the `speech.v1` pattern.
  - D2: Maximum distinct speakers = 4 per session; beyond that, additional audio merges into the nearest/oldest speaker (labels stay Speaker 1–4).
  - D3: A diarization model pack (if the chosen approach needs one) is NOT in `requiredPackIds`; missing pack → feature silently degraded (no labels, single voice), never blocks session start, and any download goes through the issue #10 consent flow.

- **Acceptance Criteria:**

  Part 1 — Speaker diarization & caption labels:
  - [ ] AC-1: Given a recording session on the single shared microphone, When the ASR engine finalizes a segment, Then the caption for that segment carries a stable speaker identity (`speakerId`, rendered as "Speaker N") assigned by on-device diarization from the one captured PCM stream — no second `getUserMedia` call is made.
  - [ ] AC-2: Given diarization is enabled and a speaker is detected, When a caption (partial or final) renders, Then it displays the speaker label ("Speaker 1", "Speaker 2", …) alongside the source text.
  - [ ] AC-3: Given the same speaker talks in multiple segments of one session, When those captions render, Then they all carry the same speaker label (labels are consistent within a session; mapping may re-start after Stop/Start or pair switch).
  - [ ] AC-4: Given the diarization toggle is turned OFF, When a session runs, Then captions render exactly as today (no speaker labels) and TTS behaves as a single voice — observable behavior identical to current.
  - [ ] AC-5: Given a diarization model pack is required and not installed, When a session starts, Then the session still starts (pack is NOT added to `requiredPackIds`, mirroring AC-NTTS-5), captions render without labels, and IF the pack is offered for download it goes through the issue #10 consent banner (plan → consent → progress) — never a background download.
  - [ ] AC-6: Given diarization runs on-device, When any session phase is active, Then zero network calls are made by diarization after its pack (if any) is installed; diarization fails gracefully (no labels, actionable error per AC-15 taxonomy) instead of crashing captions.

  Part 2 — Per-speaker voices for spoken translations:
  - [ ] AC-7: Given ≥2 speakers are labeled and ≥2 distinct LOCAL system voices exist for the target locale (de-DE/en-US/vi-VN), When each speaker's finalized translation is spoken via Web Speech, Then each speaker is spoken with a different installed voice (`localService !== false` only — zero-cloud AC-TTS-5 unchanged).
  - [ ] AC-8: Given ≥2 speakers and multiple Piper voice models for the target language are installed, When each speaker's finalized translation is spoken via the neural path, Then each speaker is synthesized with a different Piper voice model, and every speak still performs zero network calls (bytes only from the SHA-verified ModelStore cache, AC-NTTS-1).
  - [ ] AC-9: Given ≥2 speakers but only ONE usable voice exists for the locale (one system voice, or one neural model), When translations are spoken, Then speakers after the first are distinguished by distinct pitch/rate offsets (Web Speech `pitch`; neural: per-speaker `length_scale`/rate), all within an intelligible bounded range, with Speaker 1 kept at baseline (rate 1.15 for Web Speech, `length_scale = 1/1.15` for neural).
  - [ ] AC-10: Given a speaker→voice assignment has been made, When that speaker speaks again in the same session, Then the same voice/pitch assignment is used (stable mapping; never re-shuffled per utterance).
  - [ ] AC-11: Given the per-speaker voice feature, When any voice selection happens, Then no network (server-backed) voice is ever used and no network request is made — the AC-TTS-5 local-voice exclusion applies per-speaker, not just globally.

  Non-regression scope (must all hold with the feature ON):
  - [ ] AC-12: Given per-speaker voices are active, When a finalized translated segment arrives, Then it is still spoken at most once (dedupe by segment id, AC-TTS-2) and partials never reach TTS (`onTranslated` fires only on final TRANSLATED).
  - [ ] AC-13: Given speech is playing or synthesizing, When Stop / Pause / backgrounding / pair switch occurs, Then all speech is cancelled instantly for every speaker's voice path (AC-TTS-4 / AC-NTTS-4: audio sink stopped, in-flight synthesis aborted), the speaker→voice mapping is reset on pair switch, and the persisted speech toggle (`speech.v1`) semantics are unchanged (AC-TTS-1, still opt-in, default OFF).
  - [ ] AC-14: Given per-speaker voices, When Speaker 1 (or the only speaker) is spoken, Then baseline voice + rate 1.15 (Web Speech) / `length_scale = 1/1.15` (neural) are used — the issue #8 rate feel is unchanged (AC-PT-6 / AC-NTTS-6).
  - [ ] AC-15: Given a session with per-speaker captions, When partial hypotheses stream in, Then partial captions still render dimmed/italic in real time with throttled provisional translations (issue #8 AC-PT-1..4); speaker labeling must not delay, drop, or overwrite any partial/provisional/final translation path, and stale-generation/pair events are still dropped (AC-8 gating).
  - [ ] AC-16: Given the supported language set, When a voice is selected per speaker, Then only the pair's target locale (de-DE/en-US/vi-VN for `Lang` = de/en/vi) is used and the language-pair gate + AC-8 hot-switch semantics behave exactly as today (speaker labels of the old pair never leak into the new pair's captions).
  - [ ] AC-17: Given a single-speaker conversation, When captions render and speech plays, Then behavior is unchanged except for the added "Speaker 1" label: one voice, no pitch/rate offsets applied to the first speaker.

- **Edge Cases & Non-Regression Scope:**
  - One speaker detected → identical to today plus the label (AC-17).
  - More speakers than available voices → wrap with distinct pitch/rate offsets (AC-9); more than the max distinct speakers (default 4, D2) → merged, no crash, labels stay in range.
  - Async voice loading (Chrome `voiceschanged`): per-speaker voice choice must be re-evaluated on every speak (existing re-pick semantics), never latched from an empty list; the AC-TTS-6 no-voice hint stays once-per-language, not once-per-speaker.
  - Speaker change mid-segment: one segment carries exactly one (dominant) speaker label — a segment is never split by diarization.
  - Overlapping speech: diarization still outputs exactly one label per segment; no correctness guarantee, but output must remain a valid label.
  - Corrupt diarization pack → evicted via the failed SHA-256 load, feature degrades to no-labels, actionable AC-15 error; a retry self-heals (same pattern as QA D1 in `planModelsForPair`).
  - Neural path: worker currently loads ONE voice per language — per-speaker neural voices must not break the epoch/queue policy (latest-wins, cancel = true abort) or the failed-utterance fallback to Web Speech.
  - Storage: any new persisted state uses its own namespace (`diarization.v1`), never the transcript or model-cache keys.
  - Non-regression invariants explicitly covered: AC-TTS-1..6, AC-NTTS-1..6, AC-PT-1..6, AC-8, AC-14/15, AC-16, issue #10 consent flow (AC-DL-1..6).

- **Open Questions (non-blocking — defaults D1–D3 assumed above; coordinator may confirm with the human):**
  1. Should diarization default ON or OFF? (D1 assumes ON, persisted, toggleable.)
  2. Maximum number of distinct speakers — is 4 acceptable? (D2.)
  3. Preferred diarization approach: an on-device model pack (new manifest kind, consent-gated per AC-5) vs. signal-heuristics without a pack — affects whether a diarization model pack exists at all.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Diarization = signal heuristics on the single captured mono 16 kHz PCM stream (no model pack, no consent flow, nothing added to `requiredPackIds` — AC-5 vacuous): NEW `src/asr/diarization.ts` — 64 ms frames, autocorrelation F0 (60–400 Hz, confidence-gated) + RMS energy, log-scale matching against at most `MAX_SPEAKERS = 4` running centroids; overflow merges into the closest existing label (D2). Deterministic, pure TS, injectable like every other seam. Toggle persisted under `diarization.v1`, default ON (D1), read/write helpers included.
  - Pipeline wiring: `AsrPipeline` takes an injectable `diarizer` dep that observes the SAME `PcmChunk`s the ASR engine feeds on (no second `getUserMedia`, AC-1). Each segment gets exactly ONE label (assigned at the first partial via a 400 ms look-back window, cached per segment id, reused through FINAL — one dominant label per segment). Engine-provided `speakerId` (extended `AsrCallbacks`, optional) is the fallback when no diarizer is injected. Diarizer throws degrade to unlabeled captions (AC-6); labels + evidence reset on `start()`/`switchPair()`; `setDiarizationEnabled(false)` stops labels mid-session. `onTranslated` now passes `speakerId` to TTS.
  - Data path: `Caption.speakerId` + PARTIAL/FINAL session actions; reducer preserves labels across partial→final→translated upserts (null never erases). `CaptionsView` renders "Speaker N" on partial AND final lines; new accessible `DiarizationToggle` (mirrors `SpeechToggle`).
  - Web Speech mapping (`tts.ts`): per-speak mapping over the ranked list of eligible LOCAL voices (`localService !== false` only — AC-11). ≥2 voices → distinct voice per speaker (AC-7); 1 voice → bounded pitch offsets `PER_SPEAKER_PITCH` = [1.0, 1.25, 0.85, 1.4] (AC-9); Speaker 1 always baseline (best voice, rate 1.15, no offset — AC-14/AC-17). Mapping is a pure function of (speakerId, current voice list), re-evaluated every speak → stable (AC-10), never latched from an empty list, resets naturally on pair switch (AC-13/AC-16).
  - Neural mapping (`neural.ts` + `neural.worker.ts`): per-language installed variant count (pack ids `tts-<lang>`, `tts-<lang>-2`, … via `neuralTtsPackId(lang, variant)`); ≥2 models → distinct Piper model per speaker (AC-8); 1 model → per-synth `length_scale` offsets `PER_SPEAKER_LENGTH_SCALE` = [1.0, 1.3, 0.8, 1.5] applied via a new worker `synth.lengthScale` field; Speaker 1 at `length_scale = 1/1.15` (AC-14). Epoch/latest-wins/cancel policy and the Web Speech fallback untouched; zero network on every speak path.

  **QA loop 1 rework (3 defects fixed, commit 4ff0c1a):**
  - D1 (AC-4 HIGH): `setDiarizationEnabled(false)` only cleared state — the pipeline kept consulting `observe()`/`assign()`, so labels resumed immediately (QA repro with the real diarizer: s2 still got `speakerId=1`). Fix: `diarizationEnabled` master gate in `AsrPipeline` (initialized from the injected diarizer) hard-gates `handleAudioChunk`'s observe call AND `speakerFor` (engine-provided hints gated too). The old test was vacuous (fixed-queue fake); replaced with a real-diarizer mid-session OFF repro + a fake-based gate proof (no `observe()`/`assign()` calls after OFF).
  - D2 (AC-14): the worker's per-synth `length_scale` override mutates `voice[0].inference` persistently while `voicePlan` omitted `lengthScale` for Speaker 1 — Speaker 1 inherited the previous speaker's offset (1.1304; wrap case 0.6957 instead of baseline 0.8696). Fix: `voicePlan` now ALWAYS returns an absolute `lengthScale` (Speaker 1 / no label = base `1/SPEAK_RATE`), and the worker additionally restores the loaded config's `length_scale` when a synth omits the override (defence in depth). Regression tests: Speaker-2→Speaker-1 sequencing (single model), wrap case, and a worker-faithful fake that models the persistent mutation.
  - D3 (minor): enabling diarization mid-session on a session started OFF was a no-op (`diarizer: null` at creation; `if (on) return`). Fix: new `PipelineDeps.createDiarizer` factory — `setDiarizationEnabled(true)` lazily attaches a fresh diarizer; `App.tsx` passes the factory; toggle comment corrected. Test: session started OFF → `setDiarizationEnabled(true)` → labels flow (audio must be fed after enabling).

  **Follow-up (issue #13, same branch):** the neural speak path gained a bounded FIFO queue (cap 3) replacing the cap-1 latest-wins slot, and the per-speaker variant engine moved to a bounded per-(lang, variant) worker cache with LRU eviction — the AC-8 per-speaker voice semantics above are unchanged, only the queue/cache mechanics; see the issue-13 handoff for details.
- **Files Changed:** src/asr/diarization.ts (NEW), src/asr/pipeline.ts, src/asr/engine.ts, src/session/sessionStore.ts, src/shared/types.ts, src/app/components.tsx, src/app/App.tsx, src/speech/tts.ts, src/speech/neural.ts, src/speech/neural.worker.ts, src/models/packIds.ts
- **Tests Added & Executed:** tests/diarization.test.ts (19: pitch/F0, clustering, stability, max-4 overflow merge, chunk-size tolerance, reset, persistence D1), tests/pipeline-speakers.test.ts (20 after QA loop 1: adds real-diarizer mid-session OFF repro, observe/assign gate proof, engine-hint gating, mid-session enable via factory; single-stream observation, partial+final labels, one-label-per-segment, diarizer-throw degradation, stale-event gating, pair-switch reset, REAL-diarizer end-to-end over 120/220 Hz synthetic speakers, AC-5 pack-gate assertion, reducer data path), tests/speaker-voices.test.ts (25 after QA loop 1: adds Speaker-1-baseline-after-offset regressions — single model, wrap case, worker-faithful mutation-modeling fake; multi-voice mapping, stability, wrap-with-pitch, single-voice fallback, zero-cloud per speaker, dedupe/reset, async voice list, neural variants, facade pass-through), tests/speaker-labels-ui.test.tsx (6: label rendering on partial/final/absent, toggle a11y). Full suite after rework: **npm test 288 passed (30 files)**; npm run lint clean; npm run typecheck clean; npm run build ok.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (draft → main)

## QA Verification
*(QA loop 2 — rework commits 4ff0c1a + ffa0f49 re-verified; loop-1 record kept at the bottom.)*

- **Verdict:** PASS (all 3 loop-1 defects fixed and independently re-verified with REAL implementations; full gates green; no regressions found)
- **AC Verification Notes:**
  - **AC-1 PASS (structural, acceptable):** diarization observes the SAME `PcmChunk`s in `AsrPipeline.handleAudioChunk`; exactly one `getUserMedia` call site in src/ (src/audio/capture.ts:36, pre-existing). Label *accuracy* of heuristics remains structurally unverifiable — acceptable for the human-confirmed heuristic design.
  - **AC-2 PASS:** "Speaker N" rendered on partial AND final lines (src/app/components.tsx:14-15); UI tests cover partial/final/absent.
  - **AC-3 PASS:** one cached label per segment (pipeline.ts `speakerFor`), reused partial→FINAL; profiles persist across segments; reset on `start()`/`switchPair()`. Fix did not touch this path (re-verified in code + suite).
  - **AC-4 PASS (Defect 1 FIXED):** new master gate `diarizationEnabled` (pipeline.ts:145-152) — when OFF, `handleAudioChunk` no longer calls `observe()` (pipeline.ts:204-206) and `speakerFor` returns null before any consultation (pipeline.ts:227-229). QA re-ran the loop-1 REAL-diarizer repro: s2 after OFF = **null** (was 1) and **zero observe() calls after OFF**. Replacement tests are NOT vacuous: real-`createDiarizer()` tone-based test + fake-gate proof asserting `observed` frozen and `assigned` empty after OFF (tests/pipeline-speakers.test.ts:171-214).
  - **AC-5 PASS (vacuous, acceptable):** no diarization pack; `requiredPackIds` untouched; no download offer (re-checked on new head).
  - **AC-6 PASS:** pure on-device, no network; throw degradation intact (broken-diarizer test still passes).
  - **AC-7 PASS:** distinct local voices when ≥2 eligible (tts.ts unchanged this loop); ranking preserves the pre-#11 head-of-list pick.
  - **AC-8 PASS:** neural variants via `variantCounts`, ModelStore-backed `loadVoice`, zero-network (fetch-spy test). Dev's new worker-faithful fake now models the persistent inference mutation — the loop-1 caveat is addressed.
  - **AC-9 PASS:** Web Speech pitch bounded [0.85, 1.4], Speaker 1 exempt; neural length_scale offsets bounded [0.8, 1.5], now always absolute.
  - **AC-10 PASS:** mapping still a pure function of (speakerId, current voice list) evaluated every speak; neural `variantCounts` fixed per session.
  - **AC-11 PASS:** `localService !== false` eligibility applies per-speaker; no network voice reachable.
  - **AC-12 PASS (no regression from fixes):** dedupe by segment id unchanged in both TTS paths; `onTranslated` still final-TRANSLATED only; neural dedupe test re-passes.
  - **AC-13 PASS (no regression from fixes):** Web Speech cancel unchanged (tts.ts untouched); neural epoch/latest-wins/cancel untouched (fix only changed the lengthScale payload, not the queue/epoch logic); `speech.v1` semantics unchanged; labels cleared on switchPair/dispose.
  - **AC-14 PASS (Defect 2 FIXED):** `voicePlan` now ALWAYS returns an absolute `lengthScale` — Speaker 1/no-label gets exactly `1/SPEAK_RATE` (neural.ts:286-299); synth message always carries it (neural.ts:319-325). Worker defence-in-depth: `baseLengthScale` captured at load; absent/invalid override RESTORES the base instead of leaving a stale mutation (neural.worker.ts:43-49, 94, 102-113). QA repro (worker-faithful fake) re-run: single-model Speaker-1-after-Speaker-2 = **0.8696** (was 1.1304); wrap case Speaker-1-after-Speaker-3 = **0.8696** (was 0.6957). ✅
  - **AC-15 PASS:** partial/provisional throttling, gating, rendering unchanged.
  - **AC-16 PASS:** locales + pair-switch label reset unchanged.
  - **AC-17 PASS:** single speaker = baseline voice/rate + "Speaker 1" label only.
  - **Defect 3 FIXED:** `setDiarizationEnabled(true)` now attaches a fresh diarizer via the new `createDiarizer` factory dep (pipeline.ts:418-426; App.tsx:307 injects `() => createDiarizer()`). QA repro: session started OFF → enable mid-session → next final labeled Speaker 1 (was null in loop 1); factory invoked exactly once; toggle OFF→ON→OFF cycles reset evidence each time. App.tsx comment now matches actual behavior.
  - **Loop-1 caveat closure:** AC-8 fake-based testing now accompanied by a worker-faithful fake (models the mutation) + the worker-side restore defence — acceptable.
- **Regression Suite Status:** `npm test` **288 passed (30 files)** — matches dev's claim (281 + 7 net-new/updated loop-2 tests). Tests diff vs main remains **purely additive: +1195/−0, no deletions** — no pre-existing test weakened or deleted (loop-2 edits only touch tests new in this PR). `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0 (tsc + vite, 11.3 s). Neighboring-behavior spot-checks green: AC-3 stability/reset, AC-10/AC-13 mapping + reset + cancel, AC-12 dedupe, AC-16 locales, consent gates. PR left draft; no merge, no ready-mark.
- **Failure Details (if FAIL):** none — no open defects.

---

<details><summary>QA loop 1 record (historical — all 3 defects fixed in 4ff0c1a)</summary>

- **Verdict:** FAIL (3 defects)
- **Defect 1 (AC-4, HIGH):** toggle OFF mid-session kept labeling — no gate existed; loop-1 test was vacuous (fake ran out of labels). **FIXED:** master gate `diarizationEnabled` + real-diarizer test + zero-observe/assign gate proof.
- **Defect 2 (AC-14, MEDIUM-HIGH):** neural worker's persistent `voice[0].inference` mutation (neural.worker.ts:96-97 old) let Speaker 1 inherit the previous speaker's length_scale (repro: 1.1304 / wrap 0.6957 vs baseline 0.8696). **FIXED:** absolute lengthScale on every synth + worker base restore.
- **Defect 3 (minor):** enabling diarization mid-session (started OFF) never activated labels (`if (on) return;` no-op). **FIXED:** `createDiarizer` factory dep attached lazily in `setDiarizationEnabled(true)`.

</details>
