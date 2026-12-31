# GitHub Issue #18 — User-adjustable speech rate control (slider)
- **Type:** Requirement
- **Issue:** #18 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/18)
- **Branch:** `feat/issue-18-speech-rate-slider` (delivered as additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` — PR body will gain `Closes #18`)
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: the user can adjust spoken-translation speed with a UI slider (~1.0x-2.0x), persisted like the other speech settings, applied live to both TTS paths (Web Speech `utterance.rate` and neural `length_scale = 1/rate`) on the next speak — with per-speaker distinctness preserved relative to the user's base rate.
  - Actual: the rate is the fixed constant `SPEAK_RATE = 1.15` (Web Speech `u.rate`, src/speech/tts.ts) and `length_scale = 1/SPEAK_RATE` (neural, src/speech/neural.ts `voicePlan` + `loadVoice`); the human finds output too slow and wants a control, not a bump.

- **All SPEAK_RATE touchpoints found (ACs must cover them):**
  - `src/speech/tts.ts`: `SPEAK_RATE = 1.15` export; `defaultUtterance` sets `u.rate = SPEAK_RATE`; per-speaker `pitch = speakerPitchFactor(...)` (pitch is independent of rate — unchanged).
  - `src/speech/neural.ts`: `NeuralTtsDeps.lengthScale` (default `1/SPEAK_RATE`), `voicePlan()` base = `deps.lengthScale ?? 1/SPEAK_RATE` multiplied by `PER_SPEAKER_LENGTH_SCALE[sid]`, `createNeuralTtsSpeaker` → `loadVoice` config `length_scale = options.lengthScale ?? 1/SPEAK_RATE`.
  - `App.tsx`: creates both speakers without any rate override today; will own the slider + persistence and forward changes.
  - Tests asserting the constants: `speech.test.ts`, `speaker-voices.test.ts`, `neural-tts.test.ts`, `tts-queue.test.ts`, `variant-routing.test.ts`, `variant-offer-flow.test.ts` (they stay valid at the default rate).

- **BA decisions (recommend defaults; human-confirmed direction respected):**
  - **Range/step/default:** 1.0x-2.0x, step 0.05, default 1.15 (the current feel — confirmed default). Range floor 1.0 per the human's direction (they want faster; slower-than-default speech reintroduces the complaint and would break the "rate > 1" feel); clamping of persisted/out-of-range values into [1.0, 2.0] with fallback to the default on garbage. (A lower bound below 1.0 listed as a non-blocking open question.)
  - **Persistence:** dedicated key `speech-rate.v1` (same dedicated-namespace pattern as `speech.v1` and `diarization.v1`; never inside transcripts/model-cache namespaces), read/write helpers with try/catch session-only fallback mirroring `read/writeDiarizationEnabled`. Stored as a plain decimal string.
  - **Baseline redefinition (migration of #11 AC-14):** the fixed 1.15 baseline becomes "the user's base rate R (default 1.15)". Speaker 1 = exactly R (Web Speech `rate = R`, no pitch offset; neural `length_scale = 1/R`, variant 0). The bounded per-speaker factors (`PER_SPEAKER_LENGTH_SCALE`, `PER_SPEAKER_PITCH`) remain RELATIVE multipliers of R. `SPEAK_RATE` survives only as the DEFAULT value of R (renamed/kept as `DEFAULT_SPEAK_RATE` or kept as-is with doc note) so existing tests asserting the default stay valid.
  - **Application policy: next speak only.** Rate is resolved at speak/synthesis time from the current setting: the next utterance handed to either engine after a slider change uses the new rate; utterances already handed to the synthesizer (Web Speech queue / active neural synth+playback) keep their rate — no cancel, no restart, no mutation of in-flight audio. Queued (#13) but not-yet-started neural lines pick up the new rate at synthesis time; Web Speech utterances already handed to the browser keep their fixed rate (the only sane semantics without cancel/re-speak).

- **Acceptance Criteria:**
  - [ ] AC-1 (UI): Given the session screen, Then a speed slider renders next to the speech/diarization toggles (same row), labeled with the current value (e.g. "1.2x"), range 1.0-2.0, step 0.05, default 1.15; it is disabled when speech is OFF and enabled when ON.
  - [ ] AC-2 (persistence): Changing the slider persists the value under the dedicated key `speech.v1`-style namespace `speech-rate.v1` (never transcripts/model keys); a fresh page load restores it; an invalid/out-of-range/garbled stored value is clamped or falls back to 1.15 without crashing (try/catch, session-only fallback when storage is unavailable, mirroring the diarization toggle).
  - [ ] AC-3 (Web Speech application, live): Given speech ON and rate R set by the slider, When a finalized translation is spoken after the change, `utterance.rate === R` exactly (Speaker 1 or no-speaker), without restart, reload, or cancellation of in-flight audio; the next utterance after another slider change uses the new value.
  - [ ] AC-4 (neural application, live): Given the neural path, When a line synthesizes after a slider change to R, the synth request carries absolute `length_scale = 1/R` for Speaker 1 (and `1/R × PER_SPEAKER_LENGTH_SCALE[sid]` for wrapped/single-model speakers), per-synth absolute semantics preserved (#11/QA-Defect-2: no offset sticks); the change never reloads the worker or model (#13 cache untouched).
  - [ ] AC-5 (per-speaker offsets stay relative; MIGRATION of #11 AC-14): the #11 AC-14 fixed baseline "rate 1.15 / length_scale 1/1.15" is redefined as "the user's base rate R (default 1.15)": Speaker 1 = exactly R / 1-R; all per-speaker pitch/length-scale factors remain RELATIVE multipliers of R; with the slider at the default 1.15 behavior is byte-identical to pre-#18.
  - [ ] AC-6 (in-flight stability / next-speak policy): When the slider changes while speech is active or queued, in-progress synthesis/playback and already-handed Web Speech utterances keep their original rate (no cancel, no restart, no mid-utterance mutation); only utterances started after the change use the new rate.
  - [ ] AC-7 (interplay with #16 guard): The rate setting does not interact with the phoneme-ID guard (it only scales length_scale/rate); guard drop/reject behavior and error taxonomy are identical at any rate.
  - [ ] AC-8 (#13 untouched): The bounded FIFO queue, cap-3 overflow, dedupe-at-synth-start, per-variant worker cache, epoch/cancel semantics all behave exactly as fixed in #13 with the slider at any value.
  - [ ] AC-9 (cancel/pair-switch unchanged): Stop/pause/backgrounding/pair-switch cancel speech and reset state exactly as before; the rate setting survives pair switches and sessions (it is a user preference, not session state).
  - [ ] AC-10 (zero-cloud + consent): The rate feature adds no network access, no packs, no consent prompts; it composes with #14/#15/#17 offer gating unchanged.
  - [ ] AC-11 (tests): Existing tests asserting `SPEAK_RATE` / `1/SPEAK_RATE` keep passing at the default rate; new headless tests cover: persistence round-trip + clamping, Web Speech rate = R, neural absolute `length_scale = 1/R` per speaker (relative multipliers preserved), live next-speak application, and in-flight stability — all on the existing injectable seams; full suite (~325+) green.

- **Edge Cases & Non-Regression Scope:**
  - Slider at extremes: 2.0x must remain intelligible (neural length_scale 0.5 is within Piper's usable range; Web Speech rate 2.0 is valid); floor 1.0 prevents over-slow speech.
  - Storage unavailable / corrupted value: session-only fallback + clamp, never a crash (pattern of `readDiarizationEnabled`).
  - Slider changed mid-queue burst: already-started audio keeps its rate (AC-6); no dedupe or ordering impact.
  - Speaker > 1 wrapping with non-default R: factors multiply the user base, still bounded and intelligible.
  - Web Speech pitch offsets are independent of rate (pitch ≠ rate) — unchanged.
- Non-regression scope: #11 (mapping/baseline-as-migrated, labels, toggles), #13 (queue/cache/cancel), #15/#17 offer flow, #16 guard, issue #10 consent, zero-cloud, existing ~325 tests.

- **Open Questions (non-blocking; recommended defaults stated):**
  1. Lower bound below 1.0x (slower speech): recommended default NO — keep 1.0x floor per the human's stated direction (they want faster); adding a slower range later is a trivial range change.
  2. Step granularity 0.05 vs 0.1: recommended 0.05 (smooth feel, 21 stops); not a business rule.
## Dev Implementation
- **Root Cause / Design Approach:**
  - Rate plumbing via live getters on the existing injectable seams (no interface breaks, zero changes to existing call sites/tests):
    - Web Speech (`src/speech/tts.ts`): new `SpeakerOptions.getRate?: () => number`; `speakFinalized` sets `utterance.rate = getRate() ?? SPEAK_RATE` on EVERY speak — Speaker 1 / no-label = exactly R (AC-3/AC-5), in-flight utterances already handed to the synthesizer are untouched (next-speak-only, AC-6); pitch offsets stay independent of the rate.
    - Neural (`src/speech/neural.ts`): `NeuralTtsDeps.lengthScale` / `NeuralTtsOptions.lengthScale` now accept `number | (() => number)`; a new `resolveBaseLengthScale` re-resolves the ABSOLUTE base (1/R) per synthesis in `voicePlan` (per-speaker multipliers remain relative multipliers of it) and per voice load. The per-synth absolute override (#11/QA-Defect-2) is unchanged, so a rate change requires NO worker/model reload (#13 cache untouched, AC-4/AC-6/AC-8); #16 guard and cancel/epoch semantics untouched (AC-7/AC-9).
  - Ownership + persistence: App owns the slider state (`speech-rate.v1` via the new `src/speech/speechRate.ts` helpers mirroring `read/writeDiarizationEnabled`: dedicated key, try/catch, clamp into [1.0, 2.0], garbage → default 1.15) and forwards the live value to both speakers through refs. `SPEAK_RATE` survives as `DEFAULT_SPEAK_RATE`'s value — baseline redefinition (AC-5): the #11 AC-14 fixed "1.15" becomes "the user's base rate R (default 1.15)", byte-identical at the default.
- **Files Changed:**
  - `src/speech/speechRate.ts` (new): constants (min 1.0 / max 2.0 / step 0.05 / default 1.15), `clampSpeechRate`, `readSpeechRate`, `writeSpeechRate`, `formatSpeechRate`.
  - `src/speech/tts.ts`: `SpeakerOptions.getRate` + per-speak `utterance.rate` application.
  - `src/speech/neural.ts`: `lengthScale` accepts a live getter; per-synth/per-load resolution.
  - `src/app/components.tsx`: `SpeechRateSlider` (value label, range/step attrs, disabled when speech OFF).
  - `src/app/App.tsx`: `speakRate` state + ref, `getRate` / `lengthScale` getters into both speakers, slider rendered next to the toggles with clamped persistence. Rate is preference state — pair switch does not touch it (AC-9).
  - `src/app/styles.css`: `.rate-control` styles.
- **Tests Added & Executed:**
  - `tests/speech-rate.test.ts` (15): persistence round-trip under `speech-rate.v1` + clamping + garbage/empty/missing fallback + throwing-storage fallback + label formatting; Web Speech `utterance.rate === R` on the next speak (live, no cancel/restart; in-flight utterance keeps its old rate; Speaker 1/no-label exactly R; pitch offsets independent of R; rate survives `reset()`/pair switch; no-getter = byte-identical pre-#18 behavior); neural absolute `1/R` per synth (next-speak-only, `loads` unchanged = no worker/model reload; per-speaker multipliers relative to the NEW base; Speaker 1 never inherits an offset at non-default R; in-flight synth keeps its rate and plays out); slider UI (attrs/label/disabled/enabled/onChange).
  - All existing constant-asserting tests (`speech`, `speaker-voices`, `neural-tts`, `tts-queue`, `variant-routing`, `variant-offer-flow`) keep passing untouched at the default 1.15.
  - Full gates: `npm test` **353 passed / 37 files** (338 + 15, purely additive); `npm run lint`, `npm run typecheck`, `npm run build` all exit 0.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (body has `Closes #18` alongside the other fixed issues)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
