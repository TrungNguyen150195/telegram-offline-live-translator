# GitHub Issue #17 — Extra-voice offer persists after download / re-fires every session
- **Type:** Bug
- **Issue:** #17 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/17)
- **Branch:** additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` (PR body will gain `Fixes #17`)
- **Current Stage:** MERGED (PR #12 -> main, commit 0994784)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: once `tts-<lang>-2` is installed the offer never appears again — dismissed immediately after a successful install, and never re-offered in later sessions for an already-installed pack.
  - Actual (human-reported, screenshot): the "Download an extra voice for clearer speaker distinction?" banner keeps appearing after the pack was downloaded, and re-appears in every fresh session.

- **Root cause — CONFIRMED (both coordinator items verified in code):**
  1. `App.tsx` `installVariantVoice()`: on success it runs `setDownload(null)` → `refreshNeuralPacks` → `refreshStorage` but never calls `setVariantOffer(null)` — the banner only dismisses via the "Not now" decline button, so a successful install leaves it up.
  2. `src/speech/variantOffer.ts` `VariantOfferPolicy` keeps its `offered` set in-memory (a `useRef`, reset on every page load) and `offerVariantOnce` never consults installed-pack state (`neuralSpeaker.installedVoices(lang)` / installed ids) — so every fresh session re-offers for a language whose variant pack is already installed.
  - Note: installation itself persists (ModelStore / CacheStorage), so an installed-state check at offer time is inherently cross-session — it fixes cause 2 without introducing new storage.

- **BA decisions:**
  1. **Suppression check at offer time**: `offerVariantOnce` must consult the speaker's installed-pack view before showing the banner — suppress when the advertised pack (`tts-<lang>-2`) is already installed (equivalently `installedVoices(lang) >= 2`, honest once #15's base-only routing fix is in). `VariantOfferPolicy` stays pure decision logic (no storage, no DOM); the installed-state check lives in the App wiring where the speaker instance is available.
  2. **Failed install**: dismiss the variant banner on failure (no stuck/double banner), surface the existing AC-15 actionable error banner, and consume the one-time slot (no same-session re-offer). Since the pack is still missing, a later session may offer again — consistent with the "retry = try again" semantics used elsewhere.
  3. **Decline persistence**: recommend per-session (in-memory, no new storage namespace) — matching the base-pack offer's existing once-per-language behavior. The annoying repeat case is already eliminated by the installed-state check, which is persistent by nature; persisting declines would permanently silence the offer even after "Clear models" or a genuine later need. Non-blocking open question below.

- **Acceptance Criteria:**
  - [ ] AC-1 (dismiss on success): Given the variant-offer banner is shown and the user accepts, When `store.install` completes successfully (progress surfaced, packs re-scanned), Then the banner is dismissed immediately in the same session and is not shown again for that language.
  - [ ] AC-2 (installed-state suppression, cross-session): Given `tts-<lang>-2` is installed (from any earlier session), When the offer decision runs (second distinct speaker voiced, TTS + diarization on), Then the offer is suppressed — no banner in this or any future session, because the decision consults the persisted installed-pack state at offer time.
  - [ ] AC-3 (offer-time wiring): `offerVariantOnce` consults both gates before showing: (a) the #15 gating — base pack installed / `canSpeak(lang)` true — and (b) the variant pack `tts-<lang>-2` not already installed (e.g. `neuralSpeaker.installedVoices(lang) < 2`). `VariantOfferPolicy` stays pure; its one-time slot is consumed only when a banner is actually shown.
  - [ ] AC-4 (decline semantics unchanged): Declining ("Not now") keeps the pitch/length-scale fallback (#11 AC-9), consumes the one-time slot, and never re-offers within the same session (unchanged from #14). Per the recommended default, a decline is NOT persisted across sessions — a fresh session may offer again only while the pack is still not installed.
  - [ ] AC-5 (failed install): Given the offer was accepted but the install fails (manifest entry missing / 404 / network / quota), the download progress clears, the variant banner is dismissed, the actionable AC-15 error banner is shown, and the one-time slot is consumed — no stuck offer banner and no simultaneous offer + error pair; a later session may offer again because the pack is still missing.
  - [ ] AC-6 (install effect unchanged): After a successful install the re-scan makes speaker 2 (and wrapped speakers) use the new voice on subsequent lines — no further prompt, no extra downloads (variant usable per #15 AC-3 semantics).
  - [ ] AC-7 (progress surface unchanged): During the variant install the existing download banner (pack id + percentage) renders as today; no new progress UI.
  - [ ] AC-8 (consent + zero-cloud): The offer remains consent-gated (issue #10 pattern: nothing downloads before explicit accept; offline → no offer), variant packs stay out of `requiredPackIds`, and the speak path stays zero-network.
  - [ ] AC-9 (non-regression): #14 offer-trigger conditions (second distinct speaker voiced; base-installed gating per #15), #11 per-speaker mapping/baseline, #13 queue/worker-cache/cancel, #16 guard behavior, and the existing ~325-test suite stay green; new headless-deterministic tests cover success-dismiss, installed-state suppression across policy resets, decline semantics, and failed-install state (via the existing injectable seams / policy unit tests).

- **Edge Cases & Non-Regression Scope:**
  - Offer decision while a download is already in progress: the existing `downloadRef` guard pattern applies — no overlapping offer + download banners.
  - Variant-only install (`tts-<lang>-2` without base): the #15 base gate suppresses the offer; the installed-state check additionally suppresses when the -2 pack exists even if counts are unusual (defense in depth).
  - Multiple languages stay independent: installing vi's variant does not affect de/en offers (per-language policy and checks).
  - "Clear models" removes the variant pack → the offer may legitimately reappear in a later session (the persistent signal is installation, not the decline).
  - Non-regression scope: #11–#16 ACs, issue #10 consent policy (AC-DL-1..6), AC-15 error taxonomy, zero-cloud invariants, ~325 existing tests.

- **Open Questions (non-blocking; recommended default stated):**
  1. Decline persistence: recommended default = per-session (in-memory, matching the base-pack offer); installation state is the persistent signal. Persisting declines (e.g. a dedicated storage key) is rejected for now because it would permanently silence the offer even after "Clear models" or a genuine later need for distinct voices.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Cause 1 (stuck banner): `installVariantVoice` never dismissed the offer on success. Fixed in `App.tsx` — BOTH outcomes now dismiss the banner: success (AC-1; installed-state suppression takes over) and failure (AC-5; no stuck offer, no offer+error pair), with the actionable AC-15 error shown only on failure.
  - Cause 2 (re-fires every session): the offer decision never consulted installed-pack state. The full decision now lives in the pure `decideVariantOffer` (new `src/app/variantOfferFlow.ts`): #15 base gate (`canSpeak`) AND `installedVoices(lang) < 2` (the cross-session suppression signal — installation persists in ModelStore; declines stay per-session in `VariantOfferPolicy` per the confirmed UX) AND the one-time policy slot, consumed only when a banner is actually shown. The install pipeline itself moved to `installVariantPack` (never throws; failures return `{ ok: false, error }` with the pack id / actionable copy), so `App.tsx` stays orchestration-only.
- **Files Changed:**
  - `src/app/variantOfferFlow.ts` (new): `decideVariantOffer` + `installVariantPack`.
  - `src/app/App.tsx`: `offerVariantOnce` delegates to `decideVariantOffer` (the #15 `canSpeak` gate moved inside it; the onTranslated call site keeps only the speakerId > 1 condition); `installVariantVoice` delegates to `installVariantPack` and maps the outcome (dismiss banner both ways, error on failure).
  - `src/speech/variantOffer.ts`: added `shouldOfferVariantPack(variantVoices, alreadyOffered)` used by the gate.
- **Tests Added & Executed:**
  - `tests/variant-offer-flow.test.ts` (9): gate matrix (eligible; installed-state suppression with a FRESH policy = cross-session; decline in-session vs new-session; failed-install slot consumption; #15 base gate), installVariantPack success (progress + one refresh), manifest-missing / 404 failures with pack id + actionable copy, and post-install speaker-2 voice routing (`en:1` variant load) with the gate staying closed (real `NeuralTtsSpeaker` + fake worker).
  - `tests/variant-offer-app.test.tsx` (4, happy-dom, real App with the pipeline + neural speaker mocked): AC-1 success dismiss + re-scan (`neuralState.ids` gains `tts-en-2`) + no re-offer; AC-2 earlier-session install suppressed with a fresh policy; AC-4 decline semantics; AC-5 failed install (banner gone, `You can retry later` error shown, no offer+error pair, no in-session re-offer).
  - Full suite: `npm test` **338 passed / 36 files** (325 + 13, purely additive); `npm run lint`, `npm run typecheck`, `npm run build` all exit 0.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (body now has `Fixes #17` alongside `Closes #11`, `Fixes #13`, `Fixes #14`, `Fixes #15`, `Fixes #16`)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
