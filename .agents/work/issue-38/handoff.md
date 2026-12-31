# GitHub Issue #38 — Manifest local-override fetch: fall through on ANY local-override failure (404 / HTML / network)
- **Type:** Bug
- **Issue:** #38 (https://github.com/TrungNguyen150195/telegram-offline-live-translator/issues/38)
- **Branch:** `fix/issue-38-override-fallthrough`
- **Current Stage:** QA
- **QA Retry Count:** 0 / 2

## Coordinator Notes (verified evidence)
- Bug precisely located: planner.ts:88-97 — fall-through condition only matches DownloadFailed+HTTP 404; Vite SPA-fallback returns 200+HTML -> res.json() throws -> user-facing "Unexpected token '<'".
- Scope: local-override URL (index 0) falls through on ANY failure (debug log + continue); final manifest URL errors propagate unchanged; offline/checksum semantics untouched; tests per issue body; full suite green.
- Coordinator regenerating a correct manifest.local.json in parallel (operational); the code fix is required regardless.

## BA Specification
- **Status:** READY (satisfied by Coordinator's verified evidence — bug located to planner.ts:88-97, repro + expected-vs-actual in issue #38; no further BA scope needed for a surgical fix)
- **Summary / Expected vs. Actual:** override fetch (index 0) must fall through to models/manifest.json on ANY failure (404 / HTML-200 / network); final-URL errors still propagate. Repro: dev server without manifest.local.json -> "Unexpected token '<'".
- **Acceptance Criteria:**
  - [ ] AC-1: Given the override URL returns 200 + HTML, When the manifest is fetched, Then the app falls through to models/manifest.json (no user-facing error).
  - [ ] AC-2: Given the override URL 404s, When fetched, Then falls through (existing behavior preserved).
  - [ ] AC-3: Given the override URL fails at network level, When fetched, Then falls through.
  - [ ] AC-4: Given the FINAL manifest URL fails (offline/HTTP/invalid), When fetched, Then the error propagates unchanged (offline/checksum semantics intact).
  - [ ] AC-5: Full suite + lint + typecheck + build green; non-regression of #36 no-store, #10/#15/#30/#32/#34.
- **Edge Cases & Non-Regression Scope:** offline mapping, local-override regeneration (operational), single-fetch-per-plan semantics.
- **Open Questions:** None

## Dev Implementation
- **Root Cause / Design Approach:** `fetchManifestWithLocalOverride` (src/models/planner.ts) only fell through on `DownloadFailed` + `HTTP 404`; a Vite SPA fallback returning 200+HTML made `res.json()` throw inside the override fetch and surfaced as "Unexpected token '<'". Fix: iterate urls with index; on ANY error at a non-last index, debug-log and continue; the LAST url (committed manifest) rethrows so offline/checksum/HTTP error mapping is unchanged. `fetchManifestAt` untouched.
- **Files Changed:** src/models/planner.ts (fall-through loop, docstring); tests/manifest-override.test.ts (AC-1..AC-5 coverage: 200+HTML fall-through, 404 fall-through, network-reject fall-through, final-URL typed error propagation, override short-circuit); tests/modelGate.test.ts (one assertion updated: offline path now attempts 2 manifest urls before non-blocking offline — mandated by AC-3 fall-through; no-store spy assertions untouched).
- **Tests Added & Executed:** manifest-override.test.ts 8/8; full suite 363/363 (34 files) — incl. #36 no-store fetch-spy tests passing unmodified; lint clean; tsc --noEmit clean; vite build ok.
- **GitHub PR:** https://github.com/TrungNguyen150195/telegram-offline-live-translator/pull/39 (draft)

## QA Verification
- **Verdict:** PENDING
- **AC Verification Notes:**
- **Regression Suite Status:**
- **Failure Details (if FAIL):**
