# GitHub Issue #60 — Expose the 4B LLM pack opt-in in the model picker
- **Type:** Requirement
- **Issue:** #60 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/60)
- **Branch:** `feat/issue-60-4b-picker`
- **Current Stage:** BA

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
