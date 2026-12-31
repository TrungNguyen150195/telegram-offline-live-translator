# GitHub Issue #16 — Neural synth crash (OrtRun Gather OOB) on vi variant voice
- **Type:** Bug
- **Issue:** #16 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/16)
- **Branch:** additional commits on PR #12 branch `feat/issue-11-per-speaker-voices` (PR body will gain `Fixes #16`)
- **Current Stage:** DEV
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY

- **Summary / Expected vs. Actual:**
  - Expected: every finalized translated line is spoken by its speaker's neural voice; on failure the error identifies the failing pack and the session degrades gracefully.
  - Actual: OrtRun ERROR_CODE 2, Gather node '/enc_p/emb/Gather' indices OOB (idx=136, valid [-130,129]) — banner + system-voice fallback. Pair de->vi; failing voice tts-vi-2 (vi_VN-25hours_single-low); base vi_VN-vais1000-medium unaffected.

- **Root cause — CONFIRMED and refined (piper-tts-web 1.1.2 internals):**
  - `PiperWebEngine.generate(text, voice, speaker)` = `phonemizeRuntime.phonemize(text, voiceData)` → `onnxRuntime.generate(phonemeResult, ...)`; `OnnxRuntime.generate` feeds `result.phoneme_ids` straight into the int64 input tensor. There is NO tokenization step against `phoneme_id_map` anywhere in piper-tts-web.
  - `PhonemizeWebRuntime.phonemize()` runs the piper_phonemize WASM (with its bundled espeak-ng data), which emits raw espeak phoneme codes as `phoneme_ids`; the JS side only builds a reverse id→symbol `phonemes` array from `phoneme_id_map` (for IPA/expressions) and spreads the raw ids through unchanged.
  - So ID validity depends entirely on the espeak-ng data pinned inside `piper_phonemize.wasm/.data` matching what each voice model was trained with. 25hours-single-low (phoneme map = 130 entries, max id 129) receives newer espeak codes (e.g. 136 — stress/tone-boundary codes) → the encoder embedding `Gather` reads OOB → OrtRun ERROR 2. Upstream confirms this crash class: rhasspy/piper #104/#124 (German thorsten-LOW, same Gather OOB; upstream "fix" was a retrained/remapped model — a model↔espeak-data mismatch, not bad text) and rhasspy/piper #60 (Vietnamese phoneme problems: tones dropped in training, imperfect espeak vi phonemes).
  - Key for the fix: `PiperWebEngine` takes `phonemizeRuntime` as an injectable object with a single `phonemize(text, voiceData)` method — a guarded wrapper in our worker can post-filter `phoneme_ids` against `phoneme_id_map` before the result reaches ONNX. No library patch needed.

- **BA decisions (grounded above):**
  1. Guard policy: DROP out-of-map ids; REJECT only when degenerate (filtered sequence empty, or > 20 % of ids dropped — i.e. model and shipped espeak data fundamentally incompatible). Dropping keeps speech working with possibly imperfect pronunciation (trade-off already accepted in #14); rejecting every occurrence would permanently degrade speaker 2 to the system voice and defeat the per-speaker feature the pack ships for.
  2. Keep tts-vi-2 = 25hours-single-low + guard; do not swap. rhasspy has exactly THREE vi voices: vais1000 (medium, female — our unaffected base), 25hours-single-low (the ONLY male vi voice), vivos-x_low (female, also publicly broken per AACTools/rust-tts-wrapper #220, lowest quality). Swapping means losing the only male vi voice; guard + human perceptual smoke test (tone correctness on e.g. "xã / hỏi / ngã") is the only path that keeps audible speaker distinctness for vi. If QA fails the perceptual bar, drop the vi variant (fallback to #11 AC-9 offsets) instead of swapping to vivos. Non-blocking open question below.
  3. Observability: worker errors must carry the failing pack id / variant; the guard logs its per-synth drop count so QA can distinguish rare drops from fundamental incompatibility.

- **Acceptance Criteria:**
  - [ ] AC-1 (observability): Given a neural synthesis failure for a loaded voice, When the worker reports the error and App shows the banner, Then the message identifies the failing pack id / voice variant (e.g. "tts-vi-2 (vi_VN-25hours-single-low)") and the banner keeps the existing dismissible fallback wording — the failing voice is never anonymous.
  - [ ] AC-2 (guard, drop): Given a voice whose `phoneme_id_map` lacks codes the phonemizer emits, When synthesis runs, the guard filters out-of-map ids from `phoneme_ids` (and the reverse-mapped `phonemes` array) before the ONNX call, so OrtRun never receives OOB indices and audio is produced — proven by a deterministic headless test: config with a deliberately small `phoneme_id_map` + a phonemize fake emitting out-of-range ids → filtered sequence, no throw, synth path continues.
  - [ ] AC-3 (guard, reject-when-degenerate): Given a phonemized sequence that filtering would empty, or where > 20 % of ids are out-of-map, When synthesis runs, Then the guard rejects with a clear error naming the pack id and drop statistics; the utterance falls back to Web Speech via the existing `onSynthesisError` path and the #13 queue/worker continue normally.
  - [ ] AC-4 (guard shape): The guard is a pure, headless-testable unit (e.g. an exported `filterPhonemeIds(ids, phonemeIdMap)` or a `GuardedPhonemizeRuntime` wrapper passed as `PiperWebEngine`'s `phonemizeRuntime` in the worker). No library fork, no new dependency, no network access added (zero-cloud intact); it must not alter length_scale handling or the per-synth override semantics from #11/#13.
  - [ ] AC-5 (no false positives): Given healthy voices (the three base configs) with in-map phoneme sequences, the guard drops zero ids and synthesis output is unchanged (headless test with in-map fixtures passes identically to pre-fix).
  - [ ] AC-6 (degradation taxonomy unchanged): Guard rejections and Ort failures map to the existing AC-15 taxonomy (dismissible actionable banner + Web Speech fallback for that utterance only); the #13 queue keeps processing later lines; no crash and no line loss beyond the documented overflow rule.
  - [ ] AC-7 (load observability): Given a corrupt or incompatible pack, load and synth failures both name the pack id / variant; corrupt entries are still evicted and retry self-heals (existing behavior).
  - [ ] AC-8 (keep/swap verification gate): With the guard in place, a dev/QA smoke test on tts-vi-2 synthesizes the failing sentence class plus a tone-sensitive Vietnamese word set with no Ort errors; a human perceptual check then decides keep-vs-drop. If the perceptual bar fails, the fallback is removing the tts-vi-2 offer/pack (single vi voice + #11 AC-9 offsets) — NOT swapping to vivos-x_low.
  - [ ] AC-9 (non-reg, #11): per-speaker mapping, Speaker-1 baseline, wrap offsets, diarization labels/toggle unchanged.
  - [ ] AC-10 (non-reg, #13): bounded FIFO queue (cap 3, oldest-evicted overflow), dedupe at synthesis start, per-variant worker cache, epoch/cancel true-abort unchanged.
  - [ ] AC-11 (non-reg, #14/#15): variant-offer gating (base-installed precondition, once-per-language, consent, decline keeps Web Speech) unchanged; the guard never triggers offers or downloads.
  - [ ] AC-12 (non-reg, #10 + zero-cloud): no changes to `requiredPackIds`, no auto-downloads, speak path stays zero-network; the existing ~307-test suite passes; new guard tests are headless-deterministic via the existing injectable seams.

- **Edge Cases & Non-Regression Scope:**
  - The guard is per-loaded-voice (uses the currently loaded config's map), never global — OOB codes affect only specific models.
  - BOS/EOS/padding ids are part of `phoneme_id_map`, so map-based filtering never strips them.
  - 25hours-single-low was trained with the Vietnamese tone-dropping bug (rhasspy #60): imperfect tones are a perceptual-QA matter, not a crash; model retraining is out of scope.
  - The guard must be active on every synthesis path (first synth after load, post-cancel rebuild, per-variant cache rebuild) — living in the phonemize wrapper covers all of them.
  - Non-regression scope: #11–#15 ACs, issue #10 consent policy, AC-15 error taxonomy, worker cache/length_scale semantics, zero-cloud, existing ~307 tests.

- **Open Questions (non-blocking; recommendations stated):**
  1. Keep-or-swap tts-vi-2: recommended default = keep 25hours-single-low + guard, gated on the AC-8 human perceptual smoke test; if the perceptual bar fails, drop the vi variant (fallback to #11 AC-9 offsets) rather than swap to vivos-x_low (publicly broken, lowest quality). No alternative male vi voice exists in rhasspy/piper-voices.
  2. Drop/reject threshold: recommended default — always drop; reject only when the filtered sequence is empty or > 20 % of ids were dropped. The exact percentage is a dev-tunable constant, not a business rule.

## Dev Implementation
- **Root Cause / Design Approach:**
  - **Guard (AC-2..AC-5):** NEW `src/speech/phonemeGuard.ts` — `guardPhonemeIds(ids, validIds)` drops out-of-map ids pre-ONNX (BOS/EOS/pad preserved — they are part of the map); degenerate sequences (empty after filtering, or > 20% ids dropped — `MAX_DROP_FRACTION`) reject with a clear error naming the drop statistics. `neural.worker.ts` wires it around `PiperWebEngine`'s `phonemizeRuntime` (guarded wrapper filtering `phoneme_ids` + the reverse-mapped `phonemes` array before the result reaches the ONNX call) — no lib fork, no new deps, no network (zero-cloud intact), length_scale/per-synth override semantics untouched.
  - **Observability (AC-1/AC-7):** the worker load message carries the pack id (`neural.ts` threads it; e.g. `tts-vi-2`), worker errors are prefixed with it, so the App banner / QA logs identify WHICH voice failed; load failures (main thread) already name the pack id.
- **Files Changed:** src/speech/phonemeGuard.ts (NEW), src/speech/neural.worker.ts (guard wiring + error pack id), src/speech/neural.ts (pack id threading)
- **Tests Added & Executed:** tests/phoneme-guard.test.ts (9): in-map pass-through, out-of-map drop (AC-2), BOS/EOS/pad never stripped, degenerate rejection + drop statistics (AC-3), healthy-voice zero drops (AC-5), pack-id observability format (AC-1/AC-7). Full suite: **npm test 325 passed (34 files)**; npm run lint clean; npm run typecheck clean; npm run build ok.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/12 (`Fixes #16`)**

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
