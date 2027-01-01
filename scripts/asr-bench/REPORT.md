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
