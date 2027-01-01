# GitHub Issue #73 — Apple-direct de->vi without Bergamot pivot requirement
- **Type:** Bug
- **Issue:** #73 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/73)
- **Branch:** `fix/issue-73-apple-direct`
- **Current Stage:** READY_FOR_MERGE
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY (BA-lite — the issue body carries the full fix direction; ACs written here per the coordinated light-refinement round)

### Expected vs. Actual
- **Expected:** With `llm-mt.v1` = off (MT-ENG: APPLE), switching to de->vi succeeds using the packless Apple TranslationBridge when the Bergamot pivot legs are not both cached; the pivot legs are used only when BOTH are cached.
- **Actual (device):** The switch hard-fails: "Cannot switch to de->vi: model packs not installed and download failed (missing: bergamot-de-en, bergamot-en-vi)" — the user cannot start a de->vi session at all, even though the same app previously translated de->vi well via the Apple bridge.

### Acceptance Criteria
- [x] **AC-1 (flag-off de->vi required set + no hard fail):** Given the LLM flag is OFF and `tinyasr-de` is cached while neither pivot leg is cached, when the de->vi pair is selected/switched to, then the required pack set is `[tinyasr-de]` ONLY, the switch SUCCEEDS with ZERO downloader calls and ZERO manifest fetches, and the selected engine is the Apple bridge tier (`mtEngine: 'native'`, real mode).
- [x] **AC-2 (vi->de mirror):** Given the LLM flag is OFF and `tinyasr-vi` is cached while `bergamot-vi-en`/`bergamot-en-de` are missing, when vi->de is selected, then the switch succeeds via the Apple bridge tier exactly as AC-1.
- [x] **AC-3 (pivot legs optional, #67 skip semantics + chain order):** Given a de<->vi pair with the LLM path unavailable, when both pivot legs are cached then the Bergamot pivot remains the engine (real, no `mtEngine` — unchanged selection); when NOT both cached (missing, half-cached, or corrupt) the legs are skipped WITHOUT a download attempt or error and the Apple bridge serves the pair; when the Apple bridge is also unavailable the legacy hard fail stands (mock + full missing-pack list).
- [x] **AC-4 (en<->de unchanged):** Given an en<->de pair (flag off or on), then Bergamot remains the engine, its packs stay REQUIRED, a missing pack still hard-fails the switch, and the Apple bridge is never offered for en pairs.
- [x] **AC-5 (context routing, flag off):** Given the selector returned `mtEngine: 'native'` for a de<->vi pair while `llm-mt.v1` is off, then the engine context builds the Apple-direct chain (Apple primary -> Bergamot fallback, #67 visible-fallback + #65 honest-badge semantics) and NEVER boots any LLM runtime.
- [x] **AC-6 (flag-ON behavior unchanged):** Given the LLM flag is ON, then the #49/#65/#67 chain behaves exactly as before — a `native` selection with the LLM pack missing still boots the LLM-first chain with its honest root-cause error and the #49 offer still fires (pinned by the untouched `tests/llm-pipeline-hang.test.tsx`).

### Edge Cases & Non-Regression Scope
- Half-cached pivot (one leg only) -> Apple bridge, no download attempt for the gap.
- Corrupt pivot leg (checksum eviction) -> counts as missing -> Apple bridge, no thrown error.
- Missing ASR pack + Apple bridge up -> mock reports ONLY `tinyasr-<from>` (the gate downloads exactly that; never packs a viable engine doesn't need).
- Runtime-probe failure with both legs cached -> unchanged legacy behavior (mock, empty missing list).
- Non-regression: #67 fallback/wrapper semantics, #65 honest badge labels + recovery, #69 rollover/stable-tail suites, #44/#49 LLM chain, AC-14/15 gate taxonomy — all pinned green.

### Open Questions
- None.

## Dev Implementation
- **Root Cause / Design Approach:** With the LLM flag off, `selectLlmEngine` returns null immediately, and `selectEngineMode`'s legacy path checked `requiredPackIds('de->vi')` = [tinyasr-de, bergamot-de-en, bergamot-en-vi] — missing pivot legs produced `{ mode: 'mock', missingPacks }`, which `hotSwitchPair` turned into the reported hard failure. The gate conflated "preferred chain's packs" with "minimum viable engine". Fix: a dedicated de<->vi branch in `selectEngineMode` treats the pivot legs as OPTIONAL (#67 skip semantics — cache-only reads, no download attempt, corrupt counts as missing), prefers the Bergamot pivot when BOTH legs are cached, and otherwise selects the packless Apple bridge (`mtEngine: 'native'`) when its probe passes; with no viable packless engine the legacy hard fail stands. In the engine context, a `native` selection with the flag OFF now builds a new Apple-direct chain (Apple primary -> Bergamot fallback) instead of the LLM-first chain, gated by a new `llmMtEnabled` context option wired from `llmMtForPair` — so flag-ON behavior (and the #65 pins) are byte-identical. App's `packIdsForPair` was restructured for clarity (behavior-equivalent): de<->vi requires only the ASR pack in BOTH flag states; the `?nonative=1` debug opt-out keeps the full requirement.
- **Files Changed:**
  - `src/engines/selection.ts` — de<->vi optional-pivot + Apple-direct tier in `selectEngineMode` (cache-only leg reads, honest missing-pack reporting, en pairs untouched).
  - `src/engines/context.ts` — `createAppleDirectEngine` (Apple primary -> Bergamot fallback, #67/#65 semantics) + `llmMtEnabled` option routing `native` selections off the LLM runtime chain when the flag is off.
  - `src/app/App.tsx` — `packIdsForPair` restructure (de<->vi = `[tinyasr-<from>]` in both flag states, documented); `llmMtEnabled: llmMtForPair(pair/fallbackPair)` at both `createEngineContext` call sites.
  - `tests/apple-direct-selection.test.ts` — NEW: 14 headless tests (selection matrix, gate zero-download, hotSwitchPair integration, context chain/badge/fallback).
- **Tests Added & Executed:**
  - NEW `tests/apple-direct-selection.test.ts`: **14/14 passed** — AC-1 (flag-off de->vi selection + zero downloader calls/manifest fetches), AC-2 (vi->de mirror), AC-3 (both legs cached -> Bergamot pivot; half-cached/corrupt -> Apple with no download attempt; bridge unavailable -> legacy hard fail preserved; ASR gap reported alone), AC-4 (en->de hard requirement preserved, cached path unchanged), hotSwitchPair integration (switch SUCCEEDS with legs missing, context rebuilt on `native`; legs cached -> no rebuild), context chain (Apple serves de->vi DIRECTLY in one pass, zero LLM runtime boots, honest 'Apple · Native' badge; boot-time bridge failure -> visible 'Bergamot' fallback + banner, #43 pivot serves).
  - FULL suite: **726 passed / 0 failed across 56 test files** (712 pre-existing incl. #65 `llm-pipeline-hang`, #69 `asr-rollover`/`stable-tail`, #67 `llm-engine` fallback wrappers, plus the 14 new).
  - Gates: `tsc --noEmit` clean, `eslint .` clean, `vite build` succeeds.
- **GitHub PR:** [#73] Apple-native bridge as a first-class de->vi path with the LLM flag off — Closes #73

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:** Stage QA — all six ACs verified headlessly this round (see Tests Added); device verification of the original repro (flag off + missing pivot legs -> de->vi session on the Apple bridge) recommended on an iOS 26+ device before merge-final sign-off.
- **Regression Suite Status:** 726/726 green; typecheck + lint + build clean.
- **Failure Details (if FAIL):** none
