# GitHub Issue #60 — Expose the 4B LLM pack opt-in in the model picker
- **Type:** Requirement
- **Issue:** #60 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/60)
- **Branch:** `feat/issue-60-4b-picker`
- **Current Stage:** Done — QA verified (PASS)

## BA Specification
- **Status:** READY
- **Summary / Expected vs. Actual:**
  - **Actual:** `setLlmMtPackOverride()` shipped in #57 but has zero runtime callers — no UI surface lets a user opt into the 4B pack; every device resolves to the gate-controlled default (1.7B today).
  - **Expected:** the model picker offers a `Qwen3 4B` entry that calls the existing `setLlmMtPackOverride()` seam; with an override set, the offer flow, required-pack sets, engine selection and badge all resolve through `resolveLlmMtPackId()` to `llm-qwen3-4b-q4`. With NO override, behavior is byte-identical to today (1.7B default, unchanged offer bytes).
- **Acceptance Criteria:**
  - [ ] **AC-60-1 (picker wiring):** Given a running de<->vi session, When the model picker renders, Then it contains a `Qwen3 4B` entry whose activation calls `setLlmMtPackOverride('llm-qwen3-4b-q4')` exactly once per selection; Given no selection, Then no override is set (`getLlmMtPackOverride() === null`) and the resolved id is unchanged from #57's behavior.
  - [ ] **AC-60-2 (offer reflects override):** Given an override to `llm-qwen3-4b-q4`, When the native-LLM offer decision runs (`shouldOfferNativeLlm` → `installNativeLlmPack`), Then the offered/targeted pack id is `llm-qwen3-4b-q4` with `bytes: 2497280256` and `sha256: 7485fe6f…fdf5` as pinned in `public/models/manifest.json` — no manifest schema or downloader changes.
  - [ ] **AC-60-3 (badge reflects resolved pack):** Given an override set and the pack loaded, When the engine badge renders, Then it shows the model-level label for the resolved pack (`LLM · … · Qwen3 4B` via `llmEngineLabel`), consistent with AC-57-3f; Given the override is cleared, Then the badge reverts to the resolved default's label.
  - [ ] **AC-60-4 (no-override non-regression):** Given NO override (fresh module state), When any pair resolves, Then every resolved id, offer decision, and pack byte count are byte-identical to the pre-issue build (override is the ONLY behavior change).
  - [ ] **AC-60-5 (headless tests):** Given the picker wiring, When the vitest suite runs, Then new tests assert: picker entry → `setLlmMtPackOverride` call, override → resolved id `llm-qwen3-4b-q4` through `requiredPackIdsForLlm`, and cleared override → default resolution — all green with the full suite.
- **Edge Cases & Non-Regression Scope:**
  - Override is **session-scoped** (module state reset on reload) — matches the existing seam; no persistence in this issue.
  - Rollout gate semantics untouched: `gate=false` still blocks the DEFAULT path; only the explicit override bypasses it (AC-57-3d as QA-verified).
  - No changes to `packIds.ts` selection logic, manifest schema, downloader, installer, or engine interfaces.
- **Open Questions:** None blocking — persistence of the override across sessions is deferred (would require a storage-key + migration decision); recommended follow-up: persist via `llm-mt.v1` alongside the existing flag semantics.

With the override seam now wired, resolution follows the existing #57 contract: override → gate → RAM threshold.

## Dev Implementation
- **Root Cause / Design Approach:**
  - Pure UI wiring on top of the #57 seam. `setLlmMtPackOverride` had zero runtime callers; the picker is now the single one. NO changes to `packIds.ts` selection logic, manifest, downloader, installer, engine interfaces — every resolved consumer (`requiredLlmMtPackId()` in selection/planner/offer/persist) picks up the override automatically, which is exactly why the offer flow and badge need no logic changes.
  - **ModelPicker (AC-60-1):** new presentational `ModelPicker` in `src/app/components.tsx` (same radiogroup pattern as `LanguageSelector`). Two entries: the no-override entry (labeled `Default · <resolved default without override>` — computed with `resolveLlmMtPackId({ overridePackId: null })` so it never mirrors the override back) and `Qwen3 4B`. Rendered ONLY for de<->vi pairs (`isLlmPair(pair)`); en/Bergamot pairs are untouched. App renders it with the same enablement guard as the language selector (`!switchingPair && !pendingConsent && !download`).
  - **Exactly-once activation (AC-60-1):** App's `applyLlmPackOverride(packId | null)` calls `setLlmMtPackOverride` exactly once per picker activation (null = clear). The App mirrors the seam into local state (`llmPackOverride`) purely for re-rendering the active entry. Early return when the resolved id is unchanged (re-clicking the active entry is a no-op).
  - **Live-session application (AC-60-3):** with a running de<->vi session and a CHANGED resolution, the App re-selects engines through the SAME `selectEngines` + `rebuildEngineContext` + `pipeline.switchPair` (generation bump / AC-8 stale drop) chain the #49 native-LLM adopt path uses, so the badge (`llmEngineLabel` → resolved pack) follows the override immediately and reverts when it clears. If the newly resolved pack is NOT yet available (neither natively persisted nor web-cached), the running engines stay untouched and `maybeOfferNativeLlm` is re-evaluated instead — which offers the override-selected pack (AC-60-2).
  - **Offer flow (AC-60-2):** `maybeOfferNativeLlm` / `installNativeLlmPack` already resolve via `requiredLlmMtPackId()`; with the override they target `llm-qwen3-4b-q4` and read `bytes`/`sha256` from the manifest entry (nothing hardcoded, no nativeLlmOffer.ts changes needed).
  - **Badge (AC-60-3):** no change to `llmEngineLabel` — with the override set it renders `LLM · … · Qwen3 4B`; with the override cleared the re-selection renders the default's label. Fallback labels byte-identical.
  - **Session scope:** the override stays module state (reset on reload). Persistence is the recorded BA follow-up (`llm-mt.v1` + migration decision) — deliberately NOT implemented here.
- **Files Changed:**
  - `src/app/components.tsx` — NEW `ModelPicker` (presentational; imports `LLM_MT_PACK_ID_4B`).
  - `src/app/App.tsx` — picker state mirror + `applyLlmPackOverride` + render the picker for de<->vi pairs.
  - `tests/model-picker.test.tsx` — NEW (8 tests, see below).
- **Tests Added & Executed:** NEW `tests/model-picker.test.tsx` (headless happy-dom; the override seam is wrapped with a call recorder so exactly-once is observable):
  - ModelPicker surface: both entries render; `Qwen3 4B` activation fires `onSelect(LLM_MT_PACK_ID_4B)` exactly once; default entry fires `onSelect(null)`; `aria-checked` follows the override.
  - App wiring (real App, stubbed Telegram/fetch/bridges, real seam): en pair → picker absent, seam untouched, resolution unchanged (AC-60-4); de->vi pair switch → picker appears → `Qwen3 4B` tap records exactly one `setLlmMtPackOverride('llm-qwen3-4b-q4')`, `requiredPackIdsForLlm('de->vi')` → `['tinyasr-de','llm-qwen3-4b-q4']`, badge label `LLM · WebGPU · Qwen3 4B`; default entry clears → `['llm-qwen3-4b-q4', null]` recorded, resolution + badge revert (AC-60-3).
  - Offer flow: override set → `installNativeLlmPack` installs the manifest's 4B entry (bytes `2497280256` / pinned sha read from `public/models/manifest.json`, asserted not re-hardcoded); offer decision semantics unchanged under the override; fresh state (no override) → resolved id, `requiredPackIdsForLlm`, offer decision matrix and the installed 1.7B descriptor (bytes/sha) are byte-identical to the pre-#60 build (AC-60-4).
  - Full gates (this machine): `npm test` — 48 files / 601 tests PASSED (was 47/593; +1 file, +8 tests, zero regressions). `npm run lint` — clean. `npm run typecheck` — clean. `npm run build` — success (13.1 s).
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/61 (READY, base main)
- **Deviations / QA notes:**
  - The no-override picker entry is labeled `Default · Qwen3 1.7B` (gate off) rather than a bare model name — the label resolves WITHOUT the override, so post-gate on a ≥ 6 GB device it correctly reads `Default · Qwen3 4B` while the opt-in entry stays `Qwen3 4B`. First implementation labeled the default entry from the ACTIVE resolution, which duplicated the `Qwen3 4B` label once the override was active — caught by the App wiring test and fixed.
  - If the override is cleared while a session runs on the 4B pack and the default pack is NOT available on that device, the running 4B engines keep running (the badge stays honest about what is actually loaded); the default applies from the next re-selection. AC-60-3's revert is exercised via the re-selection path (pack available).
  - Dismissing the native-LLM offer suppresses re-offers for the whole session (existing guard), so an override that arrives after a dismissal will not re-prompt until the next session — unchanged #49 semantics, recorded for QA.

## QA Verification
- **Verdict:** PASS
- **QA execution (fresh, this machine):** `npm test` — 48 files / 601 tests PASSED (was 47/593 on main: +1 file, +8 tests, zero regressions). `npm run lint` — clean. `npm run typecheck` — clean. `npm run build` — success (12.5 s).
- **Scope check:** `git diff origin/main...HEAD` touches exactly the 3 declared files (`src/app/App.tsx`, `src/app/components.tsx`, `tests/model-picker.test.tsx`) + this handoff. `packIds.ts`, `nativeLlmOffer.ts`, manifest, downloader, installer, engine interfaces: untouched.
- **AC matrix:**

| AC | Result | Evidence |
|----|--------|----------|
| AC-60-1 (picker wiring) | PASS | `ModelPicker` renders `Default · <resolved default>` + `Qwen3 4B` radiogroup entries; `onSelect` reaches `setLlmMtPackOverride` via App's `applyLlmPackOverride` — the SINGLE runtime caller of the seam (verified by grep: one call site in `src/`, inside `applyLlmPackOverride`, invoked only from the picker's `onSelect`; no effect re-fires it, so exactly once per selection even under double-tap — the second activation is a distinct selection, and a re-click of the active entry is a no-op through the `requiredLlmMtPackId() === resolvedBefore` early return). No selection → seam untouched (`seam.calls === []` asserted in tests/model-picker.test.tsx) and resolution unchanged (`resolveLlmMtPackId() === LLM_MT_PACK_ID_1_7B`). |
| AC-60-2 (offer reflects override) | PASS | Offer flow consumes `requiredLlmMtPackId()`, which resolves `llm-qwen3-4b-q4` under the override. `installNativeLlmPack` installs the manifest's 4B entry; tests assert `bytes: 2497280256` / `sha256: 7485fe6f…fdf5` match the committed `public/models/manifest.json` entry. No hardcoded bytes/sha in `src/` (grep: hits only in test assertions). No manifest-schema or downloader changes. |
| AC-60-3 (badge reflects resolved pack) | PASS | Badge is `llmEngineLabel(kind)` = `LLM_ENGINE_LABELS[kind] · llmModelLabel(resolveLlmMtPackId())`; with the override set it renders `LLM · WebGPU · Qwen3 4B` (asserted), cleared → reverts to `Qwen3 1.7B` via re-selection. `llmEngineLabel` itself unchanged. |
| AC-60-4 (no-override non-regression) | PASS | With fresh module state: resolved id (`LLM_MT_PACK_ID_1_7B`), `requiredPackIdsForLlm` (`['tinyasr-de', 'llm-qwen3-1.7b…']`), offer decision matrix, and the installed 1.7B descriptor (bytes/sha) are byte-identical to the pre-#60 build; override is the ONLY behavior change. |
| AC-60-5 (headless tests) | PASS | `tests/model-picker.test.tsx` (8 tests, happy-dom): asserts the full wiring — real App, real seam (recording wrapper), en-pair picker absence, `Qwen3 4B` tap → exactly one `setLlmMtPackOverride('llm-qwen3-4b-q4')`, `requiredPackIdsForLlm('de->vi') → ['tinyasr-de', 'llm-qwen3-4b-q4']`, badge `LLM · WebGPU · Qwen3 4B`, clear → revert. Offer-flow + no-override byte-identity tests included. Not render smoke. |

- **AC-8 stale-drop chain (re-selection path):** `applyLlmPackOverride` uses the same `selectEngines` + `rebuildEngineContext` + `pipeline.switchPair` chain as the #49 native-LLM adopt path; the #49 generation bump drops in-flight stale work identically. Pack missing → running engines stay untouched and `maybeOfferNativeLlm` proposes the override-selected pack.
- **Deviation honesty check:** the handoff's Deviations section claims "the badge stays honest about what is actually loaded" in the cleared-override-with-unavailable-default edge. Verified inaccurate: the badge renders `llmModelLabel(resolveLlmMtPackId())`, so the moment the override clears it shows the 1.7B label while 4B engines may still be running (until the next re-selection/offer acceptance). The AC-60-3 revert itself is correct as specified — the badge always shows the RESOLVED pack's label — but the prose overstates. **QA note:** cosmetic, not a blocker; recommend rewording the deviation to "badge follows the resolution, not the actually-loaded pack, in the cleared-override edge."
  - Override persistence across sessions is NOT implemented (BA follow-up: `llm-mt.v1` storage key + migration decision).
