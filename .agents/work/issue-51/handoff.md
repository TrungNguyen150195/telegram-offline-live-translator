# GitHub Issue #51 — Upgrade on-device ASR: bigger model to fix garbled words + micro-fragment errors
- **Type:** Requirement
- **Issue:** #51 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/51)
- **Branch:** `feat/issue-51-bigger-asr`
- **Current Stage:** QA (round 2 — device-podcast benchmark complete; gate NO-GO on round-2 evidence, see Dev Implementation Round 2; integration not started)
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY — the release/default decisions that genuinely need the human (download-size acceptance, quality-vs-latency preference, per-language rollout) are structured as a benchmark-gated adoption gate (AC-ASR-4) with safe defaults: the upgrade ships opt-in behind a flag and the default flips ONLY after the user signs off on the recorded benchmark report. See Open Questions.

### Research findings (evidence for the direction choice)
1. **Upstream tinyasr (github.com/dkaraush/tinyasr, HF `TelegramMessenger/TinyASR`, fetched this session):** upstream ships exactly **ONE model size per language group** — quantized INT4 Zipformer, ~30–38 MiB gzipped (~120 MiB RAM), `models.json` has exactly 40 entries (all version 10), **no larger acoustic variants exist** for de/vi. German ships inside `fr-de.tzf.gz` (~32.3 MB gz), Vietnamese as `vi.tzf.gz` (~35.1 MiB). Upstream FLEURS/CV17 claims: de WER 7.7/9.4, vi WER 6.8/6.2 — competitive on *read speech*, which is exactly why the podcast-session device evidence (#49, 304 persisted translations) shows the real-world gap. **The same WASM API accepts the same models only** — the "bigger tinyasr model" direction is **not available upstream**. The remaining tinyasr levers: `tinyasr_session_new(beam=…)` — our worker (`src/asr/tinyasr.worker.ts`) runs `beam=1, lowCpu=0`, while upstream's own benchmark numbers are measured in **beam=4 full-context second-pass** mode (~65× realtime even single-threaded WASM) — a free, unexplored quality arm; plus the optional ~700 KB `tinypar` paragraph model (we don't ship it; `mapTinyAsrEvents` ignores `replace` events defensively).
2. **whisper.cpp WASM:** model lineup (whisper.cpp README, memory table): tiny 75 MiB disk/~273 MB RAM, base 142 MiB/~388 MB RAM, small 466 MiB/~852 MB RAM, medium 1.5 GiB; q5_0 quantization ≈ 35–40% of fp16 (base-q5_0 ≈ 57–60 MB, small-q5_0 ≈ 181 MB — exact sizes verified at packaging time with `whisper.cpp quantize`). de+vi are both natively supported multilingual tasks. **Streaming feasibility:** whisper is chunk-based, but two production patterns map cleanly onto our `AsrCallbacks` (partial/commit): whisper.cpp's own `examples/stream` (sliding window with fixed step/length + VAD-triggered commit) and LocalAgreement-2 (overlapping windows, commit tokens agreed by consecutive decodes). **Constraints measured, not assumed:** multithreaded WASM needs cross-origin isolation — the current server/vite config sets **no COOP/COEP headers**, so the conservative plan is single-threaded WASM first; latency must be benchmarked on device (AC-ASR-4b), not asserted. Memory: after #49 the LLM runs NATIVELY outside the WebView, so the WebView budget (~1–1.5 GB ceiling) now hosts UI + tinyasr (~120 MB) + TTS + Bergamot — whisper-base fits with margin, whisper-small is risky.
3. **Chosen direction (primary): HYBRID finalize-upgrade** — keep tinyasr as the streaming/partial engine (partials + low latency unchanged), add whisper.cpp WASM (base q5_0 primary candidate; small q5_0 stretch, gated by the device benchmark) as the **finalize pass over the completed utterance**; benchmark the tinyasr beam=4 second-pass as a cheap control arm — if it already meets the quality gate, it may win on size/latency (30 MB vs 60–142 MB). This attacks exactly the recorded failure mode (garbled FINALS) without giving up true streaming partials. **Runner-up:** full whisper.cpp replacement — rejected for v1 (loses streaming partials, highest memory/latency risk). **Short-segment policy (merge/skip micro-fragments): SEPARATE issue** — it is orthogonal and cheap, but bundling it here would conflate model-quality and policy effects in the benchmark and bloat the review; it should land AFTER this issue so its thresholds can be tuned against the new fragment profile.

- **Summary / Expected vs. Actual:**
  - **Actual (post-#49, iPhone 14 Pro Max device QA, 304 persisted live translations):** clean sentences translate well with the Qwen3-1.7B engine, but the ASR layer is the quality bottleneck: (a) **garbled source text** ("Prof i-Frimsprachenunterricht", "Mut weiner", "vermutigt") that forces the LLM into hallucinated translations; (b) **micro-fragments** ("Und.", "Und da hatte ich.", "Noch ein paar.") translated solo → echoed German or invented Vietnamese. Root cause is the 31–35 MB tinyasr acoustic model running `beam=1` on real podcast audio.
  - **Expected:** a measurably better finalize transcription (fewer garbles/mis-recognitions) on a FIXED benchmark of recorded German and Vietnamese speech, at live-session latency and memory that stay inside the existing budgets, delivered through the unchanged pack pipeline (consent/resume/sha256) and behind the unchanged `AsrEngine`/`AsrCallbacks` interfaces so the pipeline, tests and all #42–#49 invariants are untouched.
  - **Grounding (code as of `0d132e9`):** `src/asr/engine.ts` defines `AsrEngine { feed, reset, dispose }` + `AsrCallbacks { onPartial, onFinal }` — every candidate plugs in behind it. `src/asr/real.ts` (`RealAsrEngine`) orchestrates the worker, buffers audio until `ready`, and maps events; `src/asr/tinyasr.worker.ts` pins `beam=1, lowCpu=0` and the tinyasr C-API surface; `src/asr/tinyasr.ts` maps commit→final (`finalizeText` punctuation pass, AC-CX-5) and ignores `replace`. Packs: `tinyasr-de/en/vi` (~34 MB) via the #46 ModelStore (streaming, incremental sha256, resume, consent); `requiredPackIds` includes `tinyasr-<from>` — session start must NEVER require the new pack (TTS-pack precedent in `packIds.ts`). The #49 evaluation infra to reuse: battery harness at `/tmp/llm-harness/` (`harness_v6_prod`, battery*.txt format: sentence → translation spot-check lines) + Qwen3 GGUFs at `/tmp/qwen3-0.6b-q4.gguf`, `/tmp/qwen3-1.7b-q4.gguf`.

### Acceptance Criteria

#### A. Benchmark & evaluation methodology (tooling, headless on Mac + scripted on device)
- [ ] **AC-ASR-1 (fixed benchmark set):** Given the quality evidence from #49, When the benchmark corpus is assembled, Then it is FIXED and committed as a manifest (clip id, source, language, reference transcript) with audio fetched by script (not committed binaries): ≥ 30 spoken German clips + ≥ 20 Vietnamese clips with reference transcripts (FLEURS test split de/vi, CC-BY-4.0 — or Common Voice 17, CC-0), PLUS ≥ 10 podcast-style German clips reproducing the #49 failure classes (proper nouns, compound nouns, idioms) and ≥ 5 micro-fragment-prone short utterances; every clip carries a reference transcript usable for WER and for translation spot-checks.
- [ ] **AC-ASR-2 (benchmark runner):** Given the corpus, When `scripts/asr-bench` (Node, headless) runs, Then it executes each candidate recognizer arm — (0) tinyasr `beam=1` control = today's config, (1) tinyasr `beam=4` second-pass, (2) whisper.cpp WASM base-q5_0, (3) optional whisper small-q5_0 — over the audio and emits per-arm: WER (pinned tooling: `jiwer` via a small Python step, or an equivalent edit-distance implementation in devDependencies — one tool, same number for every arm), garbled-word count, final-fragment count (< 5-word finals), and per-clip decode latency; the runner is deterministic and runnable in CI-relevant time.
- [ ] **AC-ASR-3 (downstream translation battery):** Given the transcriptions each arm produced, When they are fed through the #49 battery harness (`/tmp/llm-harness/harness_v6_prod` + `/tmp/qwen3-1.7b-q4.gguf`, de→vi and vi→de), Then the handoff records the same-audio comparison: translation spot-checks per clip (correct / garbled-echo / invented, the #49 taxonomy) for tinyasr-transcript vs candidate-transcript input.
- [ ] **AC-ASR-4 (adoption gate + decision record):** Given the benchmark results, When a candidate is proposed for a language, Then it is adopted ONLY if ALL hold on that language's set: (a) WER improves ≥ 30% relative vs the beam=1 control (or ≥ 20% with an explicit elimination of the #49 garble classes on the podcast clips), (b) on-device finalize latency for a 5 s utterance ≤ 2.5 s p50 / ≤ 4 s p95 (iPhone 14 Pro Max), (c) WebView peak memory increase ≤ 400 MB and no jetsam in a 10-min session alongside TTS + MT. The report, the chosen model per language and the rollout order are recorded in this handoff; **the default flips only after the user signs off on the report (OQ-1/OQ-2) — until then the upgrade is opt-in behind a flag (AC-ASR-9).**

#### B. ASR integration (vitest/headless — injectable worker boundary)
- [ ] **AC-ASR-5 (interface invariance):** Given the upgrade, When the new finalize engine is wired in, Then it lands behind the EXISTING `AsrEngine`/`AsrCallbacks` contract: `RealAsrEngine` remains the orchestrator (tinyasr partials unchanged; the FINAL text may come from the upgraded finalize pass), `src/asr/pipeline.ts` stays byte-identical, and no new engine concept leaks into the pipeline (partial → dimmed caption, commit → finalized segment, as today).
- [ ] **AC-ASR-6 (headless testability):** Given the worker/transport boundary, When tests run, Then the new whisper finalize path is driven by a scripted fake worker exactly like today's `AsrWorkerLike` pattern — a new `tests/whisper-asr.test.ts` (or extended `real-asr.test.ts`) covers: partials flow unchanged, final text substitution, fallback-to-tinyasr-final when the whisper worker errors/times out, reset/dispose hygiene (no worker leak, in-flight finalize dropped after `switchPair` — AC-8 stale-guard).
- [ ] **AC-ASR-7 (live latency preserved at contract level):** Given a live session, When the upgraded finalize runs, Then partial captions keep streaming from tinyasr with zero added latency (that path is untouched), the finalize pass adds at most one bounded decode per finalized utterance, and the existing provisional/timeout guards (AC-CX-4/AC-CX-8) apply unchanged — a slow finalize can never hang the pipeline beyond the existing MT timeout guard.
- [ ] **AC-ASR-8 (pack pipeline integration):** Given the chosen model, When it ships, Then it is a new manifest entry (e.g. `whisper-de-base-q5`, kind `asr`, real sha256 + bytes) downloaded/verified/resumed through the UNCHANGED #46 ModelStore (per-pack progress, consent flow, incremental checksum, corrupt-entry eviction); `requiredPackIds` is UNTOUCHED — the new pack is an optional add-on (TTS-pack precedent): a session must always start on tinyasr alone, with the whisper pack downloaded on demand (settings/consent) like TTS packs.

#### C. Rollout & coexistence
- [ ] **AC-ASR-9 (opt-in flag, per-language rollout, coexistence):** Given the adoption gate passed for German, When the build ships, Then the upgraded finalize is OFF by default (flag/localStorage opt-in) until the user flips the default after OQ-1/OQ-2 sign-off; enablement is per-language (German first per the #49 evidence; Vietnamese enabled only if its own benchmark arm passes AC-ASR-4); old tinyasr packs stay installed and functional (no forced re-download, no deletion); disabling the flag or deleting the whisper pack in settings reverts cleanly to today's behavior.
- [ ] **AC-ASR-10 (truthful indicator):** Given an active session, When the upgraded finalize is engaged, Then the UI/mode badge truthfully reflects the active ASR finalize engine (e.g. `ASR: whisper` vs `ASR: tinyasr`) — a swap is never silent, mirroring the #44/#49 engine-indicator rule.

#### D. Non-regression
- [ ] **AC-ASR-11 (suite + invariance):** Given the whole change, When CI runs, Then ALL existing suites stay green (42 files / 532 tests as of this branch), the tinyasr event mapping contract is unchanged (partial/commit/replace/eou, `finalizeText` AC-CX-5 punctuation pass), the pipeline invariants AC-CX-1..12 hold, stale-drop (AC-8), `onTranslated`/TTS exactly-once handoff and MT selection (#49 chain) are untouched, en pairs and the mock/demo path are unchanged.

#### E. Device verification (manual — iPhone 14 Pro Max, iOS 26; #44/#49 AC-…-11..14 pattern)
- [ ] **AC-ASR-12 (device memory):** Given a 10-minute live session with the upgraded finalize + TTS + MT, Then no jetsam/OOM occurs, WebView peak memory stays within the AC-ASR-4(c) budget, and no memory growth trend appears across utterances; measured numbers recorded in the handoff.
- [ ] **AC-ASR-13 (device latency):** Given a live podcast session, Then partial-caption latency is unchanged subjectively, finalize→translation latency is recorded (vs the AC-ASR-4(b) targets), and the live UX budget is not visibly regressed.
- [ ] **AC-ASR-14 (device quality re-run):** Given the upgraded build, When the #49 evidence methodology is repeated (persisted live translations analyzed with the garble/fragment taxonomy), Then the garbled-word rate and micro-fragment count are measurably reduced vs the recorded #49 baseline; results recorded in the handoff — this is the issue's exit criterion.

- **Edge Cases & Non-Regression Scope:**
  - **Non-regression (hard gates):** all 532 existing tests green; `src/asr/pipeline.ts` byte-identical; tinyasr partial path byte-identical (same worker, same event mapping); pack pipeline (#46) untouched except additive manifest entries; `requiredPackIds` unchanged; MT selection/fallback (#49) untouched; en pairs, mock/demo mode, TTS, consent and offline-banner flows unchanged; session start never requires the new pack.
  - **Edge cases to test/verify:** whisper hallucination on non-speech (known failure mode: repeated phrases on silence/music) → finalize only over windows where Silero VAD (already in the tinyasr pack) found speech; language mismatch (Vietnamese audio during a de session) → behaves as today (garbage-in tolerable, no crash); utterances longer than one decode window (> 30 s) → windowed finalize, never an unbounded buffer; whisper worker OOM/timeout mid-session → graceful per-utterance revert to tinyasr final (AC-ASR-6), session continues; pack download interrupted → existing resume semantics; whisper pack corrupt at load → ModelStore evicts → session continues on tinyasr with a visible error; low-storage device → clear error via the existing AppError/banner taxonomy; hot pair switch during an in-flight finalize → stale-drop (AC-8); device thermal/CPU pressure → decode latency degrades but partials keep flowing; `replace` events stay ignored (no tinypar in scope).
  - **Explicitly out of scope:** the short-segment merge/skip policy (separate follow-up issue — decided, see Research finding 3), cloud/online ASR (user-rejected), ASR for new languages, MT quality changes (#49 owns that), native (non-WASM) ASR via the Capacitor bridge (possible future direction if WASM memory/latency fails the gate), retraining/finetuning tinyasr.
- **Open Questions:** None blocking (the ACs embed safe defaults: opt-in until sign-off). The human is asked to decide, on the recorded benchmark report (AC-ASR-4), before the default flips:
  1. **OQ-1 (acceptable download size):** the ASR pack grows from ~34 MB to ~60 MB (base q5_0) / ~142 MB (base fp16) / ~181 MB (small q5_0) per language. Which ceiling is acceptable for the target users (download over cellular/consent flow)?
  2. **OQ-2 (quality-vs-latency preference):** if the benchmark shows materially better quality at finalize latency above the 2.5 s/5 s target — accept slower finals (fragments still stream) or keep tinyasr for that language?
  3. **OQ-3 (rollout confirmation):** German-first is assumed from the #49 evidence; Vietnamese adoption is explicitly benchmark-gated (Whisper's Vietnamese accuracy at base scale is historically among its weaker languages — tinyasr vi FLEURS 6.8 is strong). If whisper-vi loses its arm, vi stays on tinyasr — confirm this per-language outcome is acceptable.

## Dev Implementation
- **Root Cause / Design Approach:** benchmark-first per the BA spec. Built the FULL benchmark (AC-ASR-1/2/3) and ran the adoption gate (AC-ASR-4). **GATE VERDICT: FAIL for both languages** — per the AC-ASR-4 design and the Dev-stage instruction ("If the gate FAILS, STOP: report the numbers and do not integrate"), NO whisper integration was implemented (steps AC-ASR-5..10 intentionally NOT started; the benchmark + report are this round's deliverable).
- **Benchmark (scripts/asr-bench/, full numbers + reproduce steps in scripts/asr-bench/REPORT.md; run of record in results.json):**
  - Corpus (AC-ASR-1, committed `corpus.json`): 67 clips — 32 de FLEURS read-speech + 10 podcast-style garble-class (FLEURS clips CLASS-SELECTED for the #49 classes, classes recorded per clip; honest proxy — real podcast audio is not redistributable) + 5 micro-fragments (the REAL #49 fragment utterances, synthesized via macOS `say`/Anna 16 kHz — FLEURS contains NO sub-5-word clips, verified) + 20 vi FLEURS. Audio fetched by script into gitignored `fixtures/`; every clip sha256-pinned (`fixtures/sha256.txt`); FLEURS tars + whisper ggmls pinned in `README.md`. FLEURS quirk handled: the test TSVs carry multiple audio takes per transcription (862 de rows / ~347 unique) — the corpus dedupes by transcription.
  - Runner (AC-ASR-2, `run.mjs`): tinyasr arms run the REAL worker code path under Node (`node --experimental-strip-types` imports `src/asr/tinyasr.ts` + `src/models/packArchive.ts` — instantiateTinyAsr → tinyasr_load → tinyasr_session_new(beam) → push → finish → mapTinyAsrEvents, with the REAL packs). whisper arms shell out to `whisper-cli` (whisper.cpp 1.9.6 brew, native arm64) over the same 16 kHz wavs. WER: ONE pinned implementation (`wer.mjs`, tested in `tests/asr-bench-wer.test.ts`). Deviations documented in README.md: whisper quant is **q5_1** (upstream no longer ships q5_0; same family, base 59.7 MB); whisper runs NATIVE not WASM (no emscripten toolchain — quality numbers are model-property-identical, whisper latencies are Mac-native incl. load and are NOT device numbers).
  - **Results (corpus WER / garbled clips / fragment finals / p50-p95 latency):**
    - de: tinyasr-beam1 (control) **8.9%** / 1 / 4 / 5.29-9.39 s — tinyasr-beam4 **8.6%** / 1 / 4 / 5.65-9.61 s — whisper-base-q5_1 22.7% / 2 / 5 / 0.40-0.52 s — whisper-small-q5_1 9.6% / **0** / 5 / 0.66-0.84 s.
    - vi: tinyasr-beam1 **7.5%** / 0 / 0 / 11.98-27.50 s — beam4 7.7% — whisper-base 40.0% / 4 — whisper-small 22.3% / 1.
  - AC-ASR-3 (`downstream.mjs` → `downstream.json`): same-audio translation spot-checks through the #49 harnesses (harness_v6_prod de→vi few-shot / harness_v5_fewshot vi→de, Qwen3-1.7B). de→vi: tinyasr input 3/4 correct (1 garbled-echo: "Scarefolding"), whisper-small input 2/4 (losses are INVENTED content). vi→de: tinyasr 2/2, whisper-base 0/2.
- **Gate analysis:** the control's corpus WER matches upstream's own FLEURS claims (7.7-9.4 de / 6.2-6.8 vi) — the pipeline is faithful. FLEURS is READ speech (tinyasr's home turf); the #49 device garbles come from real podcast audio conditions a read-speech corpus does not reproduce even class-selected — the podcast-proxy set TIES (control 0.063 vs whisper-small 0.063 avg per-clip WER). No arm reaches the ≥30% relative improvement; beam=4 alone is −3.6% relative on de (real but far under the bar, ~+7% decode cost). Fragment class: whisper-small covers all 5 (tinyasr silently drops the 0.3 s "Und." — endpointing, and solo-fragment policy is out of scope). Vietnamese: whisper loses decisively at every scale (gibberish) — vi stays on tinyasr regardless.
- **Files Changed:** `scripts/asr-bench/{README.md,REPORT.md,corpus.mjs,corpus.json,fetch-corpus.mjs,run.mjs,downstream.mjs,wer.mjs,wav.mjs,results.json,downstream.json}`, `.gitignore` (scripts/asr-bench/fixtures/), `tests/asr-bench-wer.test.ts`. NO src/ changes; `src/asr/pipeline.ts` byte-identical; `requiredPackIds` untouched.
- **Tests Added & Executed:** `tests/asr-bench-wer.test.ts` (6 tests: WER normalization incl. umlauts/ß/diacritics, levenshtein sub/del/ins, clipWer conventions incl. the pinned no-number-normalization rule, fragment/garble classifiers). Full suite: 44 files / 538 tests green (532 + 6).
- **GitHub PR:** PENDING (no PR opened this round — benchmark-only deliverable; integration not started, gate failed).
- **Device-QA expectations (next round, if the human still wants device data):** AC-ASR-12/13/14 are moot until a candidate passes the headless gate; the useful device action is recording real podcast-audio benchmarks per AC-ASR-14's methodology (the only corpus class that can separate the arms).

## QA Verification

**QA stage (benchmark round):** Independently verified the benchmark artifacts and re-derived the negative result's trustworthiness — the primary risk checked was a misconfigured challenger arm producing a false negative. Diff base: origin/main merge-base `78cf47f`. Prose not trusted; everything below re-derived from artifacts or re-executed.

### Verdict: **PASS — the negative result (gate FAIL for both languages) is TRUSTWORTHY.** No misconfiguration found.

### 1. Benchmark faithfulness — RE-EXECUTED this session
- **tinyasr beam=1 control re-run (6 clips: 3 de + 1 frag + 2 vi):** 5/6 clips reproduce **byte-identical** hypText and identical WER (de-fleurs-01 0.0385, de-fleurs-03 0.0, de-podcast-01 0.0714, de-frag-01 1.0, vi-fleurs-01 0.0). 1 vi clip (vi-fleurs-03) shows a small nondeterminism: recorded WER 0.1795 vs 0.1538 on re-run ("Lít. Ve. Lake" vs "Lít Valet" segmentation drift). **The recorded value is the WORSE one** — the run of record does not flatter the control arm, so this does not undermine the negative result (whisper-vi is 40.0% vs control 7.5%).
- **whisper-base re-run (same 6 clips):** **all 6 clips byte-identical** hypText + identical WER (whisper decode is deterministic; full reproduction confirmed).
- **Whisper invocation audited against whisper.cpp conventions** (`run.mjs`): `whisper-cli -m <ggml> -f <16kHz wav> -l <de|vi> -nt` — correct language flag, **no `--translate` (default off → transcribe, not translate)**, multilingual model files (not `.en`), correct `-nt` output handling, sha256-verified models (recomputed: base-q5_1 `422f1ae4…`, small-q5_1 `ae85e4a9…` — both match README pins; the FLEURS test tars also recomputed and match: de `e86b42df…`, vi `b3592612…`). No initial_prompt — applied equally to every arm; **not a confound** because whisper-small achieves 10.8% de-fleurs WER with the *identical* invocation (a broken config would break both models).
- **Manual transcription spot-check (3 clips vs references/audio-derived text):** whisper-base de errors are classic base-scale word mistakes, NOT misconfiguration signatures — no language confusion, no English bleed, no repetition/hallucination loops, no translate-mode output ("Löhnen Rudel" for "Löwenrudel", "Großgatzen" for "Großkatzen", "Verkehrsflösen", "bei Minuten" for "beim Benutzen"). vi: vi-fleurs-07 is close (0.20, diacritic slips: "công bân" for "công binh"); vi-fleurs-03 is genuine gibberish ("Công viên bút da, lýt, vì kè…") — the documented whisper-base long-clip Vietnamese failure, consistent with OQ-3's suspicion. **22.7% de / 40.0% vi is plausible model capability, not a setup artifact.**

### 2. WER tooling — verified + hand-computed
- `wer.mjs` pinned convention: normalize (lowercase, apostrophe-contractions kept as ONE word, punctuation/symbols stripped, whitespace collapsed, umlauts/ß/diacritics preserved, **no number normalization** — documented, applied identically to all arms) → Levenshtein over word arrays → `clipWer` per clip → corpus WER = **summed edit distance / summed reference words** (confirmed in both `wer.mjs` and `run.mjs` `summarize`). 6 tests in `tests/asr-bench-wer.test.ts` cover the convention incl. the number-normalization rule.
- **Independent hand-compute** (my own DP implementation, NOT importing wer.mjs): de-podcast-01, tinyasr-beam1 → refWords=28, distance=2 ("Scarefolding" sub + "neuartigen" insertion... net 2), WER=2/28=0.0714 — **exact match** with the committed results.json. All 8 arm aggregates in results.json recomputed from their per-clip entries: **8/8 AGG-MATCH** with the REPORT headline numbers (8.93→8.9, 8.61→8.6, 22.74→22.7, 9.56→9.6, 7.55→7.5, 7.72→7.7, 39.97→40.0, 22.30→22.3).

### 3. Control-arm sanity (apples-to-apples)
- Same FLEURS **test** split: corpus references verified **byte-exact** against the source TSV `transcription` column for de (fleursId 1855) and vi (fleursId 1831); the multi-take quirk (id 1855 appears with 3 wav files) is real and the corpus dedupes by transcription as documented.
- de-fleurs-only control WER = **9.6%** vs upstream claimed 7.7–9.4 (0.2 pt above the top of the range); vi 7.5% vs 6.2–6.8. The gap is explained and documented in the REPORT: upstream's numbers are measured with **beam=4 full-context second-pass**, ours with beam=1 (today's config); plus our normalization pins contractions/numerals. Same split, same per-arm normalization → apples-to-apples modulo the documented beam-mode difference (which, if anything, UNDERSTATES the challenger's best case — and beam=4 was benchmarked separately anyway: 8.6% de).

### 4. STOP condition (scope) — HONORED
- `git diff 78cf47f..HEAD -- src` → **empty** (0 changed lines; `src/asr/pipeline.ts` byte-identical, `requiredPackIds`/`packIds.ts` untouched). Changed files: `scripts/asr-bench/*` (9), `tests/asr-bench-wer.test.ts`, `.gitignore` (+1 line, `scripts/asr-bench/fixtures/`), handoff. Gate verdict recorded as FAIL; no whisper integration, no AC-ASR-5..10 work started — exactly the required STOP.

### 5. Regression Suite Status (fresh runs, this session)

| Gate | Result |
|------|--------|
| `npm test` | PASS — **45 files / 538 tests green** (538 matches the dev record; file count is 45 = 44 existing + 1 new `asr-bench-wer.test.ts` — the "44 files" figure in the round brief counts the pre-existing set) |
| `npm run lint` | PASS (exit 0) |
| `npm run typecheck` (`tsc --noEmit`) | PASS (exit 0) |
| `npm run build` (vite) | PASS (~12 s) |

### 6. Report quality
- `scripts/asr-bench/REPORT.md` + `results.json` (4 arms × de+vi, per-clip + aggregates, 0 decode errors) + `downstream.json` (AC-ASR-3 rows incl. asr-reference ceiling rows) + `corpus.json` (committed manifest: 67 clips — 32 de-fleurs + 10 de-podcast class-selected with classes + 5 de-frag + 20 vi-fleurs; corpus generator verified **deterministic**: regenerated byte-identical vs the committed manifest) all exist and agree.
- Artifact pinning verified by recomputation: both whisper ggml shas and both FLEURS tar shas match README.md exactly; `fixtures/sha256.txt` carries all 67 clip digests; audio is gitignored and re-fetchable via the pinned-source `fetch-corpus.mjs`.
- Licenses noted (FLEURS CC-BY-4.0, whisper.cpp ggml Apache-2.0/MIT, synthesized frags local) and the three deviations (q5_1 vs q5_0, native vs WASM runtime, synthesized micro-fragments) are documented, not silent.

### AC verification matrix (benchmark-round scope)
| AC | Verdict | Note |
|----|---------|------|
| AC-ASR-1 | PASS | 67-clip committed manifest, sources pinned, refs verified against FLEURS TSV, dedupe handled, frag class honestly synthesized |
| AC-ASR-2 | PASS | Runner re-executed faithfully; one pinned WER tool for all arms; per-clip WER/garble/fragment/latency emitted; deterministic |
| AC-ASR-3 | PASS | `downstream.json` same-audio battery rows through the #49 harnesses incl. asr-reference ceiling rows |
| AC-ASR-4 | N/A (gate = FAIL, correctly recorded) | Criterion (a) fails for every challenger on both languages; (b)/(c) correctly not claimed |
| AC-ASR-5..11 | NOT STARTED (correct) | No src/ changes exist; integration intentionally not begun per the STOP instruction |
| AC-ASR-12..14 | N/A | Device rounds are moot until an arm passes the headless gate |

### Discrepancies / observations (non-blocking)
1. **tinyasr vi nondeterminism** on one clip (recorded 0.1795 vs re-run 0.1538 — recorded is worse). Single-clip ±0.03 WER on a 39-word clip; cannot flip any gate decision; no action needed for this round.
2. `run.mjs` `summarize()` declares the `clips` key twice (the per-clip array overwrites the count) — cosmetic; aggregates unaffected.
3. whisper arms ran **native arm64, not WASM**, and with greedy (default) decoding — both documented in README/REPORT; the gate fails by 13+ WER points on de, far beyond what beam/quant tuning could plausibly recover for base (small, same config, reaches 10.8% de-fleurs).
4. No PR this round — matches the dev note (benchmark-only deliverable, gate failed).

---

## Dev Implementation — Round 2 (device-podcast benchmark)

- **Branch:** `feat/issue-51-device-podcast` (off `main`)
- **Stage:** Benchmark round 2 complete — gate NO-GO on this evidence (reference circularity); integration still NOT started
- **Round scope honored:** scripts-only; `git diff main -- src` empty (0 lines). No PR existed for round 1; this round ships the round-2 benchmark addendum as a PR for QA review.

### Inputs (all pre-existing, verified — none re-created)
- `scripts/asr-bench/fixtures/device-podcast/`: `de-podcast-01..10.wav` (25 s, 16 kHz mono PCM16, MacBook-speaker → MacBook-mic acoustic capture) + `de-podcast-01..10.txt` (whisper-small auto-drafts, user-approved as auto-generated references) + `sha256.txt`. All 10 wav digests re-computed and matched `sha256.txt` exactly (and are pinned as committed constants in `device-corpus.mjs`, re-verified on every corpus regeneration).
- Pinned whisper models `/tmp/whisper-models/ggml-{base,small}-q5_1.bin` — shas recomputed, match README pins (`422f1ae4…`, `ae85e4a9…`).
- tinyasr packs: reused `public/models/tinyasr-de.pack` + `public/wasm/tinyasr.wasm` (the round-1 ModelStore assets — figured from `run.mjs`, which loads them directly; no fetch needed, nothing missing locally).

### Method
1. `device-corpus.mjs` (NEW) — committed single source of the `device-podcast` class: 10 clips, references + per-wav sha256 pinned as constants (manifest deterministic + regenerate-safe WITHOUT local fixtures; local wavs digest-verified on regeneration). `corpus.mjs` imports it and appends the set → `corpus.json` now 77 clips (de: 57, vi: 20; bySet adds `device-podcast: 10`). Regenerated twice → byte-identical (sha `8865f1b9…`).
2. `run-device.mjs` (NEW) — round-2 runner following `run.mjs` patterns (same tinyasr C-API path via `node --experimental-strip-types`, same `whisper-cli` 1.9.6 invocation, same pinned `wer.mjs`, same record/summarize shape), device-podcast class only, de only, all 4 arms → `results-device.json` (merges partial `--arms` re-runs, like run.mjs). Round-1 `results.json` untouched.
3. `downstream-device.mjs` (NEW) — de→vi spot-checks on the device hyps through the round-1 `harness_v6_prod` #49 harness binary (Qwen3-1.7B-Q4) — reused verbatim, feasible, no blockers → `downstream-device.json` (10 clips × 3 inputs: asr-reference ceiling / tinyasr-beam1 / whisper-small).

### Results (corpus WER, device-podcast class, de)
| Arm | WER | garbled | p50/p95 latency |
|---|---|---|---|
| tinyasr-beam1 (control) | **24.1%** | 1 | 12.4 s / 13.1 s |
| tinyasr-beam4 | 20.8% (−13.7% rel) | 1 | 13.0 s / 13.4 s |
| whisper-base-q5_1 | 23.3% (−3.3% rel) | 0 | 0.61 s / 0.81 s |
| whisper-small-q5_1 | 0.0% — **CIRCULAR** | 0 | 1.0 s / 1.1 s |

**MANDATORY caveat (prominent in REPORT.md): the references are whisper-small auto-drafts** — whisper arms are graded against their own model family's errors (whisper WER optimistically biased, tinyasr WER likely OVERSTATED). whisper-small's 0.0% is the reference circularity, not quality.

### Gate verdict (round 2): **NO-GO for whisper on this evidence**
- whisper-base: −3.3% relative — fails the ≥30% bar outright.
- whisper-small: formally −100% relative but DISQUALIFIED as gate evidence by the reference circularity.
- Established instead: tinyasr degrades 8.9% (FLEURS) → 24.1% (real podcast audio) — the #49 environment is real; beam=4 is a config-only −13.7% rel lever; whisper-base is competitive on conversational speech (unlike read speech). Only an honest whisper-small-vs-tinyasr comparison with HUMAN-verified references can settle the whisper question.
- vi control: explicitly out of this round (de-only device clips).

### Regression gates (fresh runs, this session)
| Gate | Result |
|---|---|
| `npm test` | PASS — 47 files / 593 tests green (incl. `asr-bench-wer.test.ts`; main advanced past round-1's 538 via other merged issues) |
| `npm run lint` | PASS |
| `npm run typecheck` | PASS |
| `npm run build` | PASS |

### PR
- `[#51] Round 2 — device-podcast benchmark (real podcast audio, 4 arms)` — refs #51 (no "Closes"), READY for QA.

---

## QA Verification — Round 2 (device-podcast benchmark)

**Verdict: PASS — the NO-GO is trustworthy and correctly derived.** Independently re-derived this session; prose not trusted, everything below re-executed or recomputed from artifacts.

### 1. Independent WER recomputation (fresh `run-device.mjs` re-run, this session)
- Re-ran `run-device.mjs --arms tinyasr-beam1,whisper-base-q5_1` over the local fixtures and recomputed the corpus WERs from the per-clip distances (independent arithmetic, not trusting the runner's `summarize`):
  - tinyasr-beam1: recorded **24.1%** — recomputed from fresh per-clip data **24.53%** (dist 118/481). Drift vs recorded = tinyasr WASM nondeterminism (see 3), direction unaffected.
  - whisper-base-q5_1: recorded **23.3%** — fresh re-run **byte-identical** on all 10 hypTexts, corpus WER exactly **0.232848** — fully deterministic, CONFIRMED.
  - whisper-small-q5_1: **0.0% — reference circularity**, correctly DISQUALIFIED as gate evidence in REPORT.md/PR (the gate does NOT rest on it; the whisper-base −3.3% rel failure alone decides NO-GO).
  - Relative improvements recomputed: beam4 vs beam1 = **−13.8% rel** (reported −13.7%, rounding); whisper-base vs beam1 = **−3.4% rel** (reported −3.3%) — both far below the ≥30% AC-ASR-4(a) bar. **NO-GO stands.**
- Latency figures (control 12.4/13.1 s, beam4 13.0/13.4 s, base 0.61/0.81 s p50/p95) match the recorded results.

### 2. Manifest integrity — VERIFIED
- All 10 device-podcast wav sha256 digests recomputed from the local fixtures: **10/10 match** the pins committed as constants in `device-corpus.mjs`.
- `corpus.json` regeneration via `corpus.mjs`: **byte-identical** (deterministic; 77 clips = 32 de-fleurs + 10 de-podcast + 5 de-frag + 20 vi-fleurs + 10 device-podcast).

### 3. Determinism within tolerance
- tinyasr arms: small per-clip drift on re-run (4/10 clips, corpus WER 24.12% → 24.53%, ±0.4 pt) — same class of nondeterminism as round 1, does not flip any comparison (whisper-base vs control gap is ~0.8 pt, conclusion "roughly TIED" unchanged).
- whisper arms: fully deterministic (byte-identical hypTexts on re-run).

### 4. Circularity handling — CORRECT
- The whisper-small 0.0% is explicitly flagged as circular in REPORT.md round-2, results-device.json `referenceCaveat` metadata, the handoff, and the PR body.
- The gate verdict rests on whisper-base failing criterion (a) (−3.3% rel vs the ≥30% bar), not on the circular 0.0%.

### 5. Fresh regression gates (this session)
| Gate | Result |
|------|--------|
| `npm test` | PASS — 47 files / 593 tests green |
| `npm run lint` | PASS |
| `npm run typecheck` | PASS |
| `npm run build` | PASS |

### 6. Defects found (non-blocking)
1. `downstream-device.json` is **invalid strict JSON**: a literal `\n` (backslash + n, 2 chars) was appended after the final `}` by the writer. Content is intact once the trailing 2 chars are trimmed; all strict parsers reject the file as committed. Fix the writer in a follow-up.
2. tinyasr beam-1 nondeterminism (±0.4 pt corpus WER across runs) — documented round-1 behavior, no action for this round; noted for future gate runs (report p50/p95 over ≥2 runs if a future gate is close to the bar).

### Round-2 conclusion
The NO-GO is correctly derived: no whisper arm demonstrates a real ≥30% relative de-WER improvement on device-podcast audio once the reference circularity is discounted; whisper-base is ~tied with the control (−3.4% rel), whisper-small is disqualified as gate evidence, and beam=4 (−13.7% rel) is a config-only lever far under the bar. **Round verdict: PASS; adoption gate: NO-GO — no integration this round, default does not flip.**
