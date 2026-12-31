# GitHub Issue #20 — Voice lineup: exactly one male + one female TTS voice per language, highest official quality
- **Type:** Requirement
- **Issue:** #20 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/20)
- **Branch:** `feat/issue-20-voice-lineup-quality`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (user decisions, already approved)
- Exactly 2 voices per language: one male, one female. No additional variants.
- Official rhasspy/piper-voices sources ONLY (third-party HF repos rejected by user).
- Max-quality tiers accepted despite ~2x pack size (user decision).
- Target lineup:
  - vi: `vais1000-medium` (F, unchanged), `25hours_single-low` (M, unchanged — only official vi male)
  - de: `thorsten-high` (M, was medium), `eva_k-medium` (F, was x_low)
  - en: `ryan-high` (M, was medium), `lessac-high` (F, replaces `amy-medium` — amy has no high tier)
- Re-publishing the models-v1 release assets requires explicit user approval before upload.

## BA Specification
- **Status:** READY

### Summary / Expected vs. Actual
- Expected: each language ships exactly 2 Piper TTS voices (1 male, 1 female), all sourced from the official `rhasspy/piper-voices` HF repo, at the highest quality tier available for that voice, with ids/URLs/sha256/bytes in `public/models/manifest.json` matching the rebuilt `models-v1` release assets.
- Actual (current lineup): vi is already correct (vais1000-medium F + 25hours_single-low M, both max available tiers — unchanged by this issue); de has thorsten-**medium** (M) and eva_k-**x_low** (F); en has ryan-**medium** (M) and amy-**medium** (F, and amy has no high tier at all).
- Scope of change (per approved plan): `scripts/fetch-models.mjs` `TTS_VOICES` entries, `public/models/manifest.json` (ids/urls/sha256/bytes), rebuild + re-upload of the `models-v1` release assets, re-verification of the issue #16 phoneme-id guard against the new ONNX models, and non-regression of the issue #11 per-speaker mapping and the #15/#17 variant install/offer flow. No application feature code is expected to change.

### Target lineup (approved; do not re-open)
| pack id (unchanged) | voice model | tier | gender | change |
|---|---|---|---|---|
| `tts-vi` | `vi_VN-vais1000-medium` | medium | F | unchanged |
| `tts-vi-2` | `vi_VN-25hours_single-low` | low | M | unchanged (only official vi male) |
| `tts-de` | `de_DE-thorsten-high` | high | M | medium → high |
| `tts-de-2` | `de_DE-eva_k-medium` | medium | F | x_low → medium |
| `tts-en` | `en_US-ryan-high` | high | M | medium → high |
| `tts-en-2` | `en_US-lessac-high` | high | F | replaces `amy-medium` (no amy high tier exists) |

All 6 entries must point at `https://huggingface.co/rhasspy/piper-voices/resolve/main/...`; third-party HF repos are rejected by policy.

### Acceptance Criteria

- **AC-1 — Script lineup:** Given `scripts/fetch-models.mjs`, when `TTS_VOICES` is read, then it contains exactly the 6 entries of the target table above (ids `tts-vi`, `tts-vi-2`, `tts-de`, `tts-de-2`, `tts-en`, `tts-en-2`; correct HF paths/model filenames/tiers), no additional voice variants, and no third-party source URLs.
- **AC-2 — Download & pack integrity:** Given a clean `npm run fetch:models`, when it completes, then all 6 TTS packs build as BTPK containers (`.onnx` + `.onnx.json` inside), every pack passes the script's size sanity checks, and `manifest.local.json` + `CHECKSUMS.txt` contain the real sha256/bytes for all 6 TTS packs.
- **AC-3 — Manifest correctness:** Given `public/models/manifest.json`, when inspected, then every TTS entry keeps its existing pack id and `models-v1/<id>.bin` release URL convention, and its `sha256`/`bytes` exactly match the rebuilt artifact published on the `models-v1` release (verified by hashing the downloaded release asset). ASR/MT entries are byte-identical to before (no id, url, sha256 or bytes changes).
- **AC-4 — Source authenticity:** Given any of the 6 TTS pack URLs (upstream HF or release asset), when traced, then it originates from the official `rhasspy/piper-voices` repo; no third-party source is used anywhere in the pipeline.
- **AC-5 — Release asset rebuild (approval-gated):** Given the rebuilt TTS `.pack` artifacts, when they are uploaded to the `models-v1` GitHub release (replacing only the 4 changed TTS assets: `tts-de.bin`, `tts-de-2.bin`, `tts-en.bin`, `tts-en-2.bin`), then the upload happens ONLY after explicit user approval via the coordinator gate; `tts-vi.bin` and `tts-vi-2.bin` (and all ASR/MT assets) are untouched.
- **AC-6 — Install & checksum pipeline:** Given the updated manifest, when a user installs any of the 4 changed TTS packs, then the existing ModelStore pipeline succeeds: download → sha256 verified against the manifest value → atomic install; a tampered/mismatched artifact is rejected with the existing checksum error (no new error paths).
- **AC-7 — Synthesis against the new ONNX models:** Given the 4 new voice models installed, when any finalized line is synthesized per speaker, then synthesis succeeds with no `OrtRun`/`Gather` OOB crash class from issue #16 (the phoneme-id guard remains active and applies each voice's own `phoneme_id_map` from its `.onnx.json` — it is voice-agnostic and requires no code change).
- **AC-8 — Perceptual quality smoke test (human/QA):** Given the 4 changed voices, when sample lines are spoken, then (a) gender is audibly correct (thorsten/ryan male, eva_k/lessac female, including for vi tones on the unchanged vi pair), and (b) no systematic tone/pronunciation degradation vs. the previous voices is observed (issue #16 #14 trade-off still holds).
- **AC-9 — Per-speaker mapping preserved (issue #11 non-regression):** Given 2 installed voices per language (base + variant), when diarized speaker 1 and speaker 2 lines are spoken, then speaker 1 → base voice, speaker 2 → variant voice (deterministic wrap-around for >2 speakers, bounded pitch offsets only when <2 eligible voices) — identical behavior to pre-change.
- **AC-10 — Variant install/offer flow preserved (#15/#17 non-regression):** Given the updated manifest, when the variant offer is evaluated, then `decideVariantOffer` behaves exactly as before (base-gate + `installedVoices(lang) < 2` cross-session suppression + one-time policy slot; success and failure both dismiss the banner with the AC-15 error taxonomy on failure). Pack ids unchanged ⇒ all existing offer/install tests keep passing unmodified.
- **AC-11 — Optional-pack invariants (issue #9/#10 non-regression):** Given TTS packs remain optional, when session start runs, then no TTS pack (base or variant) is required to start a session; consent gating (#10 AC-DL-1..6) is unchanged; the Web Speech fallback still covers all 3 languages.
- **AC-12 — Size accounting:** Given the max-quality decision, when the release assets are listed, then the 4 changed TTS assets are substantially larger than before (high-tier models ≈ 2x the previous medium/x_low packs) and this growth is accepted; `docs/models.md` pack-size/voice mentions and the `fetch-models.mjs` header/inline comments (still naming `amy-medium`, `thorsten-medium`, `eva_k x_low`) are updated for consistency (comment/doc-only; no behavior change).

### Edge Cases & Non-Regression Scope
- **Stale installs of the previous en variant (`amy-medium`):** ModelStore verifies on load against the sha256 stored in the pack's own install-time meta (not the current manifest), so old installs keep loading and working; because suppression keys on `installedVoices(lang) < 2`, those users will not be re-offered the new `lessac` pack until "Clear models". Accepted default: no forced migration of installed packs (consistent with "Clear models" being the reset path). QA should verify an old-amy install still plays (via its stored meta checksum) rather than erroring.
- **vi unchanged:** `tts-vi`/`tts-vi-2` must not be re-downloaded or re-uploaded; their manifest entries must stay byte-identical (guards against accidental tier drift on vi).
- **Guard behavior on new voices:** the >20% drop / empty-sequence rejection thresholds of the #16 guard must hold for the 4 new models; if a new model were fundamentally incompatible with the shipped espeak-ng data, that surfaces as the existing degenerate-sequence error + system-voice fallback (no silent garbage audio).
- **Concurrency/partial installs:** unchanged pipeline behavior (in-flight install map, retryable partial-key cleanup) applies to the larger packs; no special handling for the ~2x sizes.
- **Non-regression scope:** full existing test suite (`npm test`, lint, typecheck, build) with expected-only additions for the new lineup in the script/manifest; specifically #16 phoneme-guard tests, #11 speaker-voices/routing tests, #15/#17 variant-offer tests, #10 consent tests, AC-14 cache-first session gating, AC-15 error taxonomy, zero-cloud invariants.

### Open Questions
None — all business rules (lineup, sources, quality tiers, vi freeze, release-approval gate) were approved by the user up front.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Lineup swap only; no application feature code changed. `TTS_VOICES` in `scripts/fetch-models.mjs` updated (pack ids unchanged, so #11/#15/#17 logic and all its tests stay valid): `tts-de` → `de_DE-thorsten-high`, `tts-en` → `en_US-lessac-high` (replaces `amy-medium`, which has no high tier upstream), `tts-en-2` → `en_US-ryan-high`; header + inline comments rewritten (no more `amy`/`thorsten-medium`/`eva_k-medium` stale names).
  - **BLOCKER (needs user decision, found during DEV):** the approved `de_DE-eva_k-medium` does NOT exist in the official `rhasspy/piper-voices` repo — the HF tree API (`/api/models/rhasspy/piper-voices/tree/main/de/de_DE/eva_k`) lists **only `x_low`** (404 for the medium URL; verified during this stage). Per the "official rhasspy sources ONLY" policy it cannot be sourced elsewhere, and no sha256 was fabricated. Interim state: `tts-de-2` kept at the current official `de_DE-eva_k-x_low` (manifest entry byte-identical, like vi). User decision needed: keep `eva_k` at x_low, or switch the de female voice to `kerstin-medium` (the ONLY official de female voice with a medium tier; karlsson/ramona are low-only, mls/pavoque/thorsten_emotional are male). The script carries a `TODO(issue #20)` comment at the `tts-de-2` entry; a decision is a one-line script change + one rebuild.
  - Rebuilt artifacts: full `fetch:models` was not re-run (it would also touch ASR/MT/vi packs); the 3 changed voice models were downloaded from `https://huggingface.co/rhasspy/piper-voices/resolve/main/...` and packed into BTPK containers with an exact mirror of the script's `packFiles` (helper lives in git-ignored `models-local/pack-issue20.mjs`). Downloaded ONNX sizes match HF's advertised `x-linked-size` exactly (thorsten-high 113,895,201; lessac-high 113,895,201; ryan-high 120,786,792).
  - `public/models/manifest.json`: real sha256 + bytes for `tts-de` (53f6e09b…, 113,900,174 B), `tts-en` (9bd370d5…, 113,900,182 B), `tts-en-2` (3065313e…, 120,791,056 B). `tts-vi`, `tts-vi-2` and all ASR/MT entries byte-identical. URLs keep the `models-v1/<id>.bin` convention. **AC-5 release upload NOT done (coordinator-gated, per instruction):** `tts-de.bin`, `tts-en.bin`, `tts-en-2.bin` on the `models-v1` release must be replaced with these rebuilt containers at release time (checksums in the manifest are already final for them); `tts-de-2.bin` depends on the blocker decision above.
- **#16 phoneme-id guard re-verification (AC-7):** no code change needed. Evidence: the guard (`src/speech/phonemeGuard.ts`) is voice-agnostic — `validPhonemeIds()` builds the valid-id set from each voice's own `phoneme_id_map` at synthesis time; `guardPhonemeIds()` drops unknown ids and only rejects on degenerate (>20% drop / empty) sequences. All 3 new voice configs were inspected: each carries a standard piper `phoneme_id_map` (154 symbols, contiguous ids 0–153 for thorsten-high/lessac-high; 130 symbols, 0–129 for ryan-high) including pad `_`=0, BOS `^`, EOS `$` — so in-map ids are always in-bounds for the embedding Gather, and out-of-map espeak codes are handled by the existing drop/reject policy. `tests/phoneme-guard.test.ts` passes unmodified.
- **Files Changed:** `scripts/fetch-models.mjs` (TTS_VOICES + comments), `public/models/manifest.json` (3 changed TTS entries), `docs/models.md` (AC-12 voice names + sizes), `.agents/work/issue-20/handoff.md`.
- **Tests Added & Executed:** no test changes required (no app code changed; pack ids unchanged). Full suite green: `npm test` 362/362 passed (38 files, incl. phoneme-guard, speaker-voices, variant-offer, download-consent), `npm run lint`, `npm run typecheck`, `npm run build` all pass.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/21 (draft, `Closes #20`; blocker + options documented in the PR body)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
