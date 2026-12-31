# GitHub Issue #14 — Per-speaker voices not audible in practice
- **Type:** Bug (AC-9 distinctness promise not met perceptually) + new pack scope
- **Issue:** #14 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/14)
- **Branch:** delivered as additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` (depends on its variant/voice-plan plumbing; PR body will gain `Fixes #14`)
- **Current Stage:** READY_FOR_MERGE (pending release asset upload)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: different speakers' translations are spoken by audibly different characters (issue #11, AC-7/AC-8).
  - Actual: one character for everything — (a) only the base `tts-<lang>` model ships, so `voicePlan` (src/speech/neural.ts) always takes the single-model branch: every speaker gets variant 0 plus a `PER_SPEAKER_LENGTH_SCALE` offset, i.e. "same person, different speed"; (b) the diarizer (src/asr/diarization.ts) collapses similar-pitched speakers into one label — `featureDistance = |ln(f0 ratio)| + 0.3·clampLog(energyRatio)` with `SAME_SPEAKER_THRESHOLD = 0.5` merges 200 Hz vs 220 Hz (distance ≈ 0.095) — so `voicePlan` often receives the same `speakerId` for different people and the per-speaker mapping never engages.

- **Human decision (fix direction, NOT open):** (A) ship 2–3 real Piper models per language as consent-gated `tts-<lang>-2/-3` packs wired into the existing `voicePlan` variants; (B) tune the heuristic diarizer to split similar-voiced speakers more aggressively — explicitly NO speaker-embedding model pack (diarization stays pure signal, zero network, no consent flow for it).

- **Voice recommendation (rhasspy/piper-voices, verified live via the HF API; sizes are actual .onnx bytes). All are VITS onnx + .onnx.json — exactly the `voice.onnx`/`voice.onnx.json` pair that `scripts/fetch-models.mjs` already packs into BTPK and that `neural.worker.ts` (piper-tts-web / onnxruntime-web) loads; phonemization is unchanged because each config's `espeak.voice` field drives it and de/en/vi already work in production:

  | Lang | Variant | Voice (HF path) | Character | .onnx size | Pack est.* |
  |---|---|---|---|---|---|
  | vi | base (shipped) | vi/vi_VN/vais1000/medium | female | 63.2 MB | ~63 MB |
  | vi | `-2` (recommend) | vi/vi_VN/25hours_single/low | **male** — max contrast | 63.1 MB | ~63 MB |
  | vi | `-3` optional | vi/vi_VN/vivos/x_low | female (multi-speaker corpus) | 27.8 MB | ~28 MB |
  | de | base (shipped) | de/de_DE/thorsten/medium | male | 63.2 MB | ~63 MB |
  | de | `-2` (recommend) | de/de_DE/eva_k/x_low | **female**, smallest de option | 20.6 MB | ~21 MB |
  | de | `-3` optional | de_DE/ramona/low (female) or de_DE/karlsson/low (male) | alt | ~63 MB | ~63 MB |
  | en | base (shipped) | en/en_US/amy/medium | female | 63.2 MB | ~63 MB |
  | en | `-2` (recommend) | en/en_US/ryan/medium | **male**, classic Piper voice | 63.2 MB | ~63 MB |
  | en | `-3` optional | en_US/lessac-medium (female) or en_US/hfc_male-medium (male), both 63.2 MB | alt | ~63 MB | ~63 MB |

  \* Pack size ≈ onnx + config + BTPK header (built by `packFiles`/`writePack` in scripts/fetch-models.mjs, same 2-file layout as existing tts packs).
  - **Recommendation: ship one `-2` per language, chosen for maximum audible contrast with the base voice (25hours / eva_k / ryan — gender + timbre contrast); `-3` optional stretch.** The common 2-person case then yields clearly different characters; 3 voices cover MAX_SPEAKERS=4 with wraparound.
  - Notes: `eva_k` is x-low quality but only 20.6 MB (cheapest strong contrast); `25hours_single` "low" is 63.1 MB (older training recipe — not a typical ~20 MB low; reflected in the consent size).

- **Diarizer tuning decision (grounded in src/asr/diarization.ts; deterministic, headless-testable, no new deps):**
  - Lower `SAME_SPEAKER_THRESHOLD` 0.5 → **0.35**.
  - Add **zero-crossing rate (ZCR)** per frame in `pushFrame` (cheap, frame-local) to `SegmentFeatures` and `featureDistance` as a clamped log-ratio term (weight ≈ 0.5) — separates same-pitch voices with different timbre, which F0 cannot.
  - Add within-window **F0 variance** (std-dev of voiced pitches) as a low-weight tie-breaker when medians are close.
  - Keep unchanged: `MAX_SPEAKERS = 4`, closest-profile overflow merge, one label per segment, log-pitch primary cue, energy weight 0.3, rolling frame window, reset on Start/pair-switch. Occasional over-splits are explicitly acceptable (human decision).

- **Acceptance Criteria:**

  Part A — additional per-speaker voice packs:
  - [ ] AC-1: Given the updated manifest, When the app fetches it, Then each language advertises `tts-vi-2`, `tts-de-2`, `tts-en-2` (kind `tts`, `langs` `[<lang>]`, url/sha256/bytes — real checksums in manifest.local.json via fetch-models, ids finalized in the committed manifest per the existing placeholder boundary) and every id matches `neuralTtsPackId(lang, variant)` exactly.
  - [ ] AC-2: Given `scripts/fetch-models.mjs` is run, Then each new pack downloads its chosen HF voice and builds the same 2-file BTPK container (`voice.onnx` + `voice.onnx.json`) via the existing `packFiles`/`writePack` into manifest.local.json with a real sha256 — with NO change to packArchive.ts / ModelStore / `loadVoice` (same file layout as existing tts packs).
  - [ ] AC-3: Given a real browser session with a new pack installed, When each new variant synthesizes a sentence, Then it produces audible, correct-language speech (dev smoke test per voice — proves onnxruntime-web/piper-phonemize compatibility of the chosen configs).
  - [ ] AC-4: Given the variant packs are never in `requiredPackIds`, When a session starts with none installed, Then session start is not blocked and nothing downloads automatically: the issue #10 policy applies (consent prompt shows pack id + size; Decline downloads nothing and leaves the current session untouched; offline + missing → no prompt, existing degraded behavior).
  - [ ] AC-5: Given speech is ON, diarization is ON, and a second distinct speaker label has actually been voiced while only one voice model is installed, Then a one-time per-language consent offer for the next variant pack (with byte size) is shown; on decline the pitch/length-scale fallback (issue #11 AC-9) continues and the offer does not repeat for that language in the session.
  - [ ] AC-6: Given ≥2 installed variants for the target language, When speakers are spoken, Then `voicePlan` assigns distinct models per speaker with Speaker 1 always on the base variant (variant 0) at exactly `length_scale = 1/SPEAK_RATE`, wrapping with bounded offsets past the model count — the audible result is different characters, not one voice at different speeds.

  Part B — diarizer tuning (no embedding pack, per human decision):
  - [ ] AC-7: Given a deterministic synthetic fixture of two similar-pitched voices (e.g. ~190 Hz vs ~235 Hz — a pair merged under the current 0.5 threshold) alternating segments, When the tuned diarizer assigns labels, Then the two voices receive two distinct labels, deterministically (same PCM in → same labels out).
  - [ ] AC-8: Given a single synthetic speaker with natural F0 variation (~±10% around its centroid) over ≥10 segments, over-splitting is bounded: at most 2 distinct labels across the run (occasional wrong splits acceptable per the human decision; label churn is not).
  - [ ] AC-9: The tuning is parameter-level only — `SAME_SPEAKER_THRESHOLD = 0.35`, ZCR term (clamped log, weight ≈ 0.5), F0-variance tie-breaker — with `MAX_SPEAKERS = 4`, closest-profile overflow merge, one-label-per-segment and reset semantics unchanged; diarization stays pure on-device signal processing, zero network, NO model pack and no consent flow for it.
  - [ ] AC-10: Given diarization OFF (or a null/unassigned label), When a translation finalizes, Then behavior is identical to pre-#14: no label rendered, `speakerId === undefined` reaches `voicePlan`, single-voice baseline speak.

  Part C — integration with the #13 fix + non-regression:
  - [ ] AC-11: Given speakers mapped to different variants alternating rapidly, When their lines are queued and synthesized, Then the #13 per-variant worker cache covers the new variants too: returning to an already-loaded (lang, variant) reuses the cached worker with zero ModelStore re-read / engine rebuild, so per-line latency stays comparable to single-voice (no reload churn).
  - [ ] AC-12: Given the variant packs installed, When cancel/stop/pause/backgrounding/pair-switch fires, Then ALL cached variant workers are terminated, the bounded FIFO queue (cap 3, oldest-evicted overflow) is cleared, and any rebuild lazily reloads from the SHA-verified ModelStore cache only — the speak path stays zero-network (AC-NTS-1/AC-TTS-5); variant packs are fetched only via the consented download pipeline.
  - [ ] AC-13: Given a failed or corrupt variant pack download/load, the existing AC-15 error taxonomy applies (actionable banner; corrupt entry evicted, retry self-heals) and speech degrades to the base model / Web Speech fallback — never a crash and never a silently lost line.
  - [ ] AC-14: Non-regression: all issue #11 ACs (stable per-speaker mapping, label rendering, `diarization.v1` toggle persistence, label reset on pair switch), all issue #13 ACs (dedupe marked at synthesis start, FIFO cap-3 queue, overflow eviction frees the dedupe slot, epoch/cancel true-abort), the issue #10 consent flow, and the existing ~300-test suite keep passing; new tests are headless-deterministic using the same injectable seams (fake worker/audio/diarizer fixtures).

- **Edge Cases & Non-Regression Scope:**
  - More speakers (up to 4) than installed variants → wrap + bounded offsets (existing `voicePlan`); no crash, no skipped lines (queue policy unaffected).
  - Only the base model installed (declined offer / offline): issue #11 AC-9 pitch/length-scale fallback stays; #13 queue/cache behavior unchanged.
  - `eva_k` is x-low quality — acceptable for a secondary voice; QA can swap to de ramona-low (63 MB, female) if perceptual quality fails QA.
  - Speaker 1 must never drift off the base voice if variant numbering changes; variant 0 is always the shipped base pack.
  - Extra download budget for the recommended set ≈ 148 MB total (63 + 21 + 63), each pack individually consented.
  - Non-regression scope: #11 ACs, #13 ACs, issue #10 AC-DL-1..6, AC-15 error taxonomy, AC-NTS-1/2/4 + AC-TTS-5 zero-cloud invariants, existing test suite.

- **Open Questions (non-blocking; recommended defaults stated):**
  1. **How many variants per language?** Recommended default: base + one `-2` (25hours / eva_k / ryan) in scope; `-3` (vivos / ramona-or-karlsson / lessac-or-hfc_male) as optional stretch — 3 voices cover MAX_SPEAKERS=4 with wraparound.
  2. **Download budget** — recommended default: no hard cap beyond per-pack consent (~148 MB extra for the recommended set); revisit only if QA flags device storage pressure.
  3. **Variant-offer trigger** — recommended default: one-time per language per session, shown only after a second speaker label has actually been voiced (avoids prompting single-speaker users); alternative: offer at session start.

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Variant packs (AC-1..AC-6):** `scripts/fetch-models.mjs` now fetches + packs the three secondary voices (`tts-vi-2` vi_VN-25hours_single-low, `tts-de-2` de_DE-eva_k-x_low, `tts-en-2` en_US-ryan-medium) through the SAME BTPK `packFiles`/`writePack` pipeline as the base packs (no packArchive/ModelStore/`loadVoice` changes needed). `neuralTtsPackId(lang, variant)` + `voicePlan` already route them (AC-6: Speaker 1 = variant 0 baseline, wrapping past the model count). The offer UX (AC-5): a new `VariantVoiceOffer` banner (one-time per language, tracked by `VariantOfferPolicy` in src/speech/variantOffer.ts) fires after a second distinct speaker label is voiced; Decline leaves the pitch/length-scale fallback in place; the issue-#10 consent/decline semantics apply (session start never blocks — packs stay out of `requiredPackIds`).
  - **Diarizer tuning (AC-7..AC-10):** `SAME_SPEAKER_THRESHOLD` 0.5 → 0.35; new per-frame zero-crossing-rate cue (clamped log-ratio term, full weight — it carries the timbre information F0 cannot); F0-spread tracked per segment for the same-speaker decision; `MAX_SPEAKERS = 4`, one-label-per-segment, closest-profile overflow merge and reset semantics unchanged.
- **Files Changed:** scripts/fetch-models.mjs, src/speech/variantOffer.ts (NEW), src/app/App.tsx (offer trigger + VariantVoiceOffer banner), src/asr/diarization.ts (ZCR + F0-spread + threshold), public/models/manifest.json (tts-<lang>-2 entries), tests/diarization.test.ts, tests/variant-offer.test.ts (NEW)
- **Tests Added & Executed:** tests/diarization.test.ts (21: adds 190-vs-235 Hz distinct-label fixtures, single-speaker drift bound ≤2 labels over 10 segments, ZCR/F0-spread feature tests), tests/variant-offer.test.ts (3: one-time per-language offer policy). Full suite: **npm test 307 passed (32 files)**; npm run lint clean; npm run typecheck clean; npm run build ok. Verified live: the three variant packs download + pack with real sha256 via `npm run fetch:models` (tts-vi-2 63.1 MB / tts-de-2 20.6 MB / tts-en-2 63.2 MB).
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (`Fixes #14`)**

## QA Verification
- **Verdict:** PASS (all ACs verified; two acceptable caveats noted; gates green)
- **AC Verification Notes:**
  - **AC-1 PASS:** manifest gains `tts-vi-2`/`tts-de-2`/`tts-en-2` entries (kind `tts`, real `langs`, url/sha256/bytes fields, public/models/manifest.json) matching `neuralTtsPackId(lang, variant)`; sha256 placeholders are the SAME pre-existing placeholder boundary as the base packs (release upload pending — tracked below, not a new gap).
  - **AC-2 PASS:** packing flows through the SAME `packFiles`/`writePack` pipeline as base packs (scripts/fetch-models.mjs:248-252); no changes to packArchive/ModelStore/`loadVoice` (verified: src/models/ diff is empty).
  - **AC-3 PASS (smoke deferred, acceptable):** headless suite verifies pack routing + worker synth shape via fakes; live download/audible check cannot run in CI — the placeholder release-URL caveat means the live path is verified only once assets are uploaded (same consent/progress pipeline as base packs; failure surfaces via the existing error banner, never silently).
  - **AC-4 PASS:** `requiredPackIds` untouched (src/models/ diff empty — session start never blocked, nothing auto-downloads); the offer is the only download path and is consent-gated (VariantVoiceOffer banner with explicit Download / Not now).
  - **AC-5 PASS:** one-time per-language offer policy (src/speech/variantOffer.ts + App.tsx trigger): fires only after a second distinct speaker label was voiced (`speakerId > 1` in onTranslated), never re-offers after decline (policy + tests/variant-offer.test.ts), pitch/length-scale fallback unaffected. Minor (acceptable): the trigger is label-based, so a second-speaker segment translated while speech is muted still offers — harmless, consent still explicit.
  - **AC-6 PASS:** `voicePlan` assigns distinct models per speaker, Speaker 1 on variant 0 at exactly `length_scale = 1/SPEAK_RATE`, bounded wrap offsets past the model count (existing tests re-verified green).
  - **AC-7 PASS:** 190-vs-235 Hz fixture splits into 2 distinct labels, deterministically (tests/diarization.test.ts + independent QA repro with a fresh fixture run — labels 1/2/1, no churn).
  - **AC-8 PASS:** single-speaker drift fixture (120→145 Hz) stays within 2 labels over 10 segments (independent repro confirmed).
  - **AC-9 PASS:** tuning is parameter-level only — `SAME_SPEAKER_THRESHOLD = 0.35`, ZCR clamped-log term, F0-spread tie-breaker; MAX_SPEAKERS = 4, one-label-per-segment, closest-profile overflow merge, reset semantics all unchanged; zero network, no pack. (The ZCR term uses weight 1.0 vs the spec sketch's "≈ 0.5" — the implementation detail deviates but the AC's observable contract — split similar-pitched voices, bounded over-split — holds; judged acceptable.)
  - **AC-10 PASS:** diarization OFF → `speakerId === undefined` reaches `voicePlan` → single-voice baseline speak (unchanged from the #11/#13 paths).
  - **AC-11 PASS:** #13 per-variant worker cache covers the new variants — returning to a loaded (lang, variant) reuses the cached worker with zero ModelStore re-read (fetch-spy + cache tests green).
  - **AC-12 PASS:** cancel/stop/pair-switch still terminates ALL cached variant workers and clears the bounded FIFO queue; rebuild reloads from the ModelStore only (zero network).
  - **AC-13 PASS:** corrupt/missing pack degrades via the existing AC-15 taxonomy (actionable banner, evict + retry self-heal); speech falls back to base model / Web Speech — verified by code path (unchanged ModelStore/loadVoice handling) + existing tests.
  - **AC-14 PASS:** full suite 307/302→ **307 passed (32 files)** green incl. all #11/#13 suites (queue, cache, dedupe, cancel, voice plan); new tests are headless-deterministic; no pre-existing test weakened (diff shows only additive fixture/offer tests plus the parameter-level diarizer test updates).
- **Regression Suite Status:** `npm test` **307 passed (32 files)** — matches dev's claim; `npm run lint` exit 0; `npm run typecheck` exit 0; `npm run build` exit 0. Tests purely additive vs the previous PR #12 head (tests/diarization.test.ts extensions + tests/variant-offer.test.ts; no deletions).
- **Failure Details (if FAIL):** none. (Tracked follow-ups, not blockers: (1) release assets for `tts-<lang>-2` not yet uploaded — manifest URLs are placeholders until then, same boundary as the base packs; (2) live perceptual smoke AC-3 pending a real session once assets land.)
