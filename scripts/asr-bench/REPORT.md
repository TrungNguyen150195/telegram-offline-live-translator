# ASR Benchmark Report — issue #51 (AC-ASR-2/3/4)

**Run of record:** `results.json` (all 4 arms × de+vi, one invocation) + `downstream.json`
(AC-ASR-3 translation battery). Corpus: `corpus.json` — 47 German clips (32 FLEURS read-speech
+ 10 podcast-style garble-class + 5 synthetic micro-fragments) + 20 Vietnamese FLEURS clips.
WER: the pinned `wer.mjs` (one tool for every arm). Methodology + artifact pinning: `README.md`.

## Headline numbers (corpus WER = total edit distance / total reference words)

| Arm | de WER | de garbled clips | de fragments (<5-word finals) | de p50/p95 latency* | vi WER | vi garbled | vi p50/p95* |
|---|---|---|---|---|---|---|---|
| **tinyasr beam=1 (control, today's config)** | **8.9%** | 1 | 4 | 5.29 s / 9.39 s | **7.5%** | 0 | 11.98 s / 27.50 s |
| tinyasr beam=4 | 8.6% | 1 | 4 | 5.65 s / 9.61 s | 7.7% | 0 | 11.90 s / 27.29 s |
| whisper base q5_1 | 22.7% | 2 | 5 | 0.40 s / 0.52 s | 40.0% | 4 | 0.45 s / 0.62 s |
| whisper small q5_1 | 9.6% | **0** | 5 | 0.66 s / 0.84 s | 22.3% | 1 | 0.75 s / 0.99 s |

\* Latency caveats: tinyasr arms = WASM decode wall-time (single-threaded, Node — the REAL C-API path,
excludes model load); whisper arms = native arm64 (brew whisper.cpp 1.9.6, Metal) wall time INCLUDING
model load per clip. **Neither is device latency** — AC-ASR-4(b) (≤2.5 s p50 / ≤4 s p95 for a 5 s
utterance on iPhone) is device-verified (AC-ASR-13). The tinyasr clips average ~15-25 s (FLEURS), so
a 5 s utterance would decode in ~1-2 s single-threaded WASM — comfortably inside (b), but measured,
not assumed, on device.

## Gate verdict (AC-ASR-4): **FAIL for BOTH languages — the upgrade does NOT ship.**

| Criterion | de | vi |
|---|---|---|
| (a) WER improves ≥ 30% relative vs beam=1 control | best challenger **beam=4: −3.6% relative** (8.9→8.6). whisper-small is 9.6% (+8% WORSE). | best challenger: none — beam=4 +0.3 pt, whisper-small +14.8 pt, base +32.5 pt — ALL worse. |
| (a-alt) ≥ 20% relative + #49 garble-class elimination | not met (no arm ≥ 20% rel) | not met |
| (b) device finalize latency ≤ 2.5 s p50 / 4 s p95 | n/a — gate already failed | n/a |
| (c) WebView memory ≤ +400 MB, no jetsam | n/a | n/a |

**The gate fails on criterion (a) alone, on both languages.** Per the adoption design the default
does NOT flip, and NO whisper integration is implemented this round (STOP condition honored).

## What the data actually says

1. **FLEURS read speech is tinyasr's home turf.** The control arm's 8.9% (de) / 7.5% (vi) matches
   upstream's claimed FLEURS numbers (7.7-9.4 / 6.2-6.8) — the benchmark pipeline is faithful.
   The #49 device garbles came from REAL podcast audio (spontaneous speech, far-field, codec
   artifacts) — conditions a read-speech corpus does not reproduce, even class-selected. The
   honest podcast-style proxy set scores near-perfectly for tinyasr (see below) — the fixed
   public corpus CANNOT demonstrate a whisper advantage on it.
2. **Podcast-style proxy set** (garble-class clips): avg per-clip WER — beam1 0.063, beam4 0.065,
   whisper-small 0.063 (TIED with the control), whisper-base 0.215. whisper-base garbles proper
   nouns ("Yosemite-Nationalpark" → "Joe Biden National Park", "Cochamó-Tal" → "Koucha-Motal");
   whisper-small reads the class clips as well as tinyasr does — but so does tinyasr, i.e. this
   corpus does not expose a whisper advantage anywhere.
3. **Micro-fragments (the "Und." class):** tinyasr silently DROPS the 0.3 s "Und." (empty final,
   WER 1.0 on that clip — no speech event) but gets the other 4 fragments exactly; whisper-small
   transcribes all 5 correctly (the only set where whisper clearly wins). Note: tinyasr's empty
   final on sub-0.5 s audio is endpointing behavior, not garble — in production these arrive as
   segments WITH context (the #49 problem is the SOLO-fragment policy, explicitly out of scope).
4. **Vietnamese: whisper is decisively worse at every scale** — exactly the OQ-3 suspicion
   (base-scale Vietnamese is among whisper's weakest languages; gibberish output, e.g.
   vi-fleurs-03: "Công viên bút da, lýt, vì kè…"). vi stays on tinyasr regardless of anything else.
5. **AC-ASR-3 downstream battery (Qwen3-1.7B, few-shot, temp 0.1; `downstream.json`):**
   - de→vi: tinyasr-transcript input → 3/4 spot-checks correct (de-fleurs-03/07, de-podcast-02);
     the 1 failure is a garbled-echo ("Scarefolding là…" — tinyasr misheard "Scaffolding" and the
     echo leaked into the translation). whisper-small-transcript input → 2/4 correct; its losses
     are INVENTED content (de-fleurs-03: "Verkehrsflüssen" → "các loại nhạc cụ" = music
     instruments; de-fleurs-07: "Luxus" → "xa lộ" = highway). ASR-reference (ceiling) input: 3/4
     (the reference's own de->vi spot-check inverted n. Chr. → "trước Công nguyên" — a #49-era
     0.6B-harness row; the 1.7B few-shot harness is better than the old reference row).
   - vi→de: tinyasr-transcript → 2/2 correct; whisper-base-transcript → 0/2 (gibberish in,
     invented out); the asr-reference row for vi-fleurs-03 is correct (the LLM is NOT the
     bottleneck when ASR is clean — consistent with #49).
6. **beam=4 (the cheap control arm):** −3.6% relative WER on de, flat on vi, ~+7% decode time.
   NOT enough to pass the gate; not worth a pack change by itself.

## Consequences / recommendations for the human (OQ-1/2/3)

- **OQ-1 (download size):** MOOT for now — no model is adopted; nothing new is downloaded. If the
  direction is revisited: whisper-small q5_1 is 190 MB/language, and the data says its FLEURS-de
  WER does not beat tinyasr anyway.
- **OQ-2 (quality vs latency):** Not reached — no arm passed quality. whisper-small's honest
  strengths this run: zero garbled clips on de and perfect fragment coverage; if a FUTURE corpus
  with real podcast audio shows ≥30% relative for small, latency (~0.66 s native per 15-25 s clip,
  incl. load) looks promising but MUST be re-measured as WASM on device.
- **OQ-3 (per-language rollout):** vi stays on tinyasr permanently unless a fundamentally better
  vi candidate appears (whisper loses by 15-32.5 pt). de: revisit ONLY with real-podcast-audio
  benchmarks — read-speech corpora cannot separate the arms (podcast-proxy set: control 0.063 vs whisper-small 0.063, tied).
- **Process recommendation:** the remaining lever for the ACTUAL #49 evidence is the
  short-segment merge/skip policy (explicitly out of scope here, follow-up issue) and a
  podcast-audio benchmark the user records on device (AC-ASR-14's methodology) — model swaps
  on read-speech WER are a dead end per this data.

## Reproduce
```sh
node scripts/asr-bench/corpus.mjs
node scripts/asr-bench/fetch-corpus.mjs
node --experimental-strip-types scripts/asr-bench/run.mjs --arms tinyasr-beam1,tinyasr-beam4,whisper-base-q5_1,whisper-small-q5_1 --langs de,vi
node scripts/asr-bench/downstream.mjs
```

---

# Round 2 — device-podcast (AC-ASR-14 honest input)

**The round-1 conclusion held: only REAL device-podcast audio can separate the arms — that audio now exists.**
Round 2 re-ran the SAME 4 arms with the SAME pinned `wer.mjs` over the new `device-podcast` class:
10 x 25 s clips of a German comedy/talk podcast played on MacBook **speakers** and re-captured by the
MacBook **mic** (acoustic chain, 16 kHz mono PCM16; real conversational speech + audience laughter).
Run of record: `results-device.json` + `downstream-device.json` (de→vi spot-checks). Manifest: the
`device-podcast` set in `corpus.json` (references + per-clip sha256 digests committed via
`device-corpus.mjs`; audio stays gitignored).

## ⚠️ MANDATORY caveat — read before ANY headline number below

**The references are whisper-small AUTO-DRAFTS of the device audio (user-approved as auto-generated
references for this round, not human-verified).** The whisper arms are therefore graded against
errors of their own model family: whatever whisper-small got wrong at draft time is "correct" in the
reference. **whisper WER on this class is optimistically biased; tinyasr WER is likely OVERSTATED.**
The whisper-small 0.0% below is not a transcription achievement — it is circularity (the reference
*is* whisper-small's output). Nothing in this round can be read as an absolute-quality claim for
any arm; only the tinyasr-vs-tinyasr comparison (beam1 vs beam4) is reference-independent in
*direction*, since both suffer the same reference bias.

## Headline (corpus WER over the 10 device-podcast clips, de)

| Arm | device-podcast WER | garbled clips | p50 / p95 latency* |
|---|---|---|---|
| **tinyasr beam=1 (control)** | **24.1%** | 1 | 12.4 s / 13.1 s |
| tinyasr beam=4 | 20.8% (**−13.7% rel**) | 1 | 13.0 s / 13.4 s |
| whisper base q5_1 | 23.3% (−3.3% rel) | 0 | 0.61 s / 0.81 s |
| whisper small q5_1 | 0.0% (−100% rel) — **CIRCULAR, see caveat** | 0 | 1.0 s / 1.1 s |

\* Latency caveats identical to round 1: tinyasr = single-threaded WASM decode wall-time in Node
(real C-API path); whisper = native arm64 wall time INCLUDING per-clip model load. Neither is
device latency (AC-ASR-4b/13).

Per-clip WER (clips in manifest order 01..10):
- tinyasr-beam1: 0.49 0.09 0.86 0.20 0.23 0.07 0.21 0.20 0.29 0.09
- tinyasr-beam4: 0.47 0.09 0.75 0.22 0.20 0.07 0.14 0.09 0.27 0.07
- whisper-base:  0.33 0.08 0.04 0.33 0.33 0.09 0.12 0.43 0.47 0.09
- whisper-small: 0.00 0.00 0.00 0.00 0.00 0.00 0.00 0.00 0.00 0.00 (circular — see caveat)

## Gate question for this round: does ANY whisper arm reach ≥30% relative de WER improvement over tinyasr-beam1 on THIS class?

- **whisper-base: NO** — 23.3% vs 24.1% is −3.3% relative, far below the 30% bar. On real
  conversational speech whisper-base is roughly TIED with the tinyasr control (round 1 on FLEURS:
  +155% relative WORSE) — but most of that "improvement" is the reference bias above, not the model.
- **whisper-small: formally yes (−100% rel) — but the number is DISQUALIFIED as gate evidence** by
  the mandatory caveat: the references ARE whisper-small drafts, so a near-zero WER is guaranteed
  by construction and says nothing about real quality. A credible whisper-small claim needs
  human-verified references (or a different model family's drafts as reference).
- **Gate verdict (round 2): NO-GO on this evidence.** No whisper arm demonstrates a real ≥30%
  relative improvement over the control on device-podcast audio once the reference circularity is
  discounted. What the round DID establish: (1) tinyasr degrades 8.9% (FLEURS) → 24.1% (device
  podcast) on real conversational speech — the #49 garble environment is real and large;
  (2) beam=4 helps −13.7% relative on this class (vs −3.6% on FLEURS) — a config-only lever, no
  new model, no new download; (3) whisper-base is competitive on conversational speech (unlike
  on read speech) — a whisper-small-vs-tinyasr comparison with human-verified references is the
  only remaining honest test.

## de→vi downstream spot-checks (downstream-device.json, round-1 harness binaries reused verbatim)

All 10 device clips × 3 inputs (asr-reference ceiling / tinyasr-beam1 / whisper-small) through
`harness_v6_prod` (Qwen3-1.7B-Q4, temp 0.1). Qualitative: translations of tinyasr hyps are
comparable in fluency to the asr-reference rows; tinyasr's conversational errors propagate
("Uni" → "Universe" in clip 10), whisper-small rows track the asr-reference rows closely —
expected, same circularity as above. No garbled-echo/invented-translation rows observed in
either arm on this set; MT is not the differentiator on this class.

## Scope notes

- Capture chain = MacBook speaker → MacBook mic, the available stand-in for true phone-mic
  far-field conditions (room reverberation + speaker distortion present; phone-specific
  codecs/AGC absent). AC-ASR-13 device verification still required before any flip.
- **vi control explicitly out of this round** (device clips are de-only; vi unchanged from round 1).
- Scripts-only round honored: `git diff main -- src` empty; changed files are `scripts/asr-bench/*`
  (+ `corpus.json`, `results-device.json`, `downstream-device.json`) and docs only.

## Reproduce (round 2)
```sh
node scripts/asr-bench/corpus.mjs                                        # includes device-podcast class
node --experimental-strip-types scripts/asr-bench/run-device.mjs         # 4 arms, de only
node scripts/asr-bench/downstream-device.mjs                             # de->vi spot-checks
```

---

# Round 3 — capture-completeness gate (issue #75)

Round 3 re-analyzes the SAME 4 arms over the SAME committed round-2 device-podcast
record (`results-device.json`) under the round-3 gate: **capture-completeness is the
PRIMARY metric, WER demoted to secondary.** No audio is re-decoded — the runner is a
pure analysis pass over the committed per-clip hypotheses and references.

## Gate (AC-ASR-4 as amended for round 3)

PRIMARY metric per arm (macro-averaged over the 10 device-podcast clips):

| Arm | sentenceCaptureRate (PRIMARY) | contentRecall (SECONDARY) |
|---|---|---|
| **tinyasr-beam1 (control)** | **91.4%** | **91.4%** |
| tinyasr-beam4 | 91.2% (−0.2 pt) | 91.2% (−0.2 pt) |
| whisper-base-q5_1 | 84.7% (−7.4% rel) | 84.7% (−7.4% rel) |
| whisper-small-q5_1 | **100%** (circular — refs ARE whisper-small drafts) | 100% (circular) |

Gate question: does ANY challenger reach ≥30% relative improvement in
capture-completeness over the tinyasr-beam1 control on THIS class?

- **tinyasr-beam4**: 91.2% vs 91.4% — statistically indistinguishable from the control.
- **whisper-base-q5_1**: 84.7% vs 91.4% — −7.4% relative, WORSE than the control.
- **whisper-small-q5_1**: 100% — **DISQUALIFIED as gate evidence by the reference
  circularity** (see the round-2 caveat: the references are whisper-small drafts of
  the device audio, so whisper-small trivially "recovers" everything its own family
  got right and everything the other arms got wrong).
- **Gate verdict (round 3): NO-GO for the whisper-swap integration round.** No arm
  beats the beam1 control by ≥30% relative on the primary metric; the only formally
  "perfect" arm is circular by construction.

---

# Round 3 — capture-completeness gate (issue #75)

Round 3 re-analyzes the SAME 4 arms over the SAME committed round-2 device-podcast
record (`results-device.json`) under the round-3 gate: **capture-completeness is the
PRIMARY metric, WER demoted to secondary.** No audio is re-decoded — the runner is a
pure analysis pass over the committed per-clip hypotheses and references.

## Gate (AC-ASR-4 as amended for round 3)

PRIMARY metric per arm (macro-averaged over the 10 device-podcast clips):

| Arm | sentenceCaptureRate (PRIMARY) | contentRecall (SECONDARY) |
|---|---|---|
| **tinyasr-beam1 (control)** | **91.4%** | **91.4%** |
| tinyasr-beam4 | 91.2% (−0.2 pt) | 91.2% (−0.2 pt) |
| whisper-base-q5_1 | 84.7% (−7.4% rel) | 84.7% (−7.4% rel) |
| whisper-small-q5_1 | **100%** (circular — refs ARE whisper-small drafts) | 100% (circular) |

Gate question: does ANY challenger reach ≥30% relative improvement in
capture-completeness over the tinyasr-beam1 control on THIS class?

- **tinyasr-beam4**: 91.2% vs 91.4% — statistically indistinguishable from the control.
- **whisper-base-q5_1**: 84.7% vs 91.4% — −7.4% relative, WORSE than the control.
- **whisper-small-q5_1**: 100% — **DISQUALIFIED as gate evidence by the reference
  circularity** (see the round-2 caveat: the references are whisper-small drafts of
  the device audio, so whisper-small trivially "recovers" everything its own family
  got right and everything the other arms got wrong).
- **Gate verdict (round 3): NO-GO for the whisper-swap integration round.** No arm
  beats the beam1 control by ≥30% relative on the primary metric; the only formally
  "perfect" arm is circular by construction.

## Round-3 capture-completeness table (device-podcast class, de, 10 clips x 4 arms)

Metrics (deterministic, order-insensitive, computed over the committed per-clip
hypotheses in `results-device.json`):

- **sentenceCaptureRate (PRIMARY gate metric)** — fraction of reference SENTENCES
  whose content tokens are >=60% contained in the arm hypothesis (fuzzy set
  containment, order-insensitive, after normalizeForWer).
- **contentRecall (SECONDARY)** — |set(refTokens) ∩ set(hypTokens)| / |set(refTokens)|
  per clip, macro-averaged over the 10 device-podcast clips.
- **contentRecallStrict (SECONDARY)** — same, restricted to non-stopword tokens.

| Arm | sentenceCaptureRate (PRIMARY) | contentRecall (SECONDARY) |
|---|---|---|
| **tinyasr-beam1 (control)** | **91.4%** | **91.4%** |
| tinyasr-beam4 | 91.2% (−0.2 pt) | 91.2% (−0.2 pt) |
| whisper-base-q5_1 | 84.7% (−7.4% rel) | 84.7% (−7.4% rel) |
| whisper-small-q5_1 | **100%** (circular — refs ARE whisper-small drafts) | 100% (circular) |

Gate question: does ANY challenger reach ≥30% relative improvement in
capture-completeness over the tinyasr-beam1 control on THIS class?

- **tinyasr-beam4**: 91.2% vs 91.4% — statistically indistinguishable from the control.
- **whisper-base-q5_1**: 84.7% vs 91.4% — −7.4% relative, WORSE than the control.
- **whisper-small-q5_1**: 100% — **DISQUALIFIED as gate evidence by the reference
  circularity** (see the round-2 caveat: the references are whisper-small drafts of
  the device audio, so whisper-small trivially "recovers" everything its own family
  got right and everything the other arms got wrong).
- **Gate verdict (round 3): NO-GO for the whisper-swap integration round.** No arm
  beats the beam1 control by ≥30% relative on the primary metric; the only formally
  "perfect" arm is circular by construction.
