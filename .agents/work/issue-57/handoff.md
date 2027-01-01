# GitHub Issue #57 — Adopt Qwen3-4B Q4_K_M as the on-device MT LLM pack
- **Type:** Requirement
- **Issue:** #57 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/57)
- **Branch:** `feat/issue-57-qwen3-4b-pack`
- **Current Stage:** QA | READY_FOR_MERGE | BLOCKED
- **QA Retry Count:** 0 / 2

## BA Specification
- **Status:** READY — all business rules resolved. OQ-1 (low-RAM fallback trigger) RESOLVED: physical-RAM threshold via the `deviceMemory` seam — ≥ 6 GB physical RAM → default `llm-qwen3-4b-q4`; < 6 GB → default `llm-qwen3-1.7b-q4`; the seam does NOT exist today and is implemented as part of this issue; an existing user-facing model override wins over the default (existing selection semantics preserved). OQ-2 (device-QA gate thresholds) RESOLVED with the numeric bounds in AC-57-5. All ACs below are testable as written.
- **Summary / Expected vs. Actual:**
  - **Expected:** the on-device MT LLM pack becomes Qwen3-4B Q4_K_M (pack id `llm-qwen3-4b-q4`, official Qwen/Qwen3-4B-GGUF artifact, sha256 `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5`, 2 497 280 256 bytes), served by the unchanged #49 chain (download → native persist → mmap → generate, empty-think prefill, think-open −inf think-logit bias). `llm-qwen3-1.7b-q4` (1 282 439 328 bytes, sha256 `e0801cbda7e2f3fd00bea4d73b53b422b14b13aa130e778f6414b6b641920b7e`) stays in the manifest as the low-RAM fallback. `n_ctx` stays 512. No native-core changes.
  - **Evidence base (Mac harness, /tmp/llm-harness/4b-eval-REPORT.md, 2 seeds, temp 0.1):** de→vi contract 10/10 clean single-line, zero reasoning leakage, BOTH models (the #49 empty-think prefill + think-open −inf bias work unchanged on 4B). Semantic correctness: de→vi 4B ~9/10 vs 1.7B ~6/10 (1.7B recurring failures: "der Zug hat 10 Minuten Verspätung" → wrong "tàu số 10", "linguist" leftover, "das nervt" → "làm tổn thương"); vi→de 4B ~7/10 vs 1.7B ~3/10 ("Salzloch", "hôm qua" → "heute Abend", "verlegt"). Residual 4B weakness: German gender/case slips ("den frischen Luft", "die letzte Sätze").
  - **Costs:** pack 1.2 → 2.33 GB; runtime ~1.2 → ~3.0 GB resident (mmap) — tight but plausible on a 6 GB iPhone 14 Pro Max; ~2× slower Mac generation (still <1 s/sentence). Device numbers unmeasured.
- **Acceptance Criteria:**

  #### AC-57-1 — Pack manifest entry + sha256 pin (vitest/headless + downloader tests)
  - [ ] **AC-57-1a:** Given the committed `public/models/manifest.json`, When it is updated for #57, Then it contains a `kind: "llm"`, `langs: ["de","vi"]` entry with id `llm-qwen3-4b-q4`, the pinned official Hugging Face URL, `sha256: 7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5` and `bytes: 2497280256`, and the `llm-qwen3-1.7b-q4` entry REMAINS with its current url/sha256/bytes.
  - [ ] **AC-57-1b:** Given a downloaded 4B artifact, When its sha256 is computed (src/models/sha256.ts), Then it equals the pinned digest exactly — any mismatch fails the download/verify step (existing #46 incremental + resume + consent behavior unchanged).
  - [ ] **AC-57-1c:** Given `scripts/fetch-models.mjs` (dev, `LLM_PACK=4b`), When the local manifest is generated, Then it carries the 4B entry with REAL computed checksums + same-origin URLs, and the committed manifest.json convention (#46) is followed.

  #### AC-57-2 — Constants + pack-id derivation (packIds.ts, single source of truth)
  - [ ] **AC-57-2a:** Given the updated `src/models/packIds.ts`, When `LLM_MT_PACK_ID` is read, Then it is `llm-qwen3-4b-q4`; `requiredPackIdsForLlm` still returns `tinyasr-<from>` + exactly ONE LLM pack (no Bergamot legs); `isLlmPair` is unchanged (exactly de<->vi).
  - [ ] **AC-57-2b:** Given the updated model constants, When the engine is configured, Then `n_ctx` is 512 and the empty-think prefill + think-open −inf think-logit bias (think-open −inf logit bias) are applied with NO new model-specific constants beyond id/size/sha.

  #### AC-57-3 — Default-model flip with 1.7B low-RAM fallback (physical-RAM threshold, OQ-1 RESOLVED)
  - [ ] **AC-57-3a (RAM seam):** Given the repo before this issue, When `deviceMemory|lowRam` is searched over src/ + tests/, Then no model-level selection seam exists — this issue INTRODUCES the `deviceMemory` selection seam (physical-RAM query; engine-level LLM→Bergamot fallback is unchanged and orthogonal).
  - [ ] **AC-57-3b (4B default):** Given a device with ≥ 6 GB physical RAM (queried via the deviceMemory seam), When a de<->vi session selects the LLM pack, Then the default is `llm-qwen3-4b-q4` and translation quality meets or beats the measured 4B evidence on the headless battery (AC-57-4).
  - [ ] **AC-57-3c (1.7B low-RAM default):** Given a device with < 6 GB physical RAM, When a de<->vi session selects the LLM pack, Then `llm-qwen3-1.7b-q4` is the DEFAULT (this IS the low-RAM fallback rule) and the session still passes the full headless contract battery (contract 10/10, single-line, no reasoning) — the 1.7B quality level (~6/10 de→vi, ~3/10 vi→de) is accepted as the fallback floor.
  - [ ] **AC-57-3d (override precedence):** Given a user-facing model override already exists, When model selection runs, Then the override wins over the RAM-threshold default (existing selection semantics preserved); the persisted `llm-mt.v1` / `VITE_LLM_MT` flag semantics are unchanged ('on' wins over build off; off disables the LLM path entirely) — the flag gates the PATH, the RAM rule gates the MODEL within the path.
  - [ ] **AC-57-3e (rollout gate):** Given the device-QA round (AC-57-5) has NOT passed, When the app builds/ships, Then the default remains `llm-qwen3-1.7b-q4` — the flip lands only after the gate verdict is PASS.
  - [ ] **AC-57-3f:** Given the fallback is engaged, When the session UI renders, Then the active model is visible (the #44 fallback/banner pattern extends to a model-level indicator, not only engine-level); fallback to Bergamot on LLM failure is unchanged.

  #### AC-57-4 — Headless contract battery parity (no reasoning leakage, single-line outputs)
  - [ ] **AC-57-4a:** Given the #49 harness (harness_v6_prod prompt de→vi, harness_v5_fewshot vi→de, temp 0.1, seeds 42+7, the 10-sentence de→vi battery), When it runs against the 4B pack, Then the de→vi contract holds 10/10 clean: single-line outputs, zero reasoning text, zero think markers — identical contract behavior to 1.7B.
  - [ ] **AC-57-4b:** When the same battery is scored semantically, Then 4B ≥ 9/10 de→vi and ≥ 7/10 vi→de (parity-or-better vs the 1.7B measured ~6/10 and ~3/10); the battery corpus, prompts and scoring method are unchanged from the #49 evaluation.
  - [ ] **AC-57-4c:** Given the think-open −inf bias + empty-think prefill, When generation runs on 4B, Then no `<think>` content or reasoning leakage can reach the caption/TTS surface in ANY battery run.

  #### AC-57-5 — Device-QA gate on iPhone 14 Pro Max (numeric bounds, OQ-2 RESOLVED; must PASS before the default flips)
  - [ ] **AC-57-5a (stability):** Given a real iPhone 14 Pro Max device, When the 4B pack is downloaded, persisted natively, mmapped and a 10-MINUTE live session is run, Then there is NO OOM/jetsam kill during the session, and the pack footprint is 2.33 GB on disk; measurements are recorded in the QA notes.
  - [ ] **AC-57-5b (memory ceiling):** Given the same session, When the peak native footprint is sampled, Then it is ≤ 4.5 GB for the whole 10 minutes.
  - [ ] **AC-57-5c (latency):** Given the same session, When per-sentence device end-to-end LLM generate latency is measured, Then p50 ≤ 1.5 s AND p95 ≤ 3 s.
  - [ ] **AC-57-5d (throughput):** Given the same session, When the 10 minutes elapse, Then there is NO growing translation backlog.
  - [ ] **AC-57-5e (contract parity):** Given the same device, When sentences are generated live, Then the contract battery result matches AC-57-4a behavior on-device.
  - [ ] **AC-57-5f (gate verdict):** Given the QA round, When ANY of AC-57-5a..d fails, Then the gate FAILS, the default stays `llm-qwen3-1.7b-q4`, and the 4B pack ships opt-in only — the flip is re-attempted only with new measurements (QA retry budget 0/2 per handoff header).

  #### AC-57-6 — Non-regression: LLM interface contract + pipeline invariants
  - [ ] **AC-57-6a:** Given the whole change, When the full vitest suite runs, Then ALL existing suites stay green and the LLM interface contract is UNCHANGED: AC-CX-1..12 hold, stale-drop (AC-CX-8), TTS exactly-once handoff, `onTranslated` exactly-once, provisional-translation and MT timeout-guard behavior are byte-identical (the change is data + constants; no native-core changes, no engine-interface changes).
  - [ ] **AC-57-6b:** Given the #44 fallback engine chain, When an LLM (4B or 1.7B) fails to load/translate, Then the visible Bergamot fallback path behaves exactly as today (`llmFallback.ts`, AC-LLM-6/7/8) — the model swap does not alter the fallback contract.
  - [ ] **AC-57-6c:** Given en pairs, Bergamot sessions and mock/demo paths, When the change ships, Then they are untouched (the 4B pack is reachable only through the de<->vi LLM path).
  - [ ] **AC-57-6d:** Given the #49 chain, When the 4B pack downloads, Then streaming/incremental sha256, resume, consent flow and cache-storage behavior (src/models/: downloader, installer, idbPackCache, store) are reused unchanged.
- **Edge Cases & Non-Regression Scope:**
  - Low-RAM device (< 6 GB physical RAM; OQ-1 rule) → 1.7B selected; 1.7B fallback quality floor accepted (~3/10 vi→de is a known, recorded regression vs 4B but better than Bergamot/none).
  - OOM/mmap pressure on 6 GB device under concurrent ASR + TTS → if the LLM path fails, the existing visible Bergamot fallback engages (AC-57-6b); the session never dead-ends.
  - Corrupt/truncated 4B download → sha256 verify fails (AC-57-1b); existing retry/resume + consent flow handles it; 1.7B remains available.
  - Existing installs that already cached `llm-qwen3-1.7b-q4` → no re-download; the old manifest entry is retained (precedent: #49 kept the 0.6B entry).
  - First-run on a fresh install of a flipped build → downloads 2.33 GB (consent flow surfaces the size); on a low-RAM device, downloads 1.28 GB instead (OQ-1 rule).
  - WebGPU-probe / CPU runtime selection (AC-LLM-5/13) is runtime-level and model-agnostic → unchanged; both runtimes serve 4B identically.
  - Out of scope: any native-core change, n_ctx changes, prompt-template changes, MT quality work beyond the pack swap, ASR/TTS model changes, new languages.
- **Open Questions:** None — both resolved by the human (decisions recorded below).

  **OQ-1 (low-RAM fallback trigger) — RESOLVED — DECISION:** model selection uses a PHYSICAL-RAM threshold queried via the deviceMemory seam: devices with **≥ 6 GB physical RAM** default to `llm-qwen3-4b-q4`; devices with **< 6 GB** default to `llm-qwen3-1.7b-q4` — this IS the low-RAM fallback rule. The deviceMemory selection seam does NOT exist today (code inspection: `grep deviceMemory|lowRam` over src/ + tests/ → zero hits; the only fallback is the engine-level LLM→Bergamot chain, `src/mt/llm/llmFallback.ts`) and is IMPLEMENTED AS PART OF THIS ISSUE (AC-57-3a). A user-facing model override, if one already exists, wins over the default (existing selection semantics preserved, AC-57-3d).

  **OQ-2 (device-QA gate thresholds) — RESOLVED — DECISION:** AC-57-5 PASSES only if ALL of: (a) no OOM/jetsam kill during a 10-minute live session on iPhone 14 Pro Max; (b) peak native footprint ≤ 4.5 GB during that session; (c) per-sentence MT latency p50 ≤ 1.5 s and p95 ≤ 3 s (device, end-to-end LLM generate); (d) no growing translation backlog over the 10 minutes. FAIL on any condition keeps 1.7B as default and ships 4B opt-in per AC-57-3e/AC-57-5f.

  With both OQs resolved, the BA spec is complete and testable — status READY.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Pure data + constants change (no native-core changes, no engine-interface changes). The #46/#49 infra (incremental sha256 download, resume, consent, native persist → mmap, empty-think prefill + think-open −inf bias, n_ctx 512) is reused unchanged — all call sites kept byte-identical semantics, only the LLM pack ID became dynamic.
  - **deviceMemory seam (AC-57-3a, OQ-1):** new `src/models/deviceMemory.ts` — physical-RAM query (`navigator.deviceMemory`, GiB, coarse; null when the platform hides it, e.g. iOS Safari) with an injectable `setDeviceMemorySource()` for tests / a future native-bridge probe. Unknown RAM → conservative 1.7B.
  - **Selection (AC-57-3b/3c/3d):** `packIds.resolveLlmMtPackId()` — precedence: explicit override → rollout gate → RAM threshold (`LLM_4B_MIN_DEVICE_MEMORY_GB = 6`; ≥ 6 → `llm-qwen3-4b-q4`, < 6 → `llm-qwen3-1.7b-q4`) → unknown → 1.7B. `requiredPackIdsForLlm(pair, opts?)` returns tinyasr-<from> + exactly ONE resolved LLM pack.
  - **Rollout gate (AC-57-3e, OQ-2):** `LLM_4B_DEVICE_QA_GATE_PASSED = false` in packIds.ts — until the AC-57-5 device-QA verdict is PASS, EVERY device resolves to 1.7B (no force-flip); the 4B pack ships in the manifest and is reachable only through the override (opt-in, AC-57-5f). The flip after a PASS verdict = flipping this one constant.
  - **AC-57-2a:** `LLM_MT_PACK_ID` reads `llm-qwen3-4b-q4` (the post-gate ≥ 6 GB default); every RUNTIME call site (planner readiness, engine selection, engine-context tiers, LLM engine, native llama runtime, native persist, model gate, native-LLM offer, App download/persist guard) consumes the RESOLVED id via `requiredLlmMtPackId()` / `resolveLlmMtPackId()` — with the gate off these all resolve to 1.7B, so shipped behavior is unchanged.
  - **AC-57-3f:** `llmEngineLabel(kind)` extends the engine badge to a model-level indicator (e.g. 'LLM · WebGPU · Qwen3 1.7B'); the Apple bridge label stays model-agnostic and the fallback labels ('Bergamot', 'LLM · CPU', …) are byte-identical (the App's `label === 'Bergamot'` gate is untouched).
  - **AC-57-1c:** `scripts/fetch-models.mjs` gained the `LLM_PACK=4b` variant (official Qwen/Qwen3-4B-GGUF URL, real computed sha256, same-origin manifest.local entry); `LLM_PACK=1` unchanged.
- **Files Changed:**
  - `public/models/manifest.json` — added the pinned `llm-qwen3-4b-q4` entry (url `https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf`, sha256 `7485fe6f…fdf5`, bytes 2497280256); `llm-qwen3-1.7b-q4` + 0.6B entries retained unchanged.
  - `src/models/deviceMemory.ts` — NEW: the deviceMemory seam (AC-57-3a).
  - `src/models/packIds.ts` — 4B/1.7B ids, `LLM_MT_PACK_ID = LLM_MT_PACK_ID_4B`, threshold, gate, override seam, `resolveLlmMtPackId()`, `requiredLlmMtPackId()`, `requiredPackIdsForLlm(pair, opts?)`.
  - `src/models/planner.ts` — `isPackAvailable` compares the resolved id; `packsReadyOrOffline` accepts `llm` selection options (post-gate readiness testable headlessly).
  - `src/engines/selection.ts`, `src/engines/context.ts` — native tier + all four LLM tiers use the resolved id (pinned once per context build); `llmModelLabel`/`llmEngineLabel`.
  - `src/mt/llm/llmEngine.ts` — new `packId` dep (defaults to the resolved id); `src/mt/llm/nativeLlama.ts` — resolved default packId.
  - `src/models/nativePersist.ts`, `src/app/modelGate.ts`, `src/app/nativeLlmOffer.ts`, `src/app/App.tsx` — resolved-id comparisons/defaults; App badge uses `llmEngineLabel`.
  - `src/shared/types.ts` — ModelPackDescriptor id doc updated.
  - `scripts/fetch-models.mjs` — `LLM_PACK=4b` variant (AC-57-1c).
  - `tests/llm-pack-selection.test.ts` — NEW (25 tests); `tests/llm-selection.test.ts`, `tests/native-llm.test.ts`, `tests/native-llm-offer.test.ts` — now exercise the RESOLVED runtime pack id (gate off → 1.7B, semantics preserved).
- **Tests Added & Executed:**
  - NEW `tests/llm-pack-selection.test.ts` (25 passing): manifest pins (AC-57-1a: 4B url/sha/bytes, 1.7B retained, 0.6B history, 64-hex convention), pack-id derivation + gate/threshold constants (AC-57-2a/2b), seam behavior (navigator read, injection, unknown→null, garbage→null) (AC-57-3a), RAM boundary cases — exactly 6 GB → 4B, 5.99/4/0.5 GB → 1.7B (AC-57-3b/3c), override-wins both directions (AC-57-3d), gate-off keeps 1.7B on every device (AC-57-3e), model-level labels (AC-57-3f), resolved id flows through the unchanged readiness chain incl. post-gate 4B requirement and pre-gate opt-in (AC-57-6d).
  - Full suite: `npm test` — 47 files / 593 tests PASSED (includes the #49 chain non-regression: AC-CX-1..12, stale-drop, TTS exactly-once handoff, MT timeout guard, LLM→Bergamot fallback, en/Bergamot/mock paths, streaming sha256 + resume + consent).
  - `npm run lint` — clean. `npm run typecheck` — clean. `npm run build` — success.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/58 (DRAFT, base main)
- **Deviations / QA notes:**
  - `navigator.deviceMemory` is not exposed on iOS Safari/WKWebView → the seam returns null there and selection stays conservative-1.7B even after the gate flips. The device-QA round (AC-57-5) should decide whether to extend the seam with a native-bridge RAM probe before the flip.
  - AC-57-4 (Mac harness battery on 4B) and AC-57-5 (device QA) are NOT part of this Dev round — the harness evidence is recorded in the BA spec; the gate stays OFF until the QA round passes.
  - `packsReadyOrOffline` gained an optional `llm` options form (boolean still supported) — additive only, all existing call sites unchanged.

## QA Verification
- **Verdict:** PENDING | PASS | FAIL
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
