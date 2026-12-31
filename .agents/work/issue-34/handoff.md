# GitHub Issue #34 — Remove speaker identification entirely (no toggle, no caption labels)
- **Type:** Requirement
- **Issue:** #34 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/34)
- **Branch:** `feat/issue-34-remove-speaker-id`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (user decisions, already approved)
- Remove speaker identification COMPLETELY: no Identify-speakers button, no Speaker 1..4 caption labels, no diarization engine/wiring/persistence.
- Clean removal, no dead code; full suite green; no release-asset impact.
- Everything else stays (see issue body list).

## BA Specification
- **Status:** READY_FOR_DEV
- **Summary / Expected vs. Actual:**
  - **Expected (post-#34):** Speaker identification (issue #11 diarization) is completely removed from the product. No "Identify speakers" toggle in the UI, no `Speaker 1..4` badge on any caption, no diarization engine/wiring/persistence anywhere, and no orphaned dead code (types, constants, storage key). Captions, transcripts, TTS, model packs, and all other features are byte-for-byte unchanged in behavior.
  - **Actual (pre-#34):** Issue #11 diarization is wired end-to-end: `src/asr/diarization.ts` (pitch/energy/ZCR heuristics, `MAX_SPEAKERS`, `diarization.v1` persistence, `readDiarizationEnabled`/`writeDiarizationEnabled`), `AsrPipeline` (injectable `diarizer` + `createDiarizer` deps, `diarizationEnabled` gate, `speakerFor()`, `speakerLabels` map, `setDiarizationEnabled()`, `PARTIAL_LABEL_WINDOW_MS`), `AsrCallbacks` engine hints (`speakerId?` on `onPartial`/`onFinal`), `Caption.speakerId` in `src/shared/types.ts`, `PARTIAL`/`FINAL` reducer actions carrying `speakerId` in `src/session/sessionStore.ts`, the `<span class="speaker">Speaker N</span>` badge + `DiarizationToggle` component in `src/app/components.tsx`, the `diarizationOn` state + `<DiarizationToggle>` JSX + `readDiarizationEnabled`/`writeDiarizationEnabled` persistence in `src/app/App.tsx`, and three test files (`diarization.test.ts`, `pipeline-speakers.test.ts`, `speaker-labels-ui.test.tsx`).
  - **Critical scope boundary (verified):** the word "speaker" also names the **TTS speech speaker** (`createSpeaker`, `webSpeaker`, `neuralSpeaker`, `NeuralTtsSpeaker`, `createAdaptiveSpeaker` in `src/speech/*`, `App.tsx`) and the **per-pack VITS speaker pin** (`ModelPackDescriptor.speakerId`, issue #22/#30, currently read nowhere). Neither is diarization. Do NOT touch `src/speech/`, TTS voice selection/routing, or pack archive code — issue #30 already removed the per-speaker voice mapping and TTS receives no labels; this issue removes the caption-source labels and the heuristics engine only.
- **Acceptance Criteria:**

  **(a) UI: no Identify-speakers control or toggle state**
  - **Given** the app is booted on the ready screen (any pair, any phase),
    **When** the control panel renders,
    **Then** no "Identify speakers" button/toggle exists in the DOM (no `diarization-toggle` class, no `👥`/`👤` label, no `aria-label` starting with "Identify speakers"), the remaining controls (`SpeechToggle`, `SpeechRateSlider`, `LanguageSelector`, `NeuralVoiceOffer`, `DownloadConsent`, `StoragePanel`, `OfflineBanner`) are unchanged, and layout/flow of the speech toggle + rate slider are unaffected.
  - **Given** a previous session persisted `diarization.v1` in localStorage,
    **When** the app boots,
    **Then** no code reads or writes that key; the stale key is simply ignored (no crash, no migration, no UI surface) and no other key (`speech.v1`, `transcripts.v1`, model namespaces) is affected.

  **(b) Captions render WITHOUT speaker labels in all paths**
  - **Given** a live session produces captions,
    **When** partial, final, and unassigned/absent-label captions render,
    **Then** `CaptionsView` renders only source text, provisional translation, and final translation — no `Speaker N` badge in any path; partial styling, provisional replacement-in-place (issue #8), and translation rendering are unchanged.
  - **Given** a `Caption` object,
    **When** inspected,
    **Then** it carries no `speakerId` field at all (not `null` — the field is gone from the type).

  **(c) Pipeline has no diarization wiring**
  - **Given** `AsrPipeline`,
    **When** constructed/started/fed audio/switched pairs/disposed,
    **Then** `PipelineDeps` exposes no `diarizer`/`createDiarizer`, `handleAudioChunk` feeds ONLY the ASR engine (no observe call, no try/catch around diarization), no `speakerFor`/`speakerLabels`/`diarizationEnabled`/`setDiarizationEnabled`/`resetDiarizer`/`PARTIAL_LABEL_WINDOW_MS` symbols exist, and `PARTIAL`/`FINAL` dispatches carry no label. `bookkeepingSizes()` returns `{ provisional, finalizedSegments }` only.
  - **Given** `AsrCallbacks` (`src/asr/engine.ts`),
    **When** an engine emits `onPartial`/`onFinal`,
    **Then** the signatures have no trailing `speakerId?` hint parameter.

  **(d) Clean file/constant removal, no orphans**
  - **Given** the repository,
    **When** inspected,
    **Then** `src/asr/diarization.ts` is deleted; no reference remains to `createDiarizer`, `Diarizer`, `DiarizationStorage`, `DiarizerOptions`, `SegmentFeatures`, `estimatePitch`, `featureDistance`, `MAX_SPEAKERS`, `DIARIZATION_STORAGE_KEY`, `FRAME_SAMPLES`, `readDiarizationEnabled`, `writeDiarizationEnabled`, `SpeakerProfile`, or `diarization.v1` anywhere in `src/`, `tests/`, or `scripts/` (a `grep -rniE 'diariz'` over the repo, excluding `node_modules`/`dist`/`docs` history, returns only incidental prose at most — zero code references); `tsc` type-check and the full test suite pass.

  **(e) Caption/transcript schema simplified**
  - **Given** `Caption` (`src/shared/types.ts`),
    **When** read,
    **Then** `speakerId?: number | null` is removed (all other fields intact: `id`, `sourceText`, `translatedText`, `provisionalTranslation`, `isPartial`, `pair`, `generation`).
  - **Given** `src/session/sessionStore.ts`,
    **When** `PARTIAL`/`FINAL` actions are reduced,
    **Then** the action types carry no `speakerId`, and upsert logic (incl. `existing?.speakerId ?? null` merges) is gone; `RESTORE` and `capCaptionWindow` behavior are unchanged.
  - **Given** transcripts (`src/session/transcripts.ts`),
    **When** a finalized segment is saved or converted via `transcriptToCaption`,
    **Then** `StoredTranscript` is unchanged (it already has NO `speakerId` — persisted schema needs no migration) and `transcriptToCaption` no longer emits `speakerId: null`; #32 "clean refresh" transcript semantics untouched.
  - **Given** old persisted data,
    **When** any prior session/transcript JSON is present,
    **Then** nothing rejects or rewrites it (speaker labels were never persisted to transcripts, so there is no data-migration surface — verify no save path ever wrote `speakerId`).

  **(f) Non-regression invariants (explicitly preserved)**
  - **#16 (pair switch, AC-8/AC-16):** `SWITCH_PAIR` still clears captions, bumps generation, drops stale events, resets the engine; `pair-switch.test.ts` green.
  - **#13 (MT pipeline):** translation (incl. pivot), error visibility, latency marks unchanged; `pivot.test.ts`, `pivot-regression.test.ts`, `mt-*.test.ts` green.
  - **#19 (provisional/streaming translation):** throttle, dirty-flag supersede, final supersedence unchanged; `provisional-translation.test.ts` green.
  - **#24 (bounded caption window + transcripts):** `CAPTION_WINDOW_CAP` eviction, quota-safe save, storage-error banner unchanged; `session.test.ts` and related green.
  - **#26/#27/#28:** existing invariants green (model gate/installer/storage surfaces unchanged by this removal).
  - **#10/#18 (TTS + speech rate):** `createSpeaker`/adaptive/neural routing, rate slider without restart, persistence unchanged; `speech.test.ts`, `speech-rate.test.ts`, `speaker-voices.test.ts`, `neural-tts.test.ts` green.
  - **#30 (one voice per language; no label→TTS):** `onTranslated` TTS hook signature stays label-free; `pipeline-tts.test.ts`/`tts-pipeline.test.ts`/`speaker-voices.test.ts` (incl. "byte-identical synthesis parameters for all speakers") green.
  - **#32 (clean refresh):** transcript storage-only design, no production boot-restore read, `transcriptToCaption` test-only — unchanged; `packArchive.test.ts` (#30-header tolerance) green.
  - **Pipeline core:** `pipeline.test.ts` green after the `bookkeepingSizes()` shape update; `pipeline-initial-pair.test.ts`, `engine-selection.test.ts`, `latency.test.ts`, `watchdog.test.ts`, `app.boot.test.tsx` green.

  **(g) Test pruning + green suite**
  - **Given** the three speaker-ID test files,
    **When** the removal lands,
    **Then** `tests/diarization.test.ts` (21 cases) and `tests/pipeline-speakers.test.ts` (24 cases) are DELETED; `tests/speaker-labels-ui.test.tsx` is DELETED (its only live assertions — caption badges and `DiarizationToggle` — test removed UI; do not keep a hollowed file).
  - **Given** `tests/pipeline.test.ts` (lines ~129–142),
    **When** `bookkeepingSizes()` is asserted,
    **Then** the assertions are updated to the new `{ provisional, finalizedSegments }` shape (bounded-map invariants for those two maps remain).
  - **Given** the full suite (`vitest`),
    **When** run after pruning,
    **Then** every remaining test passes, `tsc` is clean, and the grep criterion in (d) holds.
- **Edge Cases & Non-Regression Scope:**
  - **Legacy `diarization.v1` localStorage key:** stale value left by prior versions must be inert — no read, no write, no error. Explicitly no cleanup/migration (out of scope).
  - **Mid-session toggle paths:** `setDiarizationEnabled` and the App toggle handler disappear entirely; there is no "enable mid-session" behavior left to preserve.
  - **Engine hints:** no production engine emits `speakerId`; removing the parameter changes no runtime behavior — only test fakes (`tests/pipeline-speakers.test.ts`, deleted) used it.
  - **TTS "speaker" false positives:** any grep for `speaker` will hit `src/speech/*` and `App.tsx` TTS symbols — these are correct and must remain; review them by reading, not by mechanical deletion.
  - **`ModelPackDescriptor.speakerId` (issue #22 pin):** dead field already orphaned by #30 (headers ignore it; nothing reads it). Distinct concept from diarization — see Open Questions.
  - **CSS:** `styles.css` has no `.speaker` or `.diarization-toggle` selector; only the line-70 comment ("next to the speech/diarization toggles") mentions diarization — update the comment wording.
  - **Comment hygiene:** remove/update issue-#11/#30 diarization comments in `pipeline.ts`, `engine.ts`, `components.tsx`, `App.tsx`, `tts.ts` (prose only; `tts.ts` code untouched).
- **Open Questions:**
  1. **`ModelPackDescriptor.speakerId` (issue #22 voice-pack pin, `src/shared/types.ts` ~lines 58–63):** it is a TTS-pack metadata field, not diarization, and is currently read by no code (already removed from pack headers by #30). Recommended: leave in place ("everything else stays"; #34 scope = speaker *identification*). Flag for the user only if they want it swept as related dead code.

  Blocking? **No.** Dev may proceed on the recommended interpretation; all other scope items are unambiguous per the Coordinator Notes.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Clean removal of the entire #11 diarization surface per the BA removal list: deleted `src/asr/diarization.ts` and its three test files; excised pipeline wiring (`diarizer`/`createDiarizer` deps, `diarizationEnabled` gate, `speakerFor`/`speakerLabels`, `setDiarizationEnabled`/`resetDiarizer`, `PARTIAL_LABEL_WINDOW_MS`, observe call, label-carrying dispatches); dropped the `speakerId?` hint from `AsrCallbacks.onPartial`/`onFinal`; removed `speakerId` from `PARTIAL`/`FINAL` reducer actions + merge logic; removed `Caption.speakerId` and `transcriptToCaption`'s `speakerId: null`; removed the `DiarizationToggle` component + Speaker badge + App state/JSX/persistence.
  - Open Question 1 resolved by Coordinator instruction (not the BA's "leave in place" default): the orphaned #22-era `ModelPackDescriptor.speakerId` field was also removed from `src/shared/types.ts` — grep-verified zero readers in `src/`. `tests/packArchive.test.ts`'s `speakerId` references are its own local #30-tolerance helpers (raw JSON headers), unaffected; suite still green.
  - Comment hygiene: updated diarization prose in `speechRate.ts`, `tts.ts`, `neural.ts`, `components.tsx` (SpeechRateSlider doc), `styles.css:70`; `src/speech/` code untouched (TTS "speaker" symbols are a different concept, per BA scope boundary).
  - One deviation-neutral adjustment: `handlePartial`/`handleFinal` kept their callback-mandated time params as `_timestampMs`/`_startMs`/`_endMs` (unused now that labels are gone); the now-unused `pruneMapOldest` helper was deleted.
- **Files Changed:**
  - Deleted: `src/asr/diarization.ts`, `tests/diarization.test.ts`, `tests/pipeline-speakers.test.ts`, `tests/speaker-labels-ui.test.tsx`.
  - Modified: `src/asr/pipeline.ts`, `src/asr/engine.ts`, `src/session/sessionStore.ts`, `src/session/transcripts.ts`, `src/shared/types.ts`, `src/app/App.tsx`, `src/app/components.tsx`, `src/app/styles.css`, `src/speech/speechRate.ts`, `src/speech/tts.ts`, `src/speech/neural.ts`, `tests/pipeline.test.ts` (bookkeepingSizes → `{ provisional, finalizedSegments }`), `tests/speaker-voices.test.ts` (one stale diarization comment).
- **Tests Added & Executed:** No new tests (pure removal; coverage of removed feature deleted with it). Full suite: **33 files / 353 tests passed** (was 36 files / 400 before pruning the 47 deleted diarization cases: diarization 21, pipeline-speakers 20, speaker-labels-ui 6). `tsc --noEmit` clean, `eslint .` clean, `vite build` green. AC-f non-regression suites all green: pair-switch(6), pivot(5), pivot-regression(8), mt-error-visibility(5), mt-real(11), provisional-translation(16), session(17), speech(23), speech-rate(15), speaker-voices(19), neural-tts(38), pipeline-tts(3), tts-pipeline(9), packArchive(8), pipeline(5), pipeline-initial-pair(4), engine-selection(10), latency(13), watchdog(22), app.boot(9). AC-d grep (`diariz`, all diarization symbols, `speakerFor`, `class="speaker"` badge) returns zero matches in `src/`, `tests/`, `scripts/`, `server/`.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/35 (DRAFT, "[#34] Remove speaker identification entirely", body opens with "Closes #34")

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**

## QA Verification
- **Verdict:** PASS (independent verification, loop 1 — ACs a–g all verified; diff is exactly the removal surface, −1363 lines)
- **AC Verification Notes:**

| AC | Result | Evidence (independently verified) |
|---|---|---|
| (a) No Identify-speakers UI / toggle state | PASS | `grep -c` over `components.tsx` + `App.tsx` for `DiarizationToggle\|diarization-toggle\|Identify speakers\|class="speaker"\|diarizationOn\|readDiarizationEnabled\|writeDiarizationEnabled` = **0 matches**. `DiarizationToggle` component (incl. the 👥/👤 button, aria-labels) deleted from `components.tsx`; `diarizationOn` state + JSX + persistence removed from `App.tsx`. `diarization.v1`: zero matches in src/tests — the stale key is inert by deletion (no read, no write, no migration), other keys untouched. Remaining controls (SpeechToggle, SpeechRateSlider, LanguageSelector, NeuralVoiceOffer, DownloadConsent, StoragePanel, OfflineBanner) unchanged. |
| (b) Captions without labels, all paths | PASS | `CaptionsView` renders ONLY sourceText + conditional provisional + conditional final translation — the `{c.speakerId != null && <span class="speaker">Speaker {c.speakerId}</span>}` badge is deleted; `Caption.speakerId` is gone from the TYPE (structural guarantee: a badge is compile-time impossible; `tsc` clean). PARTIAL/FINAL/unassigned paths all dispatch label-free (pipeline diff). **Observation (non-blocking):** the BA's own test plan (AC-g) deleted `speaker-labels-ui.test.tsx` — the only DOM-level caption-rendering file — without requiring a replacement, so the badge-absence guarantee is now structural (type + component + tsc) rather than DOM-asserted; suggest a small happy-dom "live caption renders without a .speaker span" assertion in a future UI-test touch. |
| (c) Pipeline diarization wiring gone | PASS | `PipelineDeps`: `diarizer`/`createDiarizer` removed; `handleAudioChunk` feeds ONLY `engine.feed` (observe call + try/catch gone); `speakerFor`/`speakerLabels`/`diarizationEnabled`/`setDiarizationEnabled`/`resetDiarizer`/`PARTIAL_LABEL_WINDOW_MS` all deleted; `PARTIAL`/`FINAL` dispatches carry no label; `bookkeepingSizes()` = `{ provisional, finalizedSegments }`; `AsrCallbacks.onPartial/onFinal` signatures have no trailing `speakerId?` (engine.ts). `start()`/`switchPair()`/`dispose()`/`resetProvisionalState()` diarization lines removed. |
| (d) Clean file/constant removal | PASS | `src/asr/diarization.ts` deleted (337 lines). QA grep (`-rniE`) over `src/ tests/ scripts/ server/` for ALL BA symbols (`diariz`, `createDiarizer`, `Diarizer`, `estimatePitch`, `featureDistance`, `MAX_SPEAKERS`, `DIARIZATION_STORAGE_KEY`, `FRAME_SAMPLES`, `readDiarizationEnabled`, `writeDiarizationEnabled`, `SpeakerProfile`, `speakerFor`, `speakerLabels`, `setDiarizationEnabled`, `diarizationEnabled`, `PARTIAL_LABEL_WINDOW`) = **zero matches** — not even incidental prose. |
| (e) Caption/transcript schema | PASS | `Caption` loses only `speakerId?`; all other fields intact. `sessionStore` `PARTIAL`/`FINAL` actions carry no `speakerId`; the `existing?.speakerId ?? null` merges are gone (FINAL's now-unneeded `existing` lookup removed too; upsert-by-id in `upsertCaption` unchanged — `RESTORE`/`capCaptionWindow` untouched). `transcriptToCaption` no longer emits `speakerId: null`. **`StoredTranscript` NEVER had `speakerId`** (verified on `main`: the only hit in `transcripts.ts` was `transcriptToCaption`'s null-emission) — persisted schema needs no migration, verified. |
| (f) Non-regression invariants | PASS | Full suite **353/353 (33 files)**. Spot-checked counts match Dev's list exactly: watchdog 22, neural-tts 38, session 17, speech 23, speaker-voices 19, pipeline 5, tts-queue 14, packArchive 8, app.boot 9; pair-switch/pivot/provisional/mt-*/engine-selection/latency green in the full run. #30 single-voice (label-free `onTranslated`, byte-identical synthesis params per speaker) and #32 clean-refresh (storage-only transcripts, `transcriptToCaption` test-only) untouched. `SWITCH_PAIR` still clears captions + bumps generation. `ModelPackDescriptor.speakerId` also removed per the coordinator's sweep instruction (BA Open Question 1 default overridden by user) — zero readers verified, `packArchive` header tolerance unaffected. |
| (g) Test pruning + green suite | PASS | `diarization.test.ts` (21), `pipeline-speakers.test.ts` (24), `speaker-labels-ui.test.tsx` (6) DELETED (47 cases; 400−47+0 = 353 ✓ recalc). `pipeline.test.ts` updated ONLY to the new `bookkeepingSizes()` shape (bounded-map invariants for `provisional`/`finalizedSegments` retained). tsc clean, suite green, grep holds. |

- **Dev deviations audited:**
  1. **Unused callback time params kept as `_timestampMs`/`_startMs`/`_endMs`:** ACCEPTABLE — the `AsrCallbacks` positional signature is unchanged (callers still pass the times; `handlePartial`/`handleFinal` just don't use them now that labels are gone). Zero behavioral impact; the `_` prefix is the correct lint-clean convention; re-adding a consumer later is a signature-local change.
  2. **`pruneMapOldest` deletion: SAFE** — verified its ONLY caller was the deleted `speakerLabels` pruning; the #24 `provisional` eviction is an inline loop (in-flight protection) and `finalizedSegments` uses the retained `pruneSetOldest`. Zero remaining references.
  3. **`pipeline.test.ts` `bookkeepingSizes` shape:** updated exactly as the BA specified (`{ provisional, finalizedSegments }`; `speakerLabels` assertion dropped; bounded-map invariants kept).
  4. **`ModelPackDescriptor.speakerId` sweep:** beyond the BA's "leave in place" default but explicitly coordinator-instructed per the handoff; verified zero readers — dead-code removal, no behavior surface.
  5. Comment hygiene (`styles.css:70`, `speechRate.ts`, `tts.ts`, `neural.ts`, `components.tsx`): prose-only, verified no code changes in `src/speech/` beyond comments.
- **Regression Suite Status:** `npm test` **353/353 passed (33 files)** · `npm run lint` ✓ · `tsc --noEmit` ✓ · `vite build` ✓ (13.6 s).
- **Repo/release state:** PR #35 still **draft** (OPEN, base main) · `origin/main` = `745d133` (PR #33 merged; no #34 commits) · all other branches untouched (`b6f2b25`/`8b4b620`/`c2b318d`/`463b0b5`/`7231618`/`8f9b2b7`) · release `models-v1`: 10 assets, unchanged (no upload/deletion).
- **Failure Details (if FAIL):** none.
