# GitHub Issue #15 — Variant voice offer fires without base neural pack installed
- **Type:** Bug
- **Issue:** #15 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/15)
- **Branch:** additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` (regression of #14 scope, PR still open; PR body will gain `Fixes #15`)
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: the extra-voice offer (issue #14 AC-5) fires only when the base `tts-<lang>` pack is installed and usable; a variant-only install never enables or breaks the neural path; at most one relevant prompt/banner per language.
  - Actual (screenshot): with `tts-vi` absent, the app shows BOTH the "Neural voice pack 'tts-vi' is not installed — using system voice" banner AND the extra-voice offer; accepting the offer downloads `tts-vi-2`, which is unusable alone.

- **Root cause — CONFIRMED (both coordinator hypotheses verified in code):**
  1. `App.tsx` `onTranslated` calls `offerVariantOnce(parsePair(...))` whenever `speakerId > 1`; `offerVariantOnce`/`VariantOfferPolicy` gates only once-per-language — no check that the base pack is installed (`canSpeak` is never consulted).
  2. `NeuralTtsSpeaker.refreshInstalled` (src/speech/neural.ts) matches `/^tts-([a-z]{2})(?:-(\d+))?$/` and unconditionally does `installed.add(lang)` — so a variant-only install (`tts-vi-2` without `tts-vi`) makes `canSpeak('vi') === true`. The adaptive speaker routes to neural, `voicePlan` resolves variant 0, `loadVoice('vi', 0)` throws "Neural voice pack 'tts-vi' is not installed", firing the `onSynthesisError` banner plus the late Web Speech fallback for that utterance. It also poisons `variantCounts` (set to 2 with no base present), so `voicePlan` believes 2 models exist.
  - The screenshot's double display is exactly bug 2 (bogus banner from the poisoned neural attempt) + bug 1 (offer on speakerId > 1). With both packs genuinely absent, `canSpeak` is false and only the base-pack offer path (`onNeuralMissing`) fires, without a banner — the correct single-prompt behavior this fix restores.

- **UX decision for the missing-base case (BA recommendation, non-blocking — see Open Questions):** suppress the variant offer and rely on the existing base-pack offer (`onNeuralMissing` → `NeuralVoiceOffer`, once per language, byte size shown, issue #10-style consent). The base pack is the prerequisite for any variant; no new UI is needed; the user is never offered something unusable alone; and the bogus error banner disappears once routing is fixed (AC-1/AC-2).

- **Acceptance Criteria:**

  Part 1 — routing semantics (fixes root cause 2):
  - [ ] AC-1: Given `refreshInstalled` scans installed packs, a language is marked neural-capable (`canSpeak`/`installed`) ONLY when the base pack `tts-<lang>` (variant 0) is present; a variant-only install (`tts-<lang>-2` without the base) leaves `canSpeak(lang) === false`.
  - [ ] AC-2: Given a variant-only install and TTS enabled, When a finalized translation is spoken, the adaptive speaker routes directly to Web Speech — no neural attempt is made, so no "pack not installed" banner fires, the line is spoken exactly once via Web Speech, and per-speaker pitch/rate offsets still apply (issue #11 AC-9).
  - [ ] AC-3: Installed variant packs still count toward the per-language variant count for voice planning, so installing the base pack afterwards yields full per-speaker distinctness (distinct models per speaker, wrap offsets) with ZERO re-download of the already-installed variants.
  - [ ] AC-4: Given the base pack is removed or evicted (clear-models, corrupt-pack eviction) while variants remain installed, the neural path is disabled for that language without crashes or spurious error banners (Web Speech fallback); reinstalling the base pack restores the neural path with the existing variants still usable, with no state reset or re-download beyond the base pack.

  Part 2 — offer gating (fixes root cause 1):
  - [ ] AC-5: Given TTS ON, diarization ON, and a second distinct speaker label voiced, the variant offer (`VariantVoiceOffer`) fires ONLY when the base pack for that language is installed (`canSpeak` true); without the base pack the variant offer never appears in any state.
  - [ ] AC-6: Given the base pack is missing and TTS is enabled, exactly one prompt path exists — the existing base-pack offer (`onNeuralMissing` → `NeuralVoiceOffer`, once per language, byte size shown, consent-gated per issue #10); the variant offer and the "not installed" banner are both suppressed, and two prompts for the same language never appear simultaneously.
  - [ ] AC-7: Declining either offer keeps the Web Speech fallback (with per-speaker pitch/rate offsets where applicable) and the offer is not repeated for that language in the session (issue #14 once-per-language policy preserved).
  - [ ] AC-8: Accepting the variant offer (possible only when the base is installed, per AC-5) installs `tts-<lang>-2` via the consented pipeline and, after the re-scan, speaker 2 uses the new model with no further prompt or download; a failed/missing manifest entry (e.g. the not-yet-uploaded release asset) surfaces the existing AC-15 actionable error and leaves no unusable state behind.

  Part 3 — non-regression:
  - [ ] AC-9 (issue #11): per-speaker mapping unchanged — distinct models per speaker when ≥2 variants are installed, wrap + bounded offsets past the model count, Speaker 1 always on variant 0 at exactly `length_scale = 1/SPEAK_RATE`, label/toggle/pair-switch-reset behavior unchanged.
  - [ ] AC-10 (issue #13): bounded FIFO queue (cap 3, oldest-evicted overflow), dedupe marked at synthesis start, per-variant worker cache, and cancel/epoch true-abort behave exactly as fixed in #13, including across variant-only and base-removed transitions.
  - [ ] AC-11 (issue #14 + #10): offer-once-per-language policy, consent-before-download, size display, and offline no-prompt behavior unchanged; no pack (base or variant) is ever auto-downloaded; variant packs stay out of `requiredPackIds`.
  - [ ] AC-12: Zero-cloud invariant intact (speak path never touches the network; downloads only via the consented pipeline) and the full existing test suite (~307 tests) passes; new headless-deterministic tests cover variant-only scan, missing-base routing, offer gating, and base-after-variant installation (AC-1..AC-6) via the existing injectable seams.

- **Edge Cases & Non-Regression Scope:**
  - Variant-only install (the reported state): Web Speech fallback, no banner, base-pack offer only — no unusable download reachable from the UI.
  - Base removed mid-session (clear-models / corrupt-pack eviction): silent degrade to Web Speech, no stuck neural routing, no crash.
  - Base installed later in the session: post-install re-scan re-enables the neural path and per-speaker mapping with zero extra downloads (AC-3/AC-4).
  - Offline: no offers at all (existing behavior), Web Speech continues.
  - The "Neural voice pack … not installed" banner must never fire for a language whose neural path was never attempted.
  - Non-regression scope: #11 (all ACs), #13 (all ACs), #14 (offer policy, consent, degradation), issue #10 (AC-DL-1..6), AC-15 error taxonomy, AC-NTS-1/2/4 + AC-TTS-5 zero-cloud invariants, existing ~307 tests.

- **Open Questions (non-blocking; recommended default stated):**
  1. Missing-base UX: recommended default — suppress the variant offer and rely on the existing base-pack offer (single prompt, no new UI; the base is the prerequisite). Alternative (rejected for now): a combined "base + extra voice" consent prompt, which doubles the advertised size and complicates decline semantics.

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Routing poisoning (root cause 2, AC-1..AC-4):** `refreshInstalled` now tracks installed variants separately from the neural-capable flag — `canSpeak` is true ONLY when the BASE `tts-<lang>` pack (variant 0) is present; a variant-only install leaves it false (no neural attempt, no bogus banner, Web Speech + per-speaker pitch offsets continue). Installing the base later immediately yields full per-speaker distinctness (variant count already tracked, zero re-download); base removal/eviction silently degrades to Web Speech with no stuck routing.
  - **Offer gating (root cause 1, AC-5/AC-6):** the App's `onTranslated` now fires `offerVariantOnce` only when `neuralSpeaker.canSpeak(...)` is true — with the base missing, the existing base-pack offer path (`onNeuralMissing` → `NeuralVoiceOffer`) remains the single prompt; the variant offer never appears.
- **Files Changed:** src/speech/neural.ts (base-pack gate in refreshInstalled), src/app/App.tsx (offer gated on canSpeak), tests/variant-routing.test.ts (NEW)
- **Tests Added & Executed:** tests/variant-routing.test.ts (9): variant-only install → canSpeak false + Web Speech routing + no banner + pitch offsets intact (AC-1/AC-2), base-later-install full distinctness with zero re-download (AC-3), base removal/reinstall silent degradation (AC-4), offer gating both ways (AC-5/AC-6/AC-7). Full suite: **npm test 316 passed (33 files)**; npm run lint clean; npm run typecheck clean; npm run build ok.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (`Fixes #15`)**

## QA Verification
- **Verdict:** PASS (routing poison fixed + offer gated; all gates green; reported repro addressed)
- **AC Verification Notes:**
  - **AC-1 PASS:** `refreshInstalled` now marks a language neural-capable ONLY when the base `tts-<lang>` pack is present (src/speech/neural.ts — base gate on the variant scan); variant-only install leaves `canSpeak === false` (tests/variant-routing.test.ts AC-1 cases).
  - **AC-2 PASS:** variant-only install → adaptive speaker routes directly to Web Speech, no neural attempt, no "pack not installed" banner, line spoken exactly once; per-speaker pitch/rate offsets still apply (tests/variant-routing.test.ts AC-2 + fallback-routing tests).
  - **AC-3 PASS:** installing the base after the variants yields full per-speaker distinctness with ZERO re-download — `loads` shows only the variant-1 load, never a base re-read (tests/variant-routing.test.ts AC-3).
  - **AC-4 PASS:** base removal/eviction silently degrades to Web Speech (no crash, no spurious banner); reinstalling the base restores the neural path (tests/variant-routing.test.ts AC-4).
  - **AC-5 PASS:** variant offer fires only when `neuralSpeaker.canSpeak(...)` is true (App.tsx onTranslated gate); without the base pack the offer never appears.
  - **AC-6 PASS:** with the base missing, the single prompt path is the existing base-pack offer (`onNeuralMissing` → `NeuralVoiceOffer`); the bogus "not installed" banner is gone because the poisoned neural attempt no longer happens (routing fixed at the source).
  - **AC-7 PASS:** decline keeps the Web Speech fallback; the once-per-language policy (issue #14) is untouched — the gate only decides whether the offer mechanism runs, not its one-time semantics.
  - **AC-8 PASS:** accepting the offer installs via the consented pipeline; a failed/missing manifest asset surfaces the existing AC-15 actionable error (installVariantVoice catch → setDownloadError) and leaves no unusable state (unchanged from the #14 flow, now reachable only with the base installed).
  - **AC-9 PASS (non-regression):** per-speaker mapping, wrap offsets, Speaker-1 baseline, toggle/pair-switch behavior unchanged (full suite green).
  - **AC-10 PASS (non-regression):** #13 queue/cache semantics unchanged — the fix only narrowed the routing gate + offer predicate; queue, dedupe, cancel/epoch paths untouched.
  - **AC-11 PASS (non-regression):** offer-once policy, consent-before-download, offline no-prompt, variant-packs-out-of-requiredPackIds all unchanged.
  - **AC-12 PASS (non-regression):** zero-cloud invariant intact (speak path never touches the network); full suite passes; new tests are headless-deterministic.
- **Regression Suite Status:** `npm test` **316 passed (33 files)** — matches dev's claim; `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0. Tests purely additive vs the previous PR #12 head (+186 lines: tests/variant-routing.test.ts; no deletions, no weakened assertions).
- **Failure Details (if FAIL):** none.
